/**
 * Turns raw check results into findings. Every finding comes from a rule
 * here, never from the LLM: the model only ranks and explains them, so it
 * cannot report a problem that was not measured.
 */
import { MAX_REDIRECTS } from "./http";
import { isPrivateAddress } from "./url";
import type { CheckResults, Finding, HttpResult } from "./types";

export const SLOW_MS = 1800;
export const OK_MS = 800;
const HSTS_MIN_SECONDS = 15_552_000; // 180 days

export function evaluate(results: CheckResults): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);
  const { dns, http, httpUpgrade, target } = results;

  // ── DNS ──────────────────────────────────────────────────────────────
  switch (dns.status) {
    case "nxdomain":
      add({
        id: "dns-nxdomain",
        severity: "critical",
        title: "Domain does not exist",
        detail: `DNS says ${target.host} does not exist, so nobody can reach it.`,
        evidence: "NXDOMAIN",
        fix: "Check the spelling. If it is your domain, check that it is registered and has not expired, and that its DNS zone is set up."
      });
      return findings;
    case "servfail":
      add({
        id: "dns-servfail",
        severity: "critical",
        title: "DNS lookup fails",
        detail:
          "The domain's DNS servers gave an error, so browsers cannot find the site.",
        evidence: "SERVFAIL",
        fix: "Check the domain's nameservers and DNSSEC setup at your registrar and DNS provider. Broken DNSSEC is a common cause."
      });
      return findings;
    case "error":
      add({
        id: "dns-error",
        severity: "critical",
        title: "DNS lookup could not be completed",
        detail:
          "The DNS check itself failed, so the result is unknown. This is usually temporary.",
        evidence: dns.error,
        fix: "Run the check again in a minute."
      });
      return findings;
    case "no-records":
      add({
        id: "dns-no-address",
        severity: "critical",
        title: "Domain has no web address",
        detail: `${target.host} exists but has no A or AAAA record, so browsers have no server to connect to.`,
        fix: "Add an A record (IPv4) or AAAA record (IPv6), or a CNAME to your host, for this name."
      });
      return findings;
  }

  const addresses = [...dns.ipv4, ...dns.ipv6];
  if (addresses.every(isPrivateAddress)) {
    add({
      id: "dns-private-address",
      severity: "critical",
      title: "Domain points to a private address",
      detail:
        "Every address for this domain is on a private network, so it cannot be reached from the internet. It was not fetched.",
      evidence: addresses.join(", "),
      fix: "Point the domain's DNS records at a public server."
    });
    return findings;
  }

  add({
    id: "dns-ok",
    severity: "pass",
    title: "DNS resolves",
    detail: `Found ${dns.ipv4.length} IPv4 and ${dns.ipv6.length} IPv6 address(es) in ${dns.ms} ms.`,
    evidence: [
      ...dns.cnames.map((c) => `CNAME ${c}`),
      ...addresses.slice(0, 4)
    ].join(", ")
  });
  if (dns.ipv6.length === 0) {
    add({
      id: "dns-no-ipv6",
      severity: "info",
      title: "No IPv6 address",
      detail:
        "The site is only reachable over IPv4. Most visitors are unaffected, but some mobile networks prefer IPv6.",
      fix: "Add an AAAA record. Most CDNs and hosts can provide one."
    });
  }
  add(
    dns.dnssec
      ? {
          id: "dns-dnssec",
          severity: "pass",
          title: "DNSSEC is enabled",
          detail:
            "DNS answers for this domain are signed, which protects visitors from forged DNS responses."
        }
      : {
          id: "dns-no-dnssec",
          severity: "info",
          title: "DNSSEC is not enabled",
          detail:
            "DNS answers are not signed. This is common, but signing protects visitors from forged DNS responses.",
          fix: "Enable DNSSEC with your DNS provider, then add the DS record at your registrar."
        }
  );

  if (!http) return findings;

  // ── Reachability ─────────────────────────────────────────────────────
  if (http.error) {
    add(httpErrorFinding(http));
    return findings;
  }
  const final = http.final;
  if (!final) return findings;
  const status = final.status;

  if (status === 403 || status === 429) {
    add({
      id: "http-blocked",
      severity: "warning",
      title: "The site blocked our checker",
      detail: `The site answered ${status}, probably because it filters automated requests. Real visitors may be fine; the remaining results are limited.`,
      evidence: `HTTP ${status}`,
      fix: "If this is your site and you expect automated monitoring to work, review your bot or rate-limiting rules."
    });
  } else if (status >= 500) {
    add({
      id: "http-server-error",
      severity: "critical",
      title: "Server error",
      detail: `The server answered ${status}, so visitors see an error page instead of the site.`,
      evidence: `HTTP ${status}`,
      fix: "Check the server or application logs at the time of this check."
    });
  } else if (status >= 400) {
    add({
      id: "http-client-error",
      severity: "critical",
      title: status === 404 ? "Page not found" : "Page returns an error",
      detail: `The page answered ${status} instead of showing content.`,
      evidence: `HTTP ${status} at ${final.url}`,
      fix: "Check the address. If the page moved, redirect the old address to the new one with a 301."
    });
  } else if (status >= 300) {
    add({
      id: "http-bad-redirect",
      severity: "warning",
      title: "Redirect with no destination",
      detail: `The server answered ${status} but gave no usable Location header, so browsers do not know where to go.`,
      evidence: `HTTP ${status}`,
      fix: "Send a Location header with the full destination address."
    });
  } else {
    add({
      id: "http-ok",
      severity: "pass",
      title: "Site responds",
      detail: `The page answered ${status}.`,
      evidence: final.url
    });
  }

  // ── HTTPS ────────────────────────────────────────────────────────────
  const finalIsHttps = final.url.startsWith("https://");
  if (!finalIsHttps) {
    add({
      id: "https-not-used",
      severity: "critical",
      title: "Page is served without HTTPS",
      detail:
        "Visitors end up on an unencrypted page, so anyone on their network can read or change it, and browsers mark it 'Not secure'.",
      evidence: final.url,
      fix: "Install a TLS certificate (free from your CDN or Let's Encrypt) and redirect all HTTP traffic to HTTPS."
    });
  } else if (httpUpgrade?.outcome === "serves") {
    add({
      id: "https-no-upgrade",
      severity: "warning",
      title: "HTTP is not redirected to HTTPS",
      detail: `http://${target.host}/ is served without encryption instead of sending visitors to the HTTPS version.`,
      evidence: httpUpgrade.status ? `HTTP ${httpUpgrade.status}` : undefined,
      fix: "Redirect every plain-HTTP request to HTTPS with a 301. On Cloudflare, turn on 'Always Use HTTPS'."
    });
  } else if (httpUpgrade?.outcome === "redirects") {
    const permanent = httpUpgrade.status === 301 || httpUpgrade.status === 308;
    add(
      permanent
        ? {
            id: "https-upgrade",
            severity: "pass",
            title: "HTTP redirects to HTTPS",
            detail:
              "Visitors who type the address without https:// are sent to the secure version.",
            evidence: `HTTP ${httpUpgrade.status} → ${httpUpgrade.location}`
          }
        : {
            id: "https-upgrade-temporary",
            severity: "info",
            title: "HTTP to HTTPS redirect is temporary",
            detail:
              "Visitors are sent to HTTPS, but with a temporary redirect, so browsers and search engines keep trying the insecure address first.",
            evidence: `HTTP ${httpUpgrade.status} → ${httpUpgrade.location}`,
            fix: "Use a permanent redirect (301 or 308)."
          }
    );
  }

  // ── Speed and redirects ──────────────────────────────────────────────
  const redirects = http.hops.length - 1;
  if (redirects > 2) {
    add({
      id: "redirect-chain",
      severity: "warning",
      title: "Long redirect chain",
      detail: `Visitors pass through ${redirects} redirects before reaching the page. Each one adds a round trip.`,
      evidence: http.hops.map((h) => `${h.status} ${h.url}`).join(" → "),
      fix: "Link and redirect straight to the final address."
    });
  }
  if (status < 400) {
    if (final.ms > SLOW_MS) {
      add({
        id: "speed-slow",
        severity: "warning",
        title: "Slow server response",
        detail: `The server took ${final.ms} ms to start answering (time to first byte). Under ${OK_MS} ms is good. Measured from Cloudflare's network, not from your location.`,
        evidence: `${final.ms} ms`,
        fix: "Cache the page at a CDN, or find what the server does before it responds (database queries, rendering)."
      });
    } else if (final.ms > OK_MS) {
      add({
        id: "speed-moderate",
        severity: "info",
        title: "Server response could be faster",
        detail: `The server took ${final.ms} ms to start answering. Under ${OK_MS} ms is good.`,
        evidence: `${final.ms} ms`,
        fix: "Caching the page at a CDN usually brings this down."
      });
    } else {
      add({
        id: "speed-ok",
        severity: "pass",
        title: "Fast server response",
        detail: `The server started answering in ${final.ms} ms.`,
        evidence: `${final.ms} ms`
      });
    }
  }

  // ── Headers: only meaningful on a successful HTTPS page ──────────────
  if (status >= 300 || !finalIsHttps) return findings;
  const h = final.headers;

  const hsts = h["strict-transport-security"];
  const maxAge = Number(/max-age=(\d+)/i.exec(hsts ?? "")?.[1] ?? 0);
  if (!hsts) {
    add({
      id: "header-hsts-missing",
      severity: "warning",
      title: "No HSTS header",
      detail:
        "Without Strict-Transport-Security, a visitor's first request can still go over plain HTTP, where it can be intercepted.",
      fix: "Send Strict-Transport-Security: max-age=31536000; includeSubDomains once every subdomain supports HTTPS."
    });
  } else if (maxAge < HSTS_MIN_SECONDS) {
    add({
      id: "header-hsts-short",
      severity: "info",
      title: "HSTS duration is short",
      detail:
        "HSTS is on, but browsers forget it quickly, which weakens the protection.",
      evidence: hsts,
      fix: "Raise max-age to at least 15552000 (180 days); 31536000 (one year) is typical."
    });
  } else {
    add({
      id: "header-hsts",
      severity: "pass",
      title: "HSTS is enabled",
      detail: "Browsers remember to use HTTPS for this site.",
      evidence: hsts
    });
  }

  const csp = h["content-security-policy"];
  add(
    csp
      ? {
          id: "header-csp",
          severity: "pass",
          title: "Content Security Policy is set",
          detail:
            "The site limits where scripts and other content can load from.",
          evidence: truncate(csp, 120)
        }
      : {
          id: "header-csp-missing",
          severity: "warning",
          title: "No Content Security Policy",
          detail:
            "Without a Content-Security-Policy header, an injected script can run with full access to the page. It is the main defence against cross-site scripting.",
          fix: "Start with Content-Security-Policy-Report-Only to see what would break, then enforce it."
        }
  );

  if ((h["x-content-type-options"] ?? "").toLowerCase() !== "nosniff") {
    add({
      id: "header-nosniff-missing",
      severity: "info",
      title: "No X-Content-Type-Options header",
      detail:
        "Browsers may guess a file's type, which can turn an uploaded file into a script.",
      fix: "Send X-Content-Type-Options: nosniff."
    });
  }

  const framingBlocked =
    /^(deny|sameorigin)$/i.test(h["x-frame-options"] ?? "") ||
    /frame-ancestors/i.test(csp ?? "");
  if (!framingBlocked) {
    add({
      id: "header-framing",
      severity: "info",
      title: "Page can be embedded by other sites",
      detail:
        "Other sites can show this page inside a frame, which enables click-jacking tricks.",
      fix: "Send X-Frame-Options: SAMEORIGIN, or add frame-ancestors 'self' to your Content-Security-Policy."
    });
  }

  const versionLeak = [h["server"], h["x-powered-by"]].filter(
    (v): v is string => !!v && /\d/.test(v)
  );
  if (versionLeak.length > 0) {
    add({
      id: "header-version-leak",
      severity: "info",
      title: "Software versions are visible",
      detail:
        "Response headers reveal software versions, which helps attackers look up known weaknesses.",
      evidence: versionLeak.join(", "),
      fix: "Remove the version from the Server header and drop X-Powered-By."
    });
  }

  // ── Caching and CDN ──────────────────────────────────────────────────
  const cacheControl = h["cache-control"];
  if (!cacheControl) {
    add({
      id: "cache-missing",
      severity: "info",
      title: "No Cache-Control header",
      detail:
        "Browsers and CDNs have to guess how long they may keep this page.",
      fix: "Send an explicit Cache-Control header, e.g. 'public, max-age=300' for pages that change rarely, or 'no-store' for personal ones."
    });
  } else {
    add({
      id: "cache-policy",
      severity: "info",
      title: "Cache policy",
      detail: /no-store|private/i.test(cacheControl)
        ? "This page is not cached by shared caches, so every visit reaches the server. That is correct for personalised pages."
        : "This page has an explicit cache policy.",
      evidence: cacheControl
    });
  }

  const cdn = detectCdn(h);
  if (cdn) {
    add({
      id: "cdn",
      severity: "pass",
      title: `Served through ${cdn}`,
      detail: `Responses come through ${cdn}, which usually means faster delivery and protection from traffic spikes.`
    });
  }

  return findings;
}

