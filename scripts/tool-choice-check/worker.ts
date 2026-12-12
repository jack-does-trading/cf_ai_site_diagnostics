/**
 * Sends fixed prompts through the same streaming tool-calling path the chat
 * agent uses and reports which tool the model called for each. Tools are
 * stubs: this measures tool choice, not the checks themselves.
 */
import { createWorkersAI } from "workers-ai-provider";
import { stepCountIs, streamText, tool } from "ai";
import {
  CHAT_MODEL,
  MAX_CHAT_OUTPUT_TOKENS,
  MAX_CHAT_STEPS,
  SYSTEM_PROMPT,
  diagnoseSiteDescription,
  diagnoseSiteInput,
  getSiteHistoryDescription,
  getSiteHistoryInput
} from "../../src/agent-config";
import { withDedupedStreams } from "../../src/lib/ai-stream-fix";

const CASES: {
  prompt: string;
  expect: "diagnoseSite" | "getSiteHistory" | null;
}[] = [
  { prompt: "check example.com", expect: "diagnoseSite" },
  {
    prompt: "Why is https://github.com/login so slow for me?",
    expect: "diagnoseSite"
  },
  { prompt: "is wikipedia.org set up properly?", expect: "diagnoseSite" },
  {
    prompt: "How did cloudflare.com do last time I checked it?",
    expect: "getSiteHistory"
  },
  { prompt: "What does the HSTS header actually do?", expect: null },
  { prompt: "hi! what can you do?", expect: null },
  // Llama once answered this, then wrote a diagnoseSite call out as JSON text.
  {
    prompt: "what's the difference between a 301 and a 302 redirect?",
    expect: null
  }
];

interface Env {
  AI: Ai;
}

export default {
  async fetch(request: Request, env: Env) {
    const model = new URL(request.url).searchParams.get("model") ?? CHAT_MODEL;
    if (new URL(request.url).pathname === "/raw") {
      // Raw Workers AI stream, to see the chunk format the provider must parse.
      const stream = (await env.AI.run(model as typeof CHAT_MODEL, {
        messages: [{ role: "user", content: "Say hi in three words." }],
        stream: true,
        max_tokens: 20
      })) as ReadableStream;
      return new Response(stream, {
        headers: { "content-type": "text/plain" }
      });
    }
    const workersai = createWorkersAI({
      binding: new URL(request.url).searchParams.has("nofix")
        ? env.AI
        : withDedupedStreams(env.AI)
    });
    const results = [];
    for (const c of CASES) {
      const calls: string[] = [];
      let text = "";
      const errors: string[] = [];
      const started = Date.now();
      const result = streamText({
        model: workersai(model as typeof CHAT_MODEL),
        system: SYSTEM_PROMPT,
        prompt: c.prompt,
        maxOutputTokens: MAX_CHAT_OUTPUT_TOKENS,
        stopWhen: stepCountIs(MAX_CHAT_STEPS),
        tools: {
          diagnoseSite: tool({
            description: diagnoseSiteDescription,
            inputSchema: diagnoseSiteInput,
            execute: async ({ url }) => ({
              status: "started",
              runId: "run-123",
              url
            })
          }),
          getSiteHistory: tool({
            description: getSiteHistoryDescription,
            inputSchema: getSiteHistoryInput,
            execute: async ({ host }) => ({
              host,
              reports: [
                {
                  checkedAt: "2026-12-10T09:00:00Z",
                  findings: [
                    {
                      severity: "warning",
                      title: "No Content-Security-Policy header"
                    },
                    { severity: "pass", title: "HTTPS enforced" }
                  ]
                }
              ]
            })
          })
        }
      });
      for await (const part of result.fullStream) {
        if (part.type === "tool-call")
          calls.push(`${part.toolName}(${JSON.stringify(part.input)})`);
        else if (part.type === "text-delta") text += part.text;
        else if (part.type === "error") errors.push(String(part.error));
      }
      const usage = await result.totalUsage;
      const firstTool = calls[0]?.split("(")[0] ?? null;
      results.push({
        prompt: c.prompt,
        expect: c.expect,
        // Tool-call JSON written out as text means the model did not really call the tool.
        leakedToolCall: /"(name|parameters|arguments)"\s*:/.test(text),
        pass:
          firstTool === c.expect &&
          errors.length === 0 &&
          text.trim().length > 0 &&
          !/"(name|parameters|arguments)"\s*:/.test(text),
        calls,
        text: text.trim().slice(0, 300),
        errors,
        ms: Date.now() - started,
        tokens: { in: usage.inputTokens, out: usage.outputTokens }
      });
    }
    const passed = results.filter((r) => r.pass).length;
    return Response.json(
      { model, passed: `${passed}/${CASES.length}`, results },
      { headers: { "cache-control": "no-store" } }
    );
  }
};
