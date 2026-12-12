import { describe, expect, it } from "vitest";
import { compareReports, siteHistory } from "../src/history";
import type { Finding, Report } from "../src/shared";

const f = (id: string, severity: Finding["severity"]): Finding => ({
  id,
  severity,
  title: id,
  detail: "",
  fix: severity === "pass" ? undefined : "fix"
});

const report = (score: number, findings: Finding[], createdAt = 0): Report => ({
  runId: `r${createdAt}`,
  host: "example.com",
  url: "https://example.com/",
  createdAt,
  score,
  findings,
  summary: null,
  metrics: {
    dnsMs: 5,
    ttfbMs: 100,
    totalMs: 100,
    redirects: 0,
    finalUrl: null,
    status: 200
  }
});

describe("compareReports", () => {
  it("lists fixed, new and still-open problems by finding ID", () => {
    const before = report(76, [
      f("header-hsts-missing", "warning"),
      f("header-csp-missing", "warning"),
      f("dns-no-ipv6", "info")
    ]);
    const after = report(
      84,
      [
        f("header-csp-missing", "warning"),
        f("speed-slow", "warning"),
        f("dns-ok", "pass")
      ],
      1
    );
    expect(compareReports(before, after)).toMatchObject({
      scoreChange: 8,
      fixed: ["header-hsts-missing"],
      newProblems: ["speed-slow"],
      stillOpen: ["header-csp-missing"]
    });
  });
});

describe("siteHistory", () => {
  it("says when there is nothing saved", () => {
    expect(siteHistory("example.com", [], 0)).toMatchObject({
      totalChecks: 0,
      note: expect.stringContaining("No saved reports")
    });
  });

  it("returns the latest report without a comparison when there is only one", () => {
    const h = siteHistory(
      "example.com",
      [report(100, [f("dns-ok", "pass")])],
      1
    );
    expect(h).toMatchObject({
      totalChecks: 1,
      previous: null,
      changesSincePrevious: null
    });
  });
});