function httpErrorFinding(http: HttpResult): Finding {
  const error = http.error!;
  const chain = http.hops.map((h) => `${h.status} ${h.url}`).join(" → ");
  switch (error.kind) {
    case "timeout":
      return {
        id: "http-timeout",
        severity: "critical",
        title: "Site does not respond",
        detail:
          "The server accepted no request within 10 seconds, so visitors see a spinning page or a timeout.",
        evidence: error.message,
        fix: "Check that the server is running and not overloaded, and that a firewall is not dropping traffic."
      };
    case "tls":
      return {
        id: "http-tls",
        severity: "critical",
        title: "Secure connection fails",
        detail:
          "The HTTPS connection could not be set up, usually because the certificate is expired, for another domain, or missing.",
        evidence: error.message,
        fix: "Renew or reinstall the certificate for this exact domain name."
      };
    case "redirect-loop":
      return {
        id: "redirect-loop",
        severity: "critical",
        title: "Redirect loop",
        detail:
          "The site redirects in a circle, so browsers give up with 'too many redirects'.",
        evidence: chain,
        fix: "Check redirect rules at the server and CDN. A common cause is the CDN connecting over HTTP while the server forces HTTPS (on Cloudflare, set SSL mode to Full)."
      };
    case "too-many-redirects":
      return {
        id: "redirect-too-many",
        severity: "critical",
        title: "Too many redirects",
        detail: `The site redirected more than ${MAX_REDIRECTS} times without reaching a page.`,
        evidence: chain,
        fix: "Redirect straight to the final address."
      };
    case "unsafe-redirect":
      return {
        id: "redirect-unsafe",
        severity: "warning",
        title: "Redirects somewhere we do not check",
        detail:
          "The site redirects to an address this tool does not fetch (a private address, an IP address or a non-standard port).",
        evidence: error.message
      };
    default:
      return {
        id: "http-connection",
        severity: "critical",
        title: "Cannot connect to the site",
        detail: "The connection to the server failed.",
        evidence: error.message,
        fix: "Check that the server is running and accepting connections on port 443."
      };
  }
}

