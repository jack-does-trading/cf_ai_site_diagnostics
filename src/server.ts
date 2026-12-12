/**
 * SiteAgent: one Durable Object per browser. It holds the chat, starts
 * diagnosis workflows, tracks their progress in synced state, and keeps
 * every finished report in its own SQLite database.
 */
import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest, type Connection } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage
} from "ai";
import {
  CHAT_MODEL,
  MAX_CHAT_OUTPUT_TOKENS,
  MAX_CHAT_STEPS,
  SYSTEM_PROMPT,
  diagnoseSiteDescription,
  diagnoseSiteInput,
  getSiteHistoryDescription,
  getSiteHistoryInput
} from "./agent-config";
import { parseSiteUrl, siteKey } from "./checks/url";
import { siteHistory } from "./history";
import { withDedupedStreams } from "./lib/ai-stream-fix";
import type { AgentState, DiagnosisParams, Report, RunState } from "./shared";

export { DiagnosisWorkflow } from "./workflow";

/** Runs kept in synced state; older ones stay in SQLite. */
const MAX_RUNS_IN_STATE = 20;
/** Checks per agent per 24 hours, to protect the shared free AI allowance. */
export const DAILY_CHECK_LIMIT = 20;
/** A run with no news for this long is treated as lost. */
const STALE_RUN_MS = 3 * 60_000;
/** Chat messages sent to the model; older ones stay stored but are not re-sent. */
const CONTEXT_MESSAGES = 16;

type ReportRow = {
  run_id: string;
  host: string;
  url: string;
  created_at: number;
  score: number;
  findings: string;
  summary: string | null;
  metrics: string;
};

const finished = (r: RunState) => r.stage === "done" || r.stage === "error";

export class SiteAgent extends AIChatAgent<Env, AgentState> {
  initialState: AgentState = { runs: [] };
  maxPersistedMessages = 100;

  private schemaReady = false;

  /** Browsers may read state but never write it: only server code changes runs. */
  validateStateChange(_next: AgentState, source: Connection | "server") {
    if (source !== "server") throw new Error("State is read-only for clients.");
  }

  /** Creates the reports table on first use. Cheap after the first call. */
  private ensureSchema() {
    if (this.schemaReady) return;
    this.sql`CREATE TABLE IF NOT EXISTS reports (
      run_id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      site_key TEXT NOT NULL,
      url TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      score INTEGER NOT NULL,
      findings TEXT NOT NULL,
      summary TEXT,
      metrics TEXT NOT NULL
    )`;
    this
      .sql`CREATE INDEX IF NOT EXISTS reports_by_site ON reports (site_key, created_at DESC)`;
    this.schemaReady = true;
  }

  // ── Chat ───────────────────────────────────────────────────────────

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({
      binding: withDedupedStreams(this.env.AI)
    });

