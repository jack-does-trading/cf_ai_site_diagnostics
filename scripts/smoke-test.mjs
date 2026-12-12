#!/usr/bin/env node
/**
 * End-to-end smoke test. Talks to a running deployment over the same
 * WebSocket protocol the React hooks use, and checks every part of the app:
 * chat + tool call (LLM), workflow progress (coordination), stored reports
 * and history (memory), and that clients cannot write agent state.
 *
 *   node scripts/smoke-test.mjs                       # local: http://localhost:5173
 *   node scripts/smoke-test.mjs https://your-app.workers.dev
 *
 * Uses a fresh random agent each run, and roughly 300 Workers AI Neurons.
 */
const base = new URL(process.argv[2] ?? "http://localhost:5173");
const site = process.argv[3] ?? "cloudflare.com";
const name = `smoke-${crypto.randomUUID()}`;
const wsUrl = `${base.protocol === "https:" ? "wss" : "ws"}://${base.host}/agents/site-agent/${name}`;

let failures = 0;
const pass = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};
const check = (ok, msg, detail = "") =>
  ok ? pass(msg) : fail(`${msg}${detail ? ` — ${detail}` : ""}`);

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const listeners = new Set();
    const client = {
      ws,
      state: undefined,
      messages: [],
      on(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      send: (obj) => ws.send(JSON.stringify(obj))
    };
    ws.addEventListener("message", (event) => {
      let data;
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (data.type === "cf_agent_state") client.state = data.state;
      if (data.type === "cf_agent_chat_messages")
        client.messages = data.messages;
      for (const fn of listeners) fn(data);
    });
    ws.addEventListener("open", () => resolve(client));
    ws.addEventListener("error", () =>
      reject(new Error(`could not connect to ${wsUrl}`))
    );
  });
}

