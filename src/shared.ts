/** Types shared by the agent, the workflow and the browser. */
import type { Finding } from "./checks/types";

export type { Finding, Severity } from "./checks/types";

export type Stage =
  | "queued"
  | "dns"
  | "http"
  | "analyse"
  | "summarise"
  | "done"
  | "error";

export const STAGE_LABELS: Record<Stage, string> = {
  queued: "Starting",
  dns: "Looking up DNS",
  http: "Connecting and following redirects",
  analyse: "Checking headers and HTTPS",
  summarise: "Writing the diagnosis",
  done: "Done",
  error: "Failed"
};

/** One check as tracked in agent state. Small, because state syncs to every open tab. */
export interface RunState {
  runId: string;
  host: string;
  url: string;
  stage: Stage;
  startedAt: number;
  finishedAt?: number;
  score?: number;
  counts?: { critical: number; warning: number };
  error?: string;
}

export interface AgentState {
  /** Most recent checks, newest first. */
  runs: RunState[];
}

/** A finished check, stored in the agent's SQLite database. */
export interface Report {
  runId: string;
  host: string;
  url: string;
  createdAt: number;
  score: number;
  findings: Finding[];
  /** LLM-written explanation; null if the model call failed. */
  summary: string | null;
  metrics: {
    dnsMs: number;
    ttfbMs: number | null;
    totalMs: number | null;
    redirects: number;
    finalUrl: string | null;
    status: number | null;
  };
}

/** Parameters the agent passes to the diagnosis workflow. */
export interface DiagnosisParams {
  input: string;
  url: string;
  host: string;
}

export type DiagnosisProgress = { stage: Stage };
