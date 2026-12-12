/**
 * Shapes saved reports for the model: compact, and with the comparison
 * between runs already worked out, so the model narrates a diff instead
 * of computing one.
 */
import type { Finding, Report } from "./shared";

const isProblem = (f: Finding) =>
  f.severity === "critical" || f.severity === "warning";

export function compactReport(report: Report) {
  return {
    checkedAt: new Date(report.createdAt).toISOString(),
    url: report.url,
    score: report.score,
    problems: report.findings.filter(isProblem).map((f) => ({
      severity: f.severity,
      title: f.title,
      evidence: f.evidence,
      fix: f.fix
    })),
    notes: report.findings
      .filter((f) => f.severity === "info")
      .map((f) => f.title),
    passed: report.findings
      .filter((f) => f.severity === "pass")
      .map((f) => f.title),
    responseMs: report.metrics.ttfbMs
  };
}

export function compareReports(previous: Report, latest: Report) {
  const before = new Map(
    previous.findings.filter(isProblem).map((f) => [f.id, f])
  );
  const after = new Map(
    latest.findings.filter(isProblem).map((f) => [f.id, f])
  );
  return {
    scoreChange: latest.score - previous.score,
    fixed: [...before.keys()]
      .filter((id) => !after.has(id))
      .map((id) => before.get(id)!.title),
    newProblems: [...after.keys()]
      .filter((id) => !before.has(id))
      .map((id) => after.get(id)!.title),
    stillOpen: [...after.keys()]
      .filter((id) => before.has(id))
      .map((id) => after.get(id)!.title),
    responseMs: {
      before: previous.metrics.ttfbMs,
      after: latest.metrics.ttfbMs
    }
  };
}

export function siteHistory(
  host: string,
  reports: Report[],
  totalChecks: number
) {
  if (reports.length === 0) {
    return {
      host,
      totalChecks: 0,
      note: "No saved reports for this site. Offer to check it."
    };
  }
  const [latest, previous] = reports;
  return {
    host,
    totalChecks,
    latest: compactReport(latest),
    previous: previous ? compactReport(previous) : null,
    changesSincePrevious: previous ? compareReports(previous, latest) : null
  };
}
