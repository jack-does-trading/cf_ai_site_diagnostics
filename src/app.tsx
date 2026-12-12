import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import {
  Badge,
  Button,
  Empty,
  InputArea,
  PoweredByCloudflare,
  Surface,
  Text
} from "@cloudflare/kumo";
import { Streamdown } from "streamdown";
import {
  ArrowClockwiseIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CircleIcon,
  CircleNotchIcon,
  ClockCounterClockwiseIcon,
  InfoIcon,
  MoonIcon,
  PaperPlaneRightIcon,
  PulseIcon,
  StopIcon,
  SunIcon,
  TrashIcon,
  WarningIcon,
  XCircleIcon
} from "@phosphor-icons/react";
import type { SiteAgent } from "./server";
import {
  STAGE_LABELS,
  type AgentState,
  type Finding,
  type Report,
  type RunState,
  type Stage
} from "./shared";

// ── Identity ──────────────────────────────────────────────────────────

/**
 * Each browser gets its own agent (and so its own chat and reports),
 * named by a random ID kept in localStorage. There are no accounts.
 */
function browserAgentName(): string {
  const key = "site-diagnostics-id";
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

/** Stable empty list, so effects keyed on runs do not re-fire every render. */
const NO_RUNS: RunState[] = [];

type LoadReport = (runId: string) => Promise<Report | null>;

const EXAMPLES = [
  "Check cloudflare.com",
  "Is example.org set up securely?",
  "What does an HSTS header do?"
];

// ── Small components ──────────────────────────────────────────────────

function ThemeToggle() {
  const [dark, setDark] = useState(
    () => document.documentElement.getAttribute("data-mode") === "dark"
  );
  const toggle = useCallback(() => {
    const mode = dark ? "light" : "dark";
    setDark(!dark);
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [dark]);
  return (
    <Button
      variant="secondary"
      shape="square"
      icon={dark ? <SunIcon size={16} /> : <MoonIcon size={16} />}
      onClick={toggle}
      aria-label="Toggle dark mode"
    />
  );
}

function scoreTone(score: number) {
  if (score >= 90)
    return {
      ring: "ring-kumo-success",
      text: "text-kumo-success",
      label: "Healthy"
    };
  if (score >= 70)
    return {
      ring: "ring-kumo-warning",
      text: "text-kumo-warning",
      label: "Needs attention"
    };
  return {
    ring: "ring-kumo-danger",
    text: "text-kumo-danger",
    label: "Problems found"
  };
}

function ScoreBadge({
  score,
  size = "md"
}: {
  score: number;
  size?: "sm" | "md";
}) {
  const tone = scoreTone(score);
  const box =
    size === "sm" ? "h-8 w-8 text-xs ring-2" : "h-12 w-12 text-base ring-[3px]";
  return (
    <div
      className={`${box} ${tone.ring} ${tone.text} shrink-0 rounded-full flex items-center justify-center font-semibold`}
      title={`Health score ${score}/100: ${tone.label}`}
    >
      {score}
    </div>
  );
}

const SEVERITY_ICON: Record<Finding["severity"], React.ReactNode> = {
  critical: (
    <XCircleIcon
      size={16}
      weight="fill"
      className="text-kumo-danger shrink-0 mt-0.5"
    />
  ),
  warning: (
    <WarningIcon
      size={16}
      weight="fill"
      className="text-kumo-warning shrink-0 mt-0.5"
    />
  ),
  info: <InfoIcon size={16} className="text-kumo-subtle shrink-0 mt-0.5" />,
  pass: (
    <CheckCircleIcon
      size={16}
      weight="fill"
      className="text-kumo-success shrink-0 mt-0.5"
    />
  )
};

function FindingRow({
  finding,
  expanded
}: {
  finding: Finding;
  expanded: boolean;
}) {
  return (
    <li className="flex gap-2 py-1.5">
      {SEVERITY_ICON[finding.severity]}
      <div className="min-w-0">
        <div className="text-sm font-medium text-kumo-default">
          {finding.title}
        </div>
        {expanded && (
          <>
            <div className="text-sm text-kumo-subtle">{finding.detail}</div>
            {finding.fix && (
              <div className="text-sm text-kumo-default mt-0.5">
                <span className="font-medium">Fix: </span>
                {finding.fix}
              </div>
            )}
          </>
        )}
        {finding.evidence && (
          <div className="font-mono text-xs text-kumo-subtle mt-0.5 break-all">
            {finding.evidence}
          </div>
        )}
      </div>
    </li>
  );
}

function FindingGroup({
  title,
  findings,
  open
}: {
  title: string;
  findings: Finding[];
  open: boolean;
}) {
  if (findings.length === 0) return null;
  return (
    <details open={open} className="group">
      <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs font-semibold uppercase tracking-wide text-kumo-subtle py-1">
        <CaretDownIcon
          size={12}
          className="transition-transform -rotate-90 group-open:rotate-0"
        />
        {title} ({findings.length})
      </summary>
      <ul className="pl-1">
        {findings.map((f) => (
          <FindingRow key={f.id} finding={f} expanded={f.severity !== "pass"} />
        ))}
      </ul>
    </details>
  );
}

function ReportView({ report }: { report: Report }) {
  const problems = report.findings.filter(
    (f) => f.severity === "critical" || f.severity === "warning"
  );
  const notes = report.findings.filter((f) => f.severity === "info");
  const passes = report.findings.filter((f) => f.severity === "pass");
  const m = report.metrics;
  const facts = [
    m.status !== null && `HTTP ${m.status}`,
    m.ttfbMs !== null && `${m.ttfbMs} ms response`,
    m.redirects > 0 && `${m.redirects} redirect${m.redirects > 1 ? "s" : ""}`,
    `DNS ${m.dnsMs} ms`
  ].filter(Boolean);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <ScoreBadge score={report.score} />
        <div className="min-w-0">
          <div className="font-semibold text-kumo-default truncate">
            {report.host}
          </div>
          <div className="text-xs text-kumo-subtle">
            {scoreTone(report.score).label} · {facts.join(" · ")}
          </div>
          <div className="text-xs text-kumo-subtle">
            Checked {new Date(report.createdAt).toLocaleString()}
          </div>
        </div>
      </div>

      {report.summary ? (
        <div className="rounded-lg bg-kumo-control px-3 py-2 text-sm">
          <Streamdown className="sd-theme" controls={false}>
            {report.summary}
          </Streamdown>
        </div>
      ) : (
        <Text size="xs" variant="secondary">
          The AI summary is unavailable for this check; the findings below are
          complete.
        </Text>
      )}

      <div className="space-y-1">
        <FindingGroup title="Problems" findings={problems} open />
        <FindingGroup
          title="Notes"
          findings={notes}
          open={problems.length === 0}
        />
        <FindingGroup title="Passed" findings={passes} open={false} />
      </div>
      <p className="text-[11px] text-kumo-subtle">
        Score: 0 if the site cannot be reached, otherwise 100 minus 35 per
        critical and 8 per warning finding. Measured from Cloudflare's network.
      </p>
    </div>
  );
}

const PROGRESS_STAGES: Stage[] = ["dns", "http", "analyse", "summarise"];

function RunProgress({ run }: { run: RunState }) {
  const current = PROGRESS_STAGES.indexOf(run.stage);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <PulseIcon size={16} className="text-kumo-brand" />
        <span className="text-sm font-semibold text-kumo-default">
          Checking {run.host}
        </span>
      </div>
      <ol className="space-y-1">
        {PROGRESS_STAGES.map((stage, i) => {
          const state =
            current > i ? "done" : current === i ? "active" : "waiting";
          return (
            <li key={stage} className="flex items-center gap-2 text-sm">
              {state === "done" && (
                <CheckCircleIcon
                  size={14}
                  weight="fill"
                  className="text-kumo-success"
                />
              )}
              {state === "active" && (
                <CircleNotchIcon
                  size={14}
                  className="text-kumo-brand animate-spin"
                />
              )}
              {state === "waiting" && (
                <CircleIcon size={14} className="text-kumo-inactive" />
              )}
              <span
                className={
                  state === "waiting"
                    ? "text-kumo-inactive"
                    : "text-kumo-default"
                }
              >
                {STAGE_LABELS[stage]}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Shows a run live: progress while it runs, then the report. */
function RunCard({
  runId,
  run,
  loadReport
}: {
  runId: string;
  run?: RunState;
  loadReport: LoadReport;
}) {
  const [report, setReport] = useState<Report | null>(null);
  const [missing, setMissing] = useState(false);
  const done = !run || run.stage === "done";

  useEffect(() => {
    if (!done || report) return;
    let cancelled = false;
    loadReport(runId)
      .then((r) => {
        if (cancelled) return;
        if (r) setReport(r);
        else if (!run) setMissing(true);
      })
      .catch(() => !cancelled && setMissing(true));
    return () => {
      cancelled = true;
    };
  }, [done, report, runId, run, loadReport]);

  let body: React.ReactNode;
  if (run?.stage === "error") {
    body = (
      <div className="flex items-start gap-2 text-sm">
        <XCircleIcon
          size={16}
          weight="fill"
          className="text-kumo-danger mt-0.5"
        />
        <span>
          Checking {run.host} failed. {run.error}
        </span>
      </div>
    );
  } else if (report) {
    body = <ReportView report={report} />;
  } else if (missing) {
    body = (
      <Text size="sm" variant="secondary">
        This report is no longer available.
      </Text>
    );
  } else if (run && run.stage !== "done") {
    body = <RunProgress run={run} />;
  } else {
    body = (
      <div className="flex items-center gap-2 text-sm text-kumo-subtle">
        <CircleNotchIcon size={14} className="animate-spin" /> Loading report…
      </div>
    );
  }
  return (
    <Surface className="w-full px-4 py-3 rounded-xl ring ring-kumo-line">
      {body}
    </Surface>
  );
}

// ── Tool calls in the chat ────────────────────────────────────────────

type DiagnoseOutput = {
  status?: "started";
  runId?: string;
  host?: string;
  error?: string;
};

function ToolPartView({
  part,
  runs,
  loadReport
}: {
  part: UIMessage["parts"][number];
  runs: RunState[];
  loadReport: LoadReport;
}) {
  if (!isToolUIPart(part)) return null;
  const name = getToolName(part);

  if (part.state === "output-error") {
    return (
      <div className="flex items-center gap-2 text-sm text-kumo-danger">
        <XCircleIcon size={14} /> {part.errorText || "The tool failed."}
      </div>
    );
  }

  if (name === "getSiteHistory") {
    const host =
      (part.input as { host?: string } | undefined)?.host ?? "this site";
    return (
      <div className="flex items-center gap-1.5 text-xs text-kumo-subtle">
        <ClockCounterClockwiseIcon size={12} /> Looked up saved reports for{" "}
        {host}
      </div>
    );
  }

  if (name === "diagnoseSite") {
    if (part.state !== "output-available") {
      return (
        <div className="flex items-center gap-2 text-sm text-kumo-subtle">
          <CircleNotchIcon size={14} className="animate-spin" /> Starting check…
        </div>
      );
    }
    const output = part.output as DiagnoseOutput;
    if (output.error || !output.runId) {
      return (
        <div className="flex items-start gap-2 text-sm text-kumo-default">
          <WarningIcon
            size={16}
            className="text-kumo-warning mt-0.5 shrink-0"
          />
          {output.error ?? "The check could not be started."}
        </div>
      );
    }
    return (
      <RunCard
        runId={output.runId}
        run={runs.find((r) => r.runId === output.runId)}
        loadReport={loadReport}
      />
    );
  }
  return null;
}

// ── Sidebar ───────────────────────────────────────────────────────────

function RecentChecks({
  runs,
  selected,
  onSelect
}: {
  runs: RunState[];
  selected: string | null;
  onSelect: (runId: string) => void;
}) {
  if (runs.length === 0) {
    return (
      <Text size="sm" variant="secondary">
        Checks you run appear here and are kept between visits.
      </Text>
    );
  }
  return (
    <ul className="space-y-1">
      {runs.map((run) => (
        <li key={run.runId}>
          <button
            type="button"
            onClick={() => onSelect(run.runId)}
            className={`w-full flex items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-kumo-control ${
              selected === run.runId ? "bg-kumo-control" : ""
            }`}
          >
            {run.stage === "done" && run.score !== undefined ? (
              <ScoreBadge score={run.score} size="sm" />
            ) : run.stage === "error" ? (
              <XCircleIcon size={32} className="text-kumo-danger shrink-0" />
            ) : (
              <CircleNotchIcon
                size={32}
                className="text-kumo-brand animate-spin shrink-0"
              />
            )}
            <span className="min-w-0">
              <span className="block text-sm font-medium text-kumo-default truncate">
                {run.host}
              </span>
              <span className="block text-xs text-kumo-subtle">
                {run.counts
                  ? `${run.counts.critical} critical · ${run.counts.warning} warnings`
                  : STAGE_LABELS[run.stage]}{" "}
                · {timeAgo(run.startedAt)}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

// ── Main ──────────────────────────────────────────────────────────────

function App() {
  const [connected, setConnected] = useState(false);
  const [input, setInput] = useState("");
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [name] = useState(browserAgentName);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const reportCache = useRef(new Map<string, Report>());

  const agent = useAgent<SiteAgent, AgentState>({
    agent: "SiteAgent",
    name,
    onOpen: useCallback(() => setConnected(true), []),
    onClose: useCallback(() => setConnected(false), [])
  });
  const runs = agent.state?.runs ?? NO_RUNS;

  const loadReport: LoadReport = useCallback(
    async (runId) => {
      const cached = reportCache.current.get(runId);
      if (cached) return cached;
      const report = await agent.stub.getReport(runId);
      if (report) reportCache.current.set(runId, report);
      return report;
    },
    [agent]
  );

  const { messages, sendMessage, clearHistory, stop, status, error } =
    useAgentChat({ agent });
  const busy = status === "streaming" || status === "submitted";

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, runs]);

  useEffect(() => {
    if (!busy) textareaRef.current?.focus();
  }, [busy]);

  const send = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;
      setInput("");
      sendMessage({ role: "user", parts: [{ type: "text", text: trimmed }] });
      if (textareaRef.current) textareaRef.current.style.height = "auto";
    },
    [busy, sendMessage]
  );

  const selected = selectedRun
    ? runs.find((r) => r.runId === selectedRun)
    : undefined;

  return (
    <div className="flex flex-col h-dvh bg-kumo-elevated">
      <header className="px-5 py-3 bg-kumo-base border-b border-kumo-line">
        <div className="max-w-6xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-lg font-semibold text-kumo-default truncate">
              <PulseIcon
                size={20}
                className="inline mr-2 text-kumo-brand -mt-0.5"
              />
              Site Diagnostics
            </h1>
            <Badge variant="secondary" className="hidden sm:inline-flex">
              Llama 3.3 · Workflows · Durable Objects
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <span
              className="flex items-center gap-1.5"
              title={connected ? "Connected" : "Reconnecting"}
            >
              <CircleIcon
                size={8}
                weight="fill"
                className={connected ? "text-kumo-success" : "text-kumo-danger"}
              />
              <Text size="xs" variant="secondary">
                <span className="hidden sm:inline">
                  {connected ? "Connected" : "Reconnecting"}
                </span>
              </Text>
            </span>
            <ThemeToggle />
            <Button
              variant="secondary"
              icon={<TrashIcon size={16} />}
              onClick={clearHistory}
              aria-label="Clear chat"
            >
              <span className="hidden sm:inline">Clear chat</span>
            </Button>
          </div>
        </div>
      </header>

      <div className="flex-1 min-h-0 max-w-6xl w-full mx-auto flex">
        <main className="flex-1 min-w-0 flex flex-col">
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-3xl mx-auto px-4 sm:px-5 py-6 space-y-4">
              {messages.length === 0 && (
                <Empty
                  icon={<PulseIcon size={32} />}
                  title="Check any website"
                  description="Name a site and I'll check its DNS, HTTPS, redirects, speed, security headers and caching, then explain what to fix. Your reports are saved, so you can come back and compare."
                  contents={
                    <div className="flex flex-wrap justify-center gap-2">
                      {EXAMPLES.map((prompt) => (
                        <Button
                          key={prompt}
                          variant="outline"
                          size="sm"
                          disabled={busy || !connected}
                          onClick={() => send(prompt)}
                        >
                          {prompt}
                        </Button>
                      ))}
                    </div>
                  }
                />
              )}

              {messages.map((message, index) => {
                const isUser = message.role === "user";
                const streamingThis =
                  busy &&
                  message.role === "assistant" &&
                  index === messages.length - 1;
                return (
                  <div key={message.id} className="space-y-2">
                    {message.parts.map((part, i) => {
                      const key = `${message.id}-${i}`;
                      if (isToolUIPart(part)) {
                        return (
                          <ToolPartView
                            key={key}
                            part={part}
                            runs={runs}
                            loadReport={loadReport}
                          />
                        );
                      }
                      if (part.type !== "text" || !part.text) return null;
                      return isUser ? (
                        <div key={key} className="flex justify-end">
                          <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-kumo-contrast text-kumo-inverse leading-relaxed whitespace-pre-wrap">
                            {part.text}
                          </div>
                        </div>
                      ) : (
                        <div key={key} className="flex justify-start">
                          <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-kumo-base text-kumo-default leading-relaxed">
                            <Streamdown
                              className="sd-theme rounded-2xl rounded-bl-md p-3"
                              controls={false}
                              isAnimating={streamingThis}
                            >
                              {part.text}
                            </Streamdown>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {error && (
                <div className="flex items-start justify-between gap-3 rounded-xl ring-2 ring-kumo-danger bg-kumo-base px-4 py-3">
                  <div className="flex items-start gap-2 text-sm">
                    <WarningIcon
                      size={16}
                      className="text-kumo-danger mt-0.5 shrink-0"
                    />
                    {error.message}
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
          </div>

          <div className="border-t border-kumo-line bg-kumo-base">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                send(input);
              }}
              className="max-w-3xl mx-auto px-4 sm:px-5 py-3"
            >
              <div className="flex items-end gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-sm focus-within:ring-2 focus-within:ring-kumo-ring focus-within:border-transparent transition-shadow">
                <InputArea
                  ref={textareaRef}
                  value={input}
                  onValueChange={setInput}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      send(input);
                    }
                  }}
                  onInput={(e) => {
                    const el = e.currentTarget;
                    el.style.height = "auto";
                    el.style.height = `${el.scrollHeight}px`;
                  }}
                  placeholder="Check a site, e.g. example.com, or ask what changed since last time"
                  aria-label="Message"
                  disabled={!connected || busy}
                  rows={1}
                  className="flex-1 ring-0! focus:ring-0! shadow-none! bg-transparent! outline-none! resize-none max-h-40"
                />
                {busy ? (
                  <Button
                    type="button"
                    variant="secondary"
                    shape="square"
                    aria-label="Stop"
                    icon={<StopIcon size={18} />}
                    onClick={stop}
                  />
                ) : (
                  <Button
                    type="submit"
                    variant="primary"
                    shape="square"
                    aria-label="Send"
                    disabled={!input.trim() || !connected}
                    icon={<PaperPlaneRightIcon size={18} />}
                  />
                )}
              </div>
            </form>
            <div className="flex justify-center pb-2">
              <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
            </div>
          </div>
        </main>

        <aside className="hidden lg:flex w-80 shrink-0 flex-col border-l border-kumo-line bg-kumo-base min-h-0">
          <div className="px-4 py-3 border-b border-kumo-line flex items-center justify-between">
            <Text size="sm" bold>
              {selected ? "Report" : "Recent checks"}
            </Text>
            {selected && (
              <Button
                variant="ghost"
                size="sm"
                icon={<ArrowClockwiseIcon size={12} />}
                onClick={() => setSelectedRun(null)}
              >
                All checks
              </Button>
            )}
          </div>
          <div className="flex-1 overflow-y-auto p-3">
            {selected ? (
              <RunCard
                runId={selected.runId}
                run={selected}
                loadReport={loadReport}
              />
            ) : (
              <RecentChecks
                runs={runs}
                selected={selectedRun}
                onSelect={setSelectedRun}
              />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

export default function Root() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-dvh text-kumo-inactive">
          Loading…
        </div>
      }
    >
      <App />
    </Suspense>
  );
}
