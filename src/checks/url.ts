/**
 * Turns what the user typed into a URL we are willing to fetch.
 *
 * The app fetches URLs supplied by strangers, so it only accepts public
 * websites: http or https, a real domain name, default ports, and no
 * credentials. Cloudflare's network cannot reach private networks anyway;
 * these checks are a second layer and also give clearer error messages.
 */

export type ParsedSite =
  | { ok: true; url: URL; host: string }
  | { ok: false; reason: string };

const BLOCKED_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "private",
  "test",
  "invalid",
  "example",
  "onion",
  "arpa"
];

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export function parseSiteUrl(input: string): ParsedSite {
  // Strip wrapping quotes/brackets and trailing sentence punctuation, in any
  // order, e.g. '"wikipedia.org".' or '(<https://a.com>)'.
  let text = input.trim();
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(/^[<"'(`]+|[>"')`]+$/g, "").replace(/[.,!?;:]+$/, "");
  }
  if (!text) return { ok: false, reason: "No website was given." };
  if (/\s/.test(text)) {
    return { ok: false, reason: `"${text}" is not a single web address.` };
  }

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (
    !hasScheme &&
    /^[a-z][a-z0-9+.-]*:/i.test(text) &&
    !/^[^:]+:\d+/.test(text)
  ) {
    return {
      ok: false,
      reason: "Only http and https addresses can be checked."
    };
  }

  let url: URL;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: `"${text}" is not a valid web address.` };
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      ok: false,
      reason: "Only http and https addresses can be checked."
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      reason: "Addresses containing a username or password are not checked."
    };
  }
  if (url.port) {
    return {
      ok: false,
      reason:
        "Only sites on the standard web ports (80 and 443) can be checked."
    };
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || IPV4.test(host)) {
    return {
      ok: false,
      reason: "Please give a domain name, not an IP address."
    };
  }
  if (!host.includes(".")) {
    return { ok: false, reason: `"${host}" is not a public domain name.` };
  }
  const tld = host.split(".").pop() ?? "";
  if (BLOCKED_SUFFIXES.includes(tld)) {
    return {
      ok: false,
      reason: `".${tld}" addresses are not on the public internet.`
    };
  }
  if (host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) {
    return { ok: false, reason: `"${host}" is not a valid domain name.` };
  }

  url.hash = "";
  url.hostname = host;
  return { ok: true, url, host };
}

/** Key used to group reports for one site: "www.example.com" and "example.com" share history. */
export function siteKey(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

/** True for addresses that are not on the public internet. */
export function isPrivateAddress(ip: string): boolean {
  if (IPV4.test(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && ip.split(".")[2] === "0") ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  if (v6 === "::" || v6 === "::1") return true;
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  return /^(fc|fd|fe[89ab]|ff)/.test(v6);
}
