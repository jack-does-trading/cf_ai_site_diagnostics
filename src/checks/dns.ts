/**
 * DNS lookups through Cloudflare's 1.1.1.1 resolver, using its JSON
 * DNS-over-HTTPS API. Workers cannot open UDP sockets for normal DNS,
 * and this API also reports whether DNSSEC validated the answer.
 */
import type { DnsResult } from "./types";

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const TIMEOUT_MS = 5000;

const RCODE_NXDOMAIN = 3;
const RCODE_SERVFAIL = 2;
const TYPE_A = 1;
const TYPE_CNAME = 5;
const TYPE_AAAA = 28;

interface DohAnswer {
  name: string;
  type: number;
  data: string;
}

interface DohResponse {
  Status: number;
  AD: boolean;
  Answer?: DohAnswer[];
}

async function query(
  host: string,
  type: "A" | "AAAA",
  fetchImpl: typeof fetch
): Promise<DohResponse> {
  const url = `${DOH_URL}?name=${encodeURIComponent(host)}&type=${type}`;
  const res = await fetchImpl(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`DNS resolver returned HTTP ${res.status}`);
  return (await res.json()) as DohResponse;
}

export async function checkDns(
  host: string,
  fetchImpl: typeof fetch = fetch
): Promise<DnsResult> {
  const started = Date.now();
  let a: DohResponse;
  let aaaa: DohResponse;
  try {
    [a, aaaa] = await Promise.all([
      query(host, "A", fetchImpl),
      query(host, "AAAA", fetchImpl)
    ]);
  } catch (err) {
    return {
      status: "error",
      ipv4: [],
      ipv6: [],
      cnames: [],
      dnssec: false,
      ms: Date.now() - started,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  const ms = Date.now() - started;
  const answers = [...(a.Answer ?? []), ...(aaaa.Answer ?? [])];
  const ipv4 = unique(
    (a.Answer ?? []).filter((r) => r.type === TYPE_A).map((r) => r.data)
  );
  const ipv6 = unique(
    (aaaa.Answer ?? []).filter((r) => r.type === TYPE_AAAA).map((r) => r.data)
  );
  const cnames = unique(
    answers
      .filter((r) => r.type === TYPE_CNAME)
      .map((r) => r.data.replace(/\.$/, ""))
  );
  const dnssec = a.AD && aaaa.AD;

  if (a.Status === RCODE_NXDOMAIN) {
    return { status: "nxdomain", ipv4, ipv6, cnames, dnssec, ms };
  }
  if (a.Status === RCODE_SERVFAIL && ipv4.length === 0 && ipv6.length === 0) {
    return { status: "servfail", ipv4, ipv6, cnames, dnssec, ms };
  }
  if (ipv4.length === 0 && ipv6.length === 0) {
    return { status: "no-records", ipv4, ipv6, cnames, dnssec, ms };
  }
  return { status: "ok", ipv4, ipv6, cnames, dnssec, ms };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