function detectCdn(h: Record<string, string>): string | null {
  if (h["cf-ray"]) return "Cloudflare";
  if (h["x-amz-cf-id"]) return "Amazon CloudFront";
  if (h["x-vercel-id"]) return "Vercel";
  if (h["x-nf-request-id"]) return "Netlify";
  if (/akamai/i.test(h["server"] ?? "") || h["x-akamai-transformed"])
    return "Akamai";
  if (h["x-served-by"]?.includes("cache-") || /fastly/i.test(h["via"] ?? ""))
    return "Fastly";
  if (/gws|google/i.test(h["server"] ?? "") || h["x-goog-generation"])
    return "Google";
  return null;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const PENALTY = { critical: 35, warning: 8, info: 0, pass: 0 } as const;

/** Findings meaning visitors cannot use the site at all. */
const UNREACHABLE = new Set([
  "dns-nxdomain",
  "dns-servfail",
  "dns-no-address",
  "dns-private-address",
  "http-timeout",
  "http-tls",
  "http-connection",
  "http-server-error",
  "redirect-loop",
  "redirect-too-many"
]);

/**
 * 0-100 health score, a simple, explainable way to compare runs over time.
 * 0 when visitors cannot use the site at all; otherwise 100 minus 35 per
 * critical and 8 per warning finding. "dns-error" is excluded on purpose:
 * it means our lookup failed, not the site.
 */
export function score(findings: Finding[]): number {
  if (findings.some((f) => UNREACHABLE.has(f.id))) return 0;
  return Math.max(
    0,
    findings.reduce((s, f) => s - PENALTY[f.severity], 100)
  );
}