function waitFor(client, predicate, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(
        new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`)
      );
    }, timeoutMs);
    const test = (data) => {
      const result = predicate(data);
      if (result) {
        clearTimeout(timer);
        off();
        resolve(result);
      }
    };
    const off = client.on(test);
    test(undefined);
  });
}

/** Sends one user message and collects the streamed reply. */
async function chat(client, text) {
  const id = crypto.randomUUID();
  const userMessage = {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text }]
  };
  const messages = [...client.messages, userMessage];
  const reply = { text: "", toolCalls: [], toolOutputs: [], error: null };
  const done = waitFor(
    client,
    (data) => {
      if (data?.type !== "cf_agent_use_chat_response" || data.id !== id)
        return false;
      if (data.error) reply.error = data.body;
      if (data.body) {
        try {
          const chunk = JSON.parse(data.body);
          if (chunk.type === "text-delta") reply.text += chunk.delta;
          if (chunk.type === "tool-input-available")
            reply.toolCalls.push({ name: chunk.toolName, input: chunk.input });
          if (chunk.type === "tool-output-available")
            reply.toolOutputs.push(chunk.output);
          if (chunk.type === "error") reply.error = chunk.errorText;
        } catch {
          // non-JSON bodies are ignored
        }
      }
      return data.done ? reply : false;
    },
    90_000,
    `a reply to "${text}"`
  );
  client.send({
    type: "cf_agent_use_chat_request",
    id,
    init: {
      method: "POST",
      body: JSON.stringify({ messages, trigger: "submit-message" })
    }
  });
  const result = await done;
  // Let the server persist and broadcast the updated message list.
  await new Promise((r) => setTimeout(r, 500));
  return result;
}

function rpc(client, method, args) {
  const id = crypto.randomUUID();
  const reply = waitFor(
    client,
    (d) => d?.type === "rpc" && d.id === id && d.done !== false && d,
    15_000,
    `RPC ${method}`
  );
  client.send({ type: "rpc", id, method, args });
  return reply;
}

async function main() {
  console.log(`Smoke test against ${base.origin} (agent ${name})\n`);
  const started = Date.now();
  const client = await connect();
  await waitFor(client, () => client.state, 10_000, "initial state");
  pass("connected and received initial state");

  console.log("\n1. Chat + LLM tool call");
  const first = await chat(client, `Please check ${site}`);
  check(!first.error, "reply streamed without error", first.error);
  const call = first.toolCalls.find((c) => c.name === "diagnoseSite");
  check(!!call, "model called diagnoseSite", JSON.stringify(first.toolCalls));
  const runId = first.toolOutputs.find((o) => o?.runId)?.runId;
  check(
    !!runId,
    "workflow started with a run ID",
    JSON.stringify(first.toolOutputs)
  );
  check(
    /\S/.test(first.text) && !/(\b\w+\b)\1/.test(first.text.replace(/\s/g, "")),
    "model replied once, without duplicated tokens",
    first.text
  );
  console.log(`    reply: ${first.text.trim()}`);
  if (!runId) throw new Error("cannot continue without a run");

  console.log("\n2. Workflow progress through agent state");
  const stagesSeen = new Set();
  const run = await waitFor(
    client,
    () => {
      const r = client.state?.runs?.find((x) => x.runId === runId);
      if (r) stagesSeen.add(r.stage);
      return r && (r.stage === "done" || r.stage === "error") ? r : false;
    },
    120_000,
    "the workflow to finish"
  );
  check(
    run.stage === "done",
    `run finished (stages seen: ${[...stagesSeen].join(" → ")})`,
    run.error
  );
  check(typeof run.score === "number", `score recorded in state: ${run.score}`);

  console.log("\n3. Memory: stored report");
  const reportReply = await rpc(client, "getReport", [runId]);
  const report = reportReply.result;
  check(
    reportReply.success && report?.runId === runId,
    "getReport returned the stored report",
    reportReply.error
  );
  if (report) {
    const counts = {};
    for (const f of report.findings)
      counts[f.severity] = (counts[f.severity] ?? 0) + 1;
    console.log(
      `    ${report.host}: score ${report.score}, findings ${JSON.stringify(counts)}`
    );
    for (const f of report.findings.filter(
      (f) => f.severity === "critical" || f.severity === "warning"
    )) {
      console.log(
        `    ${f.severity}: ${f.title}${f.evidence ? ` (${f.evidence})` : ""}`
      );
    }
    check(report.findings.length > 0, "report has findings");
    check(!!report.summary, "report has an LLM summary");
    if (report.summary)
      console.log(
        `    summary: ${report.summary.replace(/\n+/g, " ").slice(0, 240)}`
      );
  }

  console.log("\n4. Follow-up uses saved history");
  const followUp = await chat(
    client,
    `How did ${site} do in my last check, and what should I fix first?`
  );
  check(!followUp.error, "reply streamed without error", followUp.error);
  check(
    followUp.toolCalls.some((c) => c.name === "getSiteHistory"),
    "model called getSiteHistory",
    JSON.stringify(followUp.toolCalls)
  );
  check(
    !followUp.toolCalls.some((c) => c.name === "diagnoseSite"),
    "model did not start a new check"
  );
  console.log(
    `    reply: ${followUp.text.trim().replace(/\n+/g, " ").slice(0, 400)}`
  );

  console.log("\n5. Clients cannot write state");
  const rejected = waitFor(
    client,
    (d) => d?.type === "cf_agent_state_error" && d,
    5_000,
    "a state error"
  ).then(
    () => true,
    () => false
  );
  client.send({ type: "cf_agent_state", state: { runs: [] } });
  check(await rejected, "client setState was rejected");

  console.log("\n6. Memory survives a new connection");
  client.ws.close();
  const again = await connect();
  await waitFor(again, () => again.state, 10_000, "state after reconnect");
  check(
    again.state.runs.some((r) => r.runId === runId && r.stage === "done"),
    "run is still in state after reconnecting"
  );
  // The React hook loads stored chat history over HTTP, not the WebSocket.
  const history = await fetch(
    `${base.origin}/agents/site-agent/${name}/get-messages`
  ).then((r) => r.json());
  check(
    Array.isArray(history) && history.length >= 4,
    `chat history restored (${history.length} messages)`
  );
  again.ws.close();

  console.log(
    `\n${failures === 0 ? "All checks passed" : `${failures} check(s) failed`} in ${Math.round((Date.now() - started) / 1000)}s.`
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n✗ ${err.message}`);
  process.exit(1);
});
