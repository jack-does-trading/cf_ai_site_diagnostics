/**
 * HTTP checks: follows redirects one hop at a time so each hop can be
 * timed, checked for loops and re-validated against the URL rules.
 * Response bodies are never read; only status and headers matter.
 */
import { parseSiteUrl } from "./url";
import type { HttpResult, HttpUpgradeResult } from "./types";

export const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10_000;
const USER_AGENT =
  "Mozilla/5.0 (compatible; SiteDiagnostics/1.0; +https://github.com/jack-does-trading/cf_ai_site_diagnostics)";

function request(url: string, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: { "user-agent": USER_AGENT, accept: "text/html,*/*;q=0.8" },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
}

function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export function classifyFetchError(err: unknown): {
  kind: "timeout" | "tls" | "connection";
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timed? ?out/i.test(message)
  ) {
    return {
      kind: "timeout",
      message: `No response within ${TIMEOUT_MS / 1000} seconds.`
    };
  }
  if (/ssl|tls|certificate|handshake/i.test(message)) {
    return { kind: "tls", message };
  }
  return { kind: "connection", message };
}

const isRedirect = (status: number) =>
  status >= 300 && status < 400 && status !== 304;

export async function checkHttp(
  startUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<HttpResult> {
  const started = Date.now();
  const hops: HttpResult["hops"] = [];
  const seen = new Set<string>();
  let current = startUrl;

  for (;;) {
    if (seen.has(current)) {
      return {
        hops,
        final: null,
        totalMs: Date.now() - started,
        error: {
          kind: "redirect-loop",
          message: `Redirects loop back to ${current}.`
        }
      };
    }
    seen.add(current);

    const hopStarted = Date.now();
    let res: Response;
    try {
      res = await request(current, fetchImpl);
    } catch (err) {
      return {
        hops,
        final: null,
        totalMs: Date.now() - started,
        error: classifyFetchError(err)
      };
    }
    const ms = Date.now() - hopStarted;
    await res.body?.cancel();

    const location = res.headers.get("location") ?? undefined;
    hops.push({ url: current, status: res.status, location, ms });

    if (!isRedirect(res.status) || !location) {
      return {
        hops,
        final: {
          url: current,
          status: res.status,
          ms,
          headers: headerRecord(res.headers)
        },
        totalMs: Date.now() - started
      };
    }

    if (hops.length > MAX_REDIRECTS) {
      return {
        hops,
        final: null,
        totalMs: Date.now() - started,
        error: {
          kind: "too-many-redirects",
          message: `More than ${MAX_REDIRECTS} redirects.`
        }
      };
    }

    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      return {
        hops,
        final: {
          url: current,
          status: res.status,
          ms,
          headers: headerRecord(res.headers)
        },
        totalMs: Date.now() - started
      };
    }
    const parsed = parseSiteUrl(next);
    if (!parsed.ok) {
      return {
        hops,
        final: null,
        totalMs: Date.now() - started,
        error: {
          kind: "unsafe-redirect",
          message: `Redirects to ${next}, which was not followed: ${parsed.reason}`
        }
      };
    }
    current = parsed.url.toString();
  }
}

const MAX_UPGRADE_HOPS = 3;

/**
 * Requests the plain-HTTP homepage to see whether it sends visitors to
 * HTTPS. Follows a few plain-HTTP redirects first, because many sites
 * upgrade in two steps (http://example.com -> http://www.example.com -> https).
 */
export async function checkHttpUpgrade(
  host: string,
  fetchImpl: typeof fetch = fetch
): Promise<HttpUpgradeResult> {
  let current = `http://${host}/`;
  let firstStatus: number | undefined;
  for (let hop = 0; hop < MAX_UPGRADE_HOPS; hop++) {
    let res: Response;
    try {
      res = await request(current, fetchImpl);
    } catch {
      return hop === 0
        ? { outcome: "refused" }
        : { outcome: "serves", status: firstStatus };
    }
    await res.body?.cancel();
    firstStatus ??= res.status;
    const location = res.headers.get("location") ?? undefined;
    if (!isRedirect(res.status) || !location) {
      return { outcome: "serves", status: res.status };
    }
    let target: URL;
    try {
      target = new URL(location, current);
    } catch {
      return { outcome: "serves", status: res.status, location };
    }
    if (target.protocol === "https:") {
      return {
        outcome: "redirects",
        status: firstStatus,
        location: target.toString()
      };
    }
    const parsed = parseSiteUrl(target.toString());
    if (!parsed.ok) return { outcome: "serves", status: res.status, location };
    current = parsed.url.toString();
  }
  return { outcome: "serves", status: firstStatus };
}
