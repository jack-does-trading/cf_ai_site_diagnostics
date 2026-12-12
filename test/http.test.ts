import { describe, expect, it } from "vitest";
import { checkHttp, checkHttpUpgrade } from "../src/checks/http";

/** A fake fetch answering from a table of URL -> [status, headers]. */
function fakeFetch(
  routes: Record<string, [number, Record<string, string>?]>
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = routes[url];
    if (!route) throw new TypeError(`connection refused: ${url}`);
    return new Response(null, { status: route[0], headers: route[1] });
  }) as typeof fetch;
}

describe("checkHttp", () => {
  it("follows redirects and records each hop", async () => {
    const r = await checkHttp(
      "https://example.com/",
      fakeFetch({
        "https://example.com/": [301, { location: "https://www.example.com/" }],
        "https://www.example.com/": [
          200,
          { "Strict-Transport-Security": "max-age=31536000" }
        ]
      })
    );
    expect(r.error).toBeUndefined();
    expect(r.hops.map((h) => h.status)).toEqual([301, 200]);
    expect(r.final?.url).toBe("https://www.example.com/");
    expect(r.final?.headers["strict-transport-security"]).toBe(
      "max-age=31536000"
    );
  });

  it("resolves relative Location headers", async () => {
    const r = await checkHttp(
      "https://example.com/",
      fakeFetch({
        "https://example.com/": [302, { location: "/en/" }],
        "https://example.com/en/": [200]
      })
    );
    expect(r.final?.url).toBe("https://example.com/en/");
  });

  it("detects redirect loops", async () => {
    const r = await checkHttp(
      "https://a.com/",
      fakeFetch({
        "https://a.com/": [301, { location: "https://b.com/" }],
        "https://b.com/": [301, { location: "https://a.com/" }]
      })
    );
    expect(r.error?.kind).toBe("redirect-loop");
  });

  it("stops after too many redirects", async () => {
    const routes: Record<string, [number, Record<string, string>]> = {};
    for (let i = 0; i < 10; i++) {
      routes[`https://a.com/${i}`] = [
        302,
        { location: `https://a.com/${i + 1}` }
      ];
    }
    const r = await checkHttp("https://a.com/0", fakeFetch(routes));
    expect(r.error?.kind).toBe("too-many-redirects");
    expect(r.hops).toHaveLength(6);
  });

  it("refuses to follow redirects to private addresses", async () => {
    const r = await checkHttp(
      "https://a.com/",
      fakeFetch({
        "https://a.com/": [302, { location: "http://169.254.169.254/latest/" }]
      })
    );
    expect(r.error?.kind).toBe("unsafe-redirect");
  });

  it("classifies connection failures", async () => {
    const r = await checkHttp("https://down.com/", fakeFetch({}));
    expect(r.error?.kind).toBe("connection");
    expect(r.final).toBeNull();
  });
});

describe("checkHttpUpgrade", () => {
  it("sees a two-step upgrade through www", async () => {
    const r = await checkHttpUpgrade(
      "example.com",
      fakeFetch({
        "http://example.com/": [301, { location: "http://www.example.com/" }],
        "http://www.example.com/": [
          301,
          { location: "https://www.example.com/" }
        ]
      })
    );
    expect(r).toEqual({
      outcome: "redirects",
      status: 301,
      location: "https://www.example.com/"
    });
  });

  it("reports plain HTTP being served", async () => {
    const r = await checkHttpUpgrade(
      "example.com",
      fakeFetch({ "http://example.com/": [200] })
    );
    expect(r.outcome).toBe("serves");
  });

  it("reports port 80 being closed", async () => {
    expect((await checkHttpUpgrade("example.com", fakeFetch({}))).outcome).toBe(
      "refused"
    );
  });
});
