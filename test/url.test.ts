import { describe, expect, it } from "vitest";
import { isPrivateAddress, parseSiteUrl, siteKey } from "../src/checks/url";

const ok = (input: string) => {
  const r = parseSiteUrl(input);
  if (!r.ok) throw new Error(`expected ${input} to be accepted: ${r.reason}`);
  return r;
};
const rejected = (input: string) => {
  const r = parseSiteUrl(input);
  expect(r.ok, `expected ${input} to be rejected`).toBe(false);
  return r.ok ? "" : r.reason;
};

describe("parseSiteUrl", () => {
  it("adds https to a bare domain", () => {
    const r = ok("example.com");
    expect(r.url.toString()).toBe("https://example.com/");
    expect(r.host).toBe("example.com");
  });

  it("keeps the scheme, path and query the user gave", () => {
    expect(ok("http://Example.COM/Pricing?a=1#top").url.toString()).toBe(
      "http://example.com/Pricing?a=1"
    );
  });

  it("strips quotes, brackets and trailing punctuation from chat text", () => {
    expect(ok("<https://github.com/login>").url.toString()).toBe(
      "https://github.com/login"
    );
    expect(ok('"wikipedia.org".').host).toBe("wikipedia.org");
    expect(ok("example.com?").host).toBe("example.com");
  });

  it("accepts default ports and internationalised domains", () => {
    expect(ok("https://example.com:443/").url.port).toBe("");
    expect(ok("bücher.de").host).toBe("xn--bcher-kva.de");
  });

  it.each([
    ["", "No website"],
    ["ftp://example.com", "http and https"],
    ["javascript:alert(1)", "http and https"],
    ["file:///etc/passwd", "http and https"],
    ["https://user:pass@example.com", "username or password"],
    ["example.com:8080", "standard web ports"],
    ["http://127.0.0.1", "not an IP address"],
    ["http://[::1]/", "not an IP address"],
    ["localhost", "not a public domain"],
    ["printer.local", "not on the public internet"],
    ["db.internal", "not on the public internet"],
    ["two words.com", "not a single web address"]
  ])("rejects %j", (input, reason) => {
    expect(rejected(input)).toContain(reason);
  });
});

describe("siteKey", () => {
  it("groups www and bare domains", () => {
    expect(siteKey("www.Example.com.")).toBe("example.com");
    expect(siteKey("shop.example.com")).toBe("shop.example.com");
  });
});

describe("isPrivateAddress", () => {
  it.each([
    "10.1.2.3",
    "127.0.0.1",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1"
  ])("%s is private", (ip) => expect(isPrivateAddress(ip)).toBe(true));
  it.each(["1.1.1.1", "104.16.132.229", "172.32.0.1", "2606:4700::6810:84e5"])(
    "%s is public",
    (ip) => expect(isPrivateAddress(ip)).toBe(false)
  );
});
