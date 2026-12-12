import { describe, expect, it } from "vitest";
import { dedupeChunk, dedupeSseLine } from "../src/lib/ai-stream-fix";

describe("dedupeChunk", () => {
  it("drops the native copy when an OpenAI-format delta is present", () => {
    const chunk = {
      response: "Hello",
      tool_calls: [],
      usage: { neurons: 0.2 },
      choices: [{ delta: { content: "Hello" } }]
    };
    expect(dedupeChunk(chunk)).toEqual({
      usage: { neurons: 0.2 },
      choices: [{ delta: { content: "Hello" } }]
    });
  });

  it("leaves native-only chunks alone", () => {
    const chunk = { response: "Hello", tool_calls: [] };
    expect(dedupeChunk(chunk)).toBe(chunk);
  });
});

describe("dedupeSseLine", () => {
  it("rewrites data lines and passes everything else through", () => {
    expect(
      dedupeSseLine(
        'data: {"response":"a","choices":[{"delta":{"content":"a"}}]}'
      )
    ).toBe('data: {"choices":[{"delta":{"content":"a"}}]}');
    expect(dedupeSseLine("data: [DONE]")).toBe("data: [DONE]");
    expect(dedupeSseLine("")).toBe("");
    expect(dedupeSseLine("data: not json")).toBe("data: not json");
  });
});
