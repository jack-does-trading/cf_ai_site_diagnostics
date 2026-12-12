import { describe, expect, it } from "vitest";
import { evaluate, score } from "../src/checks/rules";
import type { CheckResults, DnsResult, HttpResult } from "../src/checks/types";

const goodDns: DnsResult = {
  status: "ok",
  ipv4: ["104.16.1.1"],
  ipv6: ["2606:4700::1"],
  cnames: [],
  dnssec: true,
  ms: 12
};

const goodHeaders = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'self'; frame-ancestors 'self'",
  "x-content-type-options": "nosniff",
  "cache-control": "public, max-age=300",
  "cf-ray": "abc123-LHR"
};

function okHttp(
  overrides: Partial<NonNullable<HttpResult["final"]>> = {}
): HttpResult {
  const final = {
    url: "https://example.com/",
    status: 200,
    ms: 120,
    headers: goodHeaders,
    ...overrides
  };
  return {
    hops: [{ url: final.url, status: final.status, ms: final.ms }],
    final,
    totalMs: final.ms
  };
}

function results(overrides: Partial<CheckResults> = {}): CheckResults {
  return {
    target: {
      input: "example.com",
      url: "https://example.com/",
      host: "example.com"
    },
    dns: goodDns,
    http: okHttp(),
    httpUpgrade: {
      outcome: "redirects",
      status: 301,
      location: "https://example.com/"
    },
    ...overrides
  };
}

const ids = (r: CheckResults) => evaluate(r).map((f) => f.id);
const bySeverity = (r: CheckResults, severity: string) =>
  evaluate(r)
    .filter((f) => f.severity === severity)
    .map((f) => f.id);

describe("evaluate", () => {
  it("gives a well-configured site only passes and a full score", () => {
    const findings = evaluate(results());
    expect(
      findings.filter(
        (f) => f.severity === "critical" || f.severity === "warning"
      )
    ).toEqual([]);
    expect(findings.map((f) => f.id)).toEqual(
      expect.arrayContaining([
        "dns-ok",
        "dns-dnssec",
        "http-ok",
        "https-upgrade",
        "speed-ok",
        "header-hsts",
        "header-csp",
        "cdn"
      ])
    );
    expect(score(findings)).toBe(100);
  });

  it("stops at DNS when the domain does not exist", () => {
    const r = results({
      dns: { ...goodDns, status: "nxdomain", ipv4: [], ipv6: [] },
      http: null
    });
    expect(ids(r)).toEqual(["dns-nxdomain"]);
    expect(score(evaluate(r))).toBe(0);
  });

  it("refuses domains that only point to private addresses", () => {
    const r = results({
      dns: { ...goodDns, ipv4: ["10.0.0.5"], ipv6: [] },
      http: null
    });
    expect(ids(r)).toEqual(["dns-private-address"]);
  });

  it("flags missing IPv6 and DNSSEC as info only", () => {
    const r = results({ dns: { ...goodDns, ipv6: [], dnssec: false } });
    expect(bySeverity(r, "info")).toEqual(
      expect.arrayContaining(["dns-no-ipv6", "dns-no-dnssec"])
    );
    expect(score(evaluate(r))).toBe(100);
  });

  it("treats 403 and 429 as the checker being blocked, not the site being down", () => {
    const r = results({ http: okHttp({ status: 403 }) });
    expect(bySeverity(r, "warning")).toContain("http-blocked");
    expect(bySeverity(r, "critical")).toEqual([]);
  });

  it.each([
    [500, "http-server-error"],
    [404, "http-client-error"]
  ])("reports HTTP %i as critical", (status, id) => {
    const r = results({ http: okHttp({ status }) });
    expect(bySeverity(r, "critical")).toContain(id);
    expect(ids(r)).not.toContain("header-csp-missing");
  });

  it("explains connection failures", () => {
    const r = results({
      http: {
        hops: [],
        final: null,
        totalMs: 10000,
        error: { kind: "timeout", message: "x" }
      }
    });
    expect(bySeverity(r, "critical")).toEqual(["http-timeout"]);
    expect(score(evaluate(r))).toBe(0);
  });

  it("flags plain-HTTP pages and missing upgrades", () => {
    const plain = results({ http: okHttp({ url: "http://example.com/" }) });
    expect(bySeverity(plain, "critical")).toContain("https-not-used");
    // Reachable but insecure: penalised, not zeroed.
    expect(score(evaluate(plain))).toBe(
      65 - 8 * bySeverity(plain, "warning").length
    );
    const noUpgrade = results({
      httpUpgrade: { outcome: "serves", status: 200 }
    });
    expect(bySeverity(noUpgrade, "warning")).toContain("https-no-upgrade");
    const temporary = results({
      httpUpgrade: {
        outcome: "redirects",
        status: 302,
        location: "https://example.com/"
      }
    });
    expect(bySeverity(temporary, "info")).toContain("https-upgrade-temporary");
  });

  it("grades response time", () => {
    expect(ids(results({ http: okHttp({ ms: 2500 }) }))).toContain(
      "speed-slow"
    );
    expect(ids(results({ http: okHttp({ ms: 1000 }) }))).toContain(
      "speed-moderate"
    );
  });

  it("flags long redirect chains", () => {
    const http = okHttp();
    http.hops = [
      { url: "https://a.com/", status: 301, ms: 10 },
      { url: "https://b.com/", status: 301, ms: 10 },
      { url: "https://c.com/", status: 301, ms: 10 },
      { url: "https://example.com/", status: 200, ms: 10 }
    ];
    expect(bySeverity(results({ http }), "warning")).toContain(
      "redirect-chain"
    );
  });

  it("flags missing and weak security headers", () => {
    const r = results({
      http: okHttp({
        headers: { server: "Apache/2.4.41 (Ubuntu)", "x-powered-by": "PHP/8.1" }
      })
    });
    expect(bySeverity(r, "warning")).toEqual(
      expect.arrayContaining(["header-hsts-missing", "header-csp-missing"])
    );
    expect(bySeverity(r, "info")).toEqual(
      expect.arrayContaining([
        "header-nosniff-missing",
        "header-framing",
        "header-version-leak",
        "cache-missing"
      ])
    );
    expect(score(evaluate(r))).toBe(84);

    const short = results({
      http: okHttp({
        headers: { ...goodHeaders, "strict-transport-security": "max-age=300" }
      })
    });
    expect(bySeverity(short, "info")).toContain("header-hsts-short");
  });

  it("gives every non-pass finding a fix, and every finding an ID that is unique", () => {
    const r = results({
      dns: { ...goodDns, ipv6: [], dnssec: false },
      http: okHttp({ headers: {} })
    });
    const findings = evaluate(r);
    for (const f of findings.filter(
      (f) => f.severity === "warning" || f.severity === "critical"
    )) {
      expect(f.fix, f.id).toBeTruthy();
    }
    expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length);
  });
});
