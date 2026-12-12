/** Data shapes shared by the checks, the workflow, the agent and the UI. */

export type Severity = "critical" | "warning" | "info" | "pass";

export interface Finding {
  /** Stable rule ID, used to compare reports over time. */
  id: string;
  severity: Severity;
  title: string;
  /** What this means, in plain language. */
  detail: string;
  /** The raw value the rule saw, e.g. a header or status code. */
  evidence?: string;
  /** What to change. Omitted for passes. */
  fix?: string;
}

export type DnsStatus = "ok" | "nxdomain" | "servfail" | "no-records" | "error";

export interface DnsResult {
  status: DnsStatus;
  ipv4: string[];
  ipv6: string[];
  /** CNAME chain, in resolution order. */
  cnames: string[];
  /** True when the resolver validated the answer with DNSSEC (AD flag). */
  dnssec: boolean;
  ms: number;
  error?: string;
}

export interface HttpHop {
  url: string;
  status: number;
  location?: string;
  ms: number;
}

export type HttpErrorKind =
  | "timeout"
  | "tls"
  | "connection"
  | "too-many-redirects"
  | "redirect-loop"
  | "unsafe-redirect";

export interface HttpResult {
  hops: HttpHop[];
  /** Last response received; null when no response was received. */
  final: {
    url: string;
    status: number;
    /** Time to response headers for the last hop, in ms. */
    ms: number;
    headers: Record<string, string>;
  } | null;
  totalMs: number;
  error?: { kind: HttpErrorKind; message: string };
}

/** Result of requesting the plain-HTTP version of the site. */
export interface HttpUpgradeResult {
  /** "redirects": sends visitors to HTTPS; "serves": answers over plain HTTP; "refused": no answer on port 80. */
  outcome: "redirects" | "serves" | "refused";
  status?: number;
  location?: string;
}

export interface CheckResults {
  target: { input: string; url: string; host: string };
  dns: DnsResult;
  /** Null when DNS failed or pointed somewhere we must not fetch. */
  http: HttpResult | null;
  httpUpgrade: HttpUpgradeResult | null;
}
