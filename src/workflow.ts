/**
 * DiagnosisWorkflow: runs one site check as durable steps.
 *
 * Each step's result is saved by Workflows, so if the Worker is evicted or
 * a step fails, the run resumes from the last finished step instead of
 * starting over. The agent hears about progress through reportProgress().
 */
import { AgentWorkflow, type AgentWorkflowStep } from "agents/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { checkDns } from "./checks/dns";
import { checkHttp, checkHttpUpgrade } from "./checks/http";
import { evaluate, score } from "./checks/rules";
import { isPrivateAddress } from "./checks/url";
import type { CheckResults, Finding, HttpResult } from "./checks/types";
import { SUMMARY_MODEL } from "./agent-config";
import type { DiagnosisParams, DiagnosisProgress, Report } from "./shared";
import type { SiteAgent } from "./server";

const TRANSIENT = new Set(["timeout", "connection"]);

export class DiagnosisWorkflow extends AgentWorkflow<
  SiteAgent,
  DiagnosisParams,
  DiagnosisProgress
> {
  async run(
    event: AgentWorkflowEvent<DiagnosisParams>,
    step: AgentWorkflowStep
  ) {
    const { input, url, host } = event.payload;

    await this.reportProgress({ stage: "dns" });
    const dns = await step.do(
      "resolve-dns",
      { retries: { limit: 2, delay: "1 second" } },
      () => checkDns(host)
    );

    const reachable =
      dns.status === "ok" &&
      ![...dns.ipv4, ...dns.ipv6].every(isPrivateAddress);

    let http: HttpResult | null = null;
    let httpUpgrade: CheckResults["httpUpgrade"] = null;
    if (reachable) {
      await this.reportProgress({ stage: "http" });
      [http, httpUpgrade] = await step.do(
        "check-http",
        { timeout: "2 minutes" },
        async () => {
          const [first, upgrade] = await Promise.all([
            checkHttp(url),
            checkHttpUpgrade(host)
          ]);
          // One dropped connection should not become a "site is down" finding.
          if (first.error && TRANSIENT.has(first.error.kind)) {
            const second = await checkHttp(url);
            if (second.error) {
              second.error.message = `${second.error.message} (failed twice)`;
            }
            return [second, upgrade] as const;
          }
          return [first, upgrade] as const;
        }
      );
    }

    await this.reportProgress({ stage: "analyse" });
    const results: CheckResults = {
      target: { input, url, host },
      dns,
      http,
      httpUpgrade
    };
    const findings = evaluate(results);
    const reportScore = score(findings);

    await this.reportProgress({ stage: "summarise" });
    let summary: string | null = null;
    try {
      summary = await step.do(
        "summarise",
        { retries: { limit: 1, delay: "2 seconds" }, timeout: "1 minute" },
        () => this.summarise(host, reportScore, findings)
      );
    } catch (err) {
      // The findings stand on their own; a failed or rate-limited model
      // call only costs the plain-language summary.
      console.error("summary failed", err);
    }

    const report: Report = {
      runId: this.workflowId,
      host,
      url,
      createdAt: Date.now(),
      score: reportScore,
      findings,
      summary,
      metrics: {
        dnsMs: dns.ms,
        ttfbMs: http?.final?.ms ?? null,
        totalMs: http?.totalMs ?? null,
        redirects: http ? Math.max(0, http.hops.length - 1) : 0,
        finalUrl: http?.final?.url ?? null,
        status: http?.final?.status ?? null
      }
    };

    // saveReport is idempotent on runId, so a retried step cannot duplicate it.
    await step.do(
      "save-report",
      { retries: { limit: 3, delay: "1 second" } },
      () => this.agent.saveReport(report)
    );
    await step.reportComplete({ runId: report.runId, score: reportScore });
    return { runId: report.runId, score: reportScore };
  }

  private async summarise(
    host: string,
    reportScore: number,
    findings: Finding[]
  ) {
    const problems = findings.filter(
      (f) => f.severity === "critical" || f.severity === "warning"
    );
    const notes = findings.filter((f) => f.severity === "info");
    const passes = findings.filter((f) => f.severity === "pass");
    const facts = [
      `Site: ${host}`,
      `Score: ${reportScore}/100`,
      "Problems:",
      ...(problems.length
        ? problems.map(
            (f) =>
              `- [${f.severity}] ${f.title}. ${f.detail} Fix: ${f.fix ?? "none"}`
          )
        : ["- none"]),
      "Minor notes:",
      ...(notes.length ? notes.map((f) => `- ${f.title}`) : ["- none"]),
      "Passed:",
      ...(passes.length ? passes.map((f) => `- ${f.title}`) : ["- none"])
    ].join("\n");

    const out = (await this.env.AI.run(SUMMARY_MODEL, {
      messages: [
        {
          role: "system",
          content:
            "You explain website check results to a site owner. Use only the facts given. Do not add problems, numbers or advice that are not in them. Write plain Markdown with no headings: one sentence giving the overall verdict, then, if there are problems, the line 'Fix first:' followed by a numbered list of at most three fixes, most important first, each one short sentence based on the given fix. If there are no problems, say what is working well in one or two sentences instead."
        },
        { role: "user", content: facts }
      ],
      max_tokens: 350,
      temperature: 0.2
    })) as {
      response?: string;
      choices?: { message?: { content?: string } }[];
    };

    const text = out.response ?? out.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) throw new Error("empty summary");
    return text.trim();
  }
}