    const result = streamText({
      model: workersai(CHAT_MODEL, { sessionAffinity: this.sessionAffinity }),
      system: SYSTEM_PROMPT,
      messages: pruneMessages({
        messages: await convertToModelMessages(recentMessages(this.messages)),
        toolCalls: "before-last-2-messages"
      }),
      tools: {
        diagnoseSite: tool({
          description: diagnoseSiteDescription,
          inputSchema: diagnoseSiteInput,
          execute: async ({ url }) => this.startCheck(url)
        }),
        getSiteHistory: tool({
          description: getSiteHistoryDescription,
          inputSchema: getSiteHistoryInput,
          execute: async ({ host }) => this.history(host)
        })
      },
      maxOutputTokens: MAX_CHAT_OUTPUT_TOKENS,
      stopWhen: stepCountIs(MAX_CHAT_STEPS),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse({ onError: friendlyError });
  }

  /** Validates the site and starts a workflow. Returns immediately. */
  async startCheck(input: string) {
    const parsed = parseSiteUrl(input);
    if (!parsed.ok) return { error: parsed.reason };

    const running = this.state.runs.find(
      (r) => !finished(r) && Date.now() - r.startedAt < STALE_RUN_MS
    );
    if (running) {
      return {
        error: `A check of ${running.host} is still running. Try again when it finishes.`
      };
    }
    if (this.checksInLastDay() >= DAILY_CHECK_LIMIT) {
      return {
        error: `This demo allows ${DAILY_CHECK_LIMIT} checks a day per visitor, to share the free AI allowance. Try again tomorrow.`
      };
    }

    const params: DiagnosisParams = {
      input,
      url: parsed.url.toString(),
      host: parsed.host
    };
    const runId = await this.runWorkflow("DIAGNOSIS_WORKFLOW", params);
    this.upsertRun({
      runId,
      host: parsed.host,
      url: params.url,
      stage: "queued",
      startedAt: Date.now()
    });
    return { status: "started", runId, host: parsed.host };
  }

  history(hostInput: string) {
    this.ensureSchema();
    const parsed = parseSiteUrl(hostInput);
    const key = siteKey(parsed.ok ? parsed.host : hostInput);
    const rows = this.sql<ReportRow>`
      SELECT * FROM reports WHERE site_key = ${key} ORDER BY created_at DESC LIMIT 2`;
    const [{ n }] = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM reports WHERE site_key = ${key}`;
    const result = siteHistory(key, rows.map(rowToReport), n);
    const running = this.state.runs.some(
      (r) => !finished(r) && siteKey(r.host) === key
    );
    return running
      ? { ...result, note: "A new check of this site is running right now." }
      : result;
  }

  private checksInLastDay(): number {
    this.ensureSchema();
    const since = Date.now() - 24 * 60 * 60_000;
    const [{ n }] = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM reports WHERE created_at > ${since}`;
    return n;
  }

  // ── Workflow callbacks and RPC ─────────────────────────────────────

  async onWorkflowProgress(
    _workflow: string,
    runId: string,
    progress: unknown
  ) {
    const stage = (progress as { stage?: RunState["stage"] })?.stage;
    if (stage) this.updateRun(runId, { stage });
  }

  async onWorkflowComplete(_workflow: string, runId: string) {
    const run = this.state.runs.find((r) => r.runId === runId);
    if (run && !finished(run))
      this.updateRun(runId, { stage: "done", finishedAt: Date.now() });
  }

  async onWorkflowError(_workflow: string, runId: string, error: string) {
    console.error("diagnosis workflow failed", runId, error);
    this.updateRun(runId, {
      stage: "error",
      finishedAt: Date.now(),
      error: "The check could not be completed. Please try again."
    });
  }

  /** Called by the workflow. Idempotent: a retried call cannot duplicate a report. */
  async saveReport(report: Report) {
    this.ensureSchema();
    this.sql`INSERT OR IGNORE INTO reports
      (run_id, host, site_key, url, created_at, score, findings, summary, metrics)
      VALUES (${report.runId}, ${report.host}, ${siteKey(report.host)}, ${report.url},
        ${report.createdAt}, ${report.score}, ${JSON.stringify(report.findings)},
        ${report.summary}, ${JSON.stringify(report.metrics)})`;
    const count = (s: string) =>
      report.findings.filter((f) => f.severity === s).length;
    this.upsertRun({
      runId: report.runId,
      host: report.host,
      url: report.url,
      startedAt:
        this.state.runs.find((r) => r.runId === report.runId)?.startedAt ??
        report.createdAt,
      stage: "done",
      finishedAt: Date.now(),
      score: report.score,
      counts: { critical: count("critical"), warning: count("warning") }
    });
  }

  // ── Called from the browser ────────────────────────────────────────

  @callable()
  getReport(runId: string): Report | null {
    this.ensureSchema();
    const [row] = this
      .sql<ReportRow>`SELECT * FROM reports WHERE run_id = ${runId}`;
    return row ? rowToReport(row) : null;
  }

  // ── State helpers ──────────────────────────────────────────────────

  private upsertRun(run: RunState) {
    const others = this.state.runs.filter((r) => r.runId !== run.runId);
    this.setState({ runs: [run, ...others].slice(0, MAX_RUNS_IN_STATE) });
  }

  private updateRun(runId: string, patch: Partial<RunState>) {
    const runs = this.state.runs.map((r) =>
      r.runId === runId ? { ...r, ...patch } : r
    );
    this.setState({ runs });
  }
}

function rowToReport(row: ReportRow): Report {
  return {
    runId: row.run_id,
    host: row.host,
    url: row.url,
    createdAt: row.created_at,
    score: row.score,
    findings: JSON.parse(row.findings),
    summary: row.summary,
    metrics: JSON.parse(row.metrics)
  };
}

/** The last few messages, starting at a user message so the model sees whole turns. */
export function recentMessages(messages: UIMessage[]): UIMessage[] {
  const recent = messages.slice(-CONTEXT_MESSAGES);
  const firstUser = recent.findIndex((m) => m.role === "user");
  return firstUser > 0 ? recent.slice(firstUser) : recent;
}

/** Turns model errors into something a visitor can act on. */
export function friendlyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/4006|daily free allocation|neurons/i.test(message)) {
    return "This demo has used up today's free AI allowance. It resets at 00:00 UTC. Please try again later.";
  }
  if (/3040|capacity|rate limit|429/i.test(message)) {
    return "The AI model is busy right now. Please try again in a moment.";
  }
  console.error("chat error", message);
  return "Something went wrong while answering. Please try again.";
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
