# Technical decisions

Each decision lists what was chosen, why, and what was rejected. They are in the order they were made.

## 1. Start from `cloudflare/agents-starter`

**Chosen:** Cloudflare's official chat starter (commit `389de4b`). It is committed untouched as the first commit, so `git diff` against it shows exactly what this project added.

**Why:** it already wires React, the WebSocket chat client, the Durable Object and the Vite build together, with versions known to work as a set.

**Rejected:**

- The docs' new "Pi harness" quick start: its packages are marked experimental and it has no UI.
- Building from scratch: hours of build setup that adds nothing to the app.

## 2. Keep the starter's locked versions

**Chosen:** `agents` 0.17.4, `@cloudflare/ai-chat` 0.9.3, `ai` 6, `workers-ai-provider` 3.3.1, as the starter's lockfile pins them.

**Why:** the installed type definitions contain every API this project needs: `AgentWorkflow`, `runWorkflow`, the workflow callbacks and `persistMessages`.

**Rejected:** upgrading to the latest releases (`agents` 0.36, `ai` 7). That is 19 pre-1.0 minor versions of possible breaking changes, for no feature we need.

## 3. Llama 3.3 70B for chat and diagnosis

**Chosen:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, the model the assignment recommends.

**Why:** [`scripts/tool-choice-check`](scripts/tool-choice-check) sends six prompts through the real streaming path: three that should call `diagnoseSite`, one `getSiteHistory`, and two that should call no tool. Llama 3.3 passed 6/6 with clean arguments, in 1–4 s per turn, at about 45 Neurons per turn.

**Rejected:** `@cf/zai-org/glm-4.7-flash`, the planned fallback. Not needed once the check passed.

## 4. Fix duplicated stream tokens with a binding wrapper

**Problem:** with no fix the check scored 2/6. Text arrived doubled ("TheThe H HSTSSTS"), and tool arguments became invalid JSON. The raw stream showed why: Workers AI now sends every chunk in two formats, a native `response` field and an OpenAI-style `choices[0].delta.content`, and the provider reads both.

**Chosen:** [`src/lib/ai-stream-fix.ts`](src/lib/ai-stream-fix.ts) wraps the AI binding. It drops the native copy whenever a chunk also has the OpenAI-format delta. Chunks in only one format pass through unchanged. Add `?nofix` to the check URL to reproduce the bug.

**Rejected:**

- Upgrading to `workers-ai-provider` 4.0.1: same parsing code, same bug, and it requires AI SDK v7.
- `patch-package` on `node_modules`: hidden vendor edits that break on reinstall.
- Non-streaming responses: the chat would freeze for seconds per reply.
- Another model: the bug is in parsing, so it would affect every model.

## 5. One shared module for prompts, model IDs and tool schemas

**Chosen:** [`src/agent-config.ts`](src/agent-config.ts), imported by both the agent and the tool-choice check.

**Why:** the check then tests the exact prompt and schemas that ship. Copies would drift.

## 6. Show results in a live card in the chat, not as an injected message

**First plan:** post each finished report into the chat with `persistMessages` (not `saveMessages`, which would also start a model turn).

**Superseded by:** each `diagnoseSite` tool call renders a card that reads its run from synced agent state, showing live progress, then the report. Nothing is written into the message list from outside a chat turn.

**Why:** a report finishing while the model is still streaming its "check started" reply could race with that turn's own write of the message list, and one could overwrite the other. The card avoids that and shows the Workflow running in place. The model reads results through `getSiteHistory`.

## 7. One agent per browser, not one shared agent

**Problem:** the starter's `useAgent({ agent: "ChatAgent" })` passes no `name`, so every visitor shares one Durable Object, called "default", and sees everyone's chat.

**Chosen:** each browser generates a random ID, keeps it in `localStorage`, and uses it as the agent name.

**Rejected:** accounts and login. Too much for a one-day build. The README lists this as a limitation: clearing site data loses the history, and anyone who knows an ID can open that chat.

## 8. DNS over HTTPS to 1.1.1.1

**Chosen:** Cloudflare's JSON DNS-over-HTTPS API (`cloudflare-dns.com/dns-query`), querying A and AAAA in parallel.

**Why:** Workers cannot open UDP sockets for ordinary DNS. The API also reports whether DNSSEC validated the answer (the AD flag), which gives us a DNSSEC finding at no extra cost.

## 9. Follow redirects by hand

**Chosen:** `redirect: "manual"`, one hop at a time, at most 5 redirects, 10 s timeout per request. Response bodies are cancelled unread.

**Why:** we get the full chain with a status and time for every hop, we can detect loops, and every hop is re-checked against the URL safety rules. Automatic following would hide all of that, and could be bounced to an internal address.

## 10. URL safety rules

**Chosen:** only http and https; domain names only (no IP addresses); no `localhost`, `.local`, `.internal` or similar; standard ports only; no credentials in the URL. If DNS points only at private addresses, the site is not fetched at all.

**Why:** the app fetches URLs typed by strangers. Cloudflare's network cannot reach private networks anyway, but a public tool should not rely on a single layer. The rules also produce clearer error messages than a failed fetch.

**Known gap:** the Worker's `fetch` resolves DNS separately from our check, so a domain whose answer changes between the two lookups could slip past the private-address check. Cloudflare's network blocking private ranges covers this case.

## 11. Rules produce findings, with fix text written in code

**Chosen:** [`src/checks/rules.ts`](src/checks/rules.ts) turns raw results into findings. Each finding has a stable ID, a severity, evidence, and fix text written in code.

| Severity | Used for                                      | Score change |
| -------- | --------------------------------------------- | ------------ |
| critical | visitors cannot use the site, or it is unsafe | −35          |
| warning  | works, with a real problem                    | −8           |
| info     | worth knowing, no action needed               | 0            |
| pass     | confirmation                                  | 0            |

If visitors cannot reach the site at all (DNS failure, timeout, TLS or connection failure, redirect loop, 5xx), the score is 0. A first version subtracted 25 per critical, which gave a non-existent domain 75, "Needs attention": an end-to-end test caught it.

**Why:** the model cannot report a problem that was not measured, and the advice is the same on every run. The 0–100 score makes "has it improved?" a comparison of numbers, not the model's judgement.

**Rejected:** letting the LLM read raw headers and decide what is wrong. It is slower, uses more tokens, gives different answers on different runs, and can invent problems.

## 12. A 403 or 429 means the checker was blocked, not that the site is down

Many sites reject requests from data-centre networks. Reporting those as "site down" would be a false alarm, so these statuses produce a warning that says the checker was blocked.

## 13. Retry once on network errors

Testing showed `neverssl.com` intermittently not accepting connections, while the same request seconds later worked. The Workflow therefore repeats the HTTP check once after a timeout or connection error, so one dropped connection does not become a critical finding.

## 14. Unit tests with plain Vitest in Node

**Chosen:** Vitest 4 in Node with its own `vitest.config.ts`. Network code takes an injected `fetch`, so redirect, loop and timeout logic is tested without the network.

**Rejected:** `@cloudflare/vitest-pool-workers`. It adds nothing for pure logic, pins the Vitest version, and boots a Workers runtime for every test run.

The tests caught a real bug: `"wikipedia.org".` (quoted, then a full stop) was rejected because quotes were stripped before punctuation.

**Tooling note:** npm 10 crashes resolving `agents`' optional peer dependencies (`Cannot read properties of null (reading 'edgesOut')`). Vitest was added with npm 11 (`npx npm@11 i -D vitest`). The lockfile format is unchanged and `npm ci` with npm 10 still works.

## 15. Where each kind of data lives

| Data                                       | Storage                                        | Why                                                           |
| ------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------- |
| Chat messages                              | AIChatAgent's built-in SQLite table (last 100) | Built in; survives reloads and hibernation                    |
| Run status (stage, score, counts), last 20 | Agent state (`setState`)                       | Small; syncs live to every open tab                           |
| Full reports                               | Agent SQLite table `reports`, indexed by site  | Larger; queried by site for history; would bloat synced state |

The browser fetches a full report on demand through a `@callable` method, `getReport`.

## 16. Agent state is read-only for browsers

`useAgent` gives the browser a `setState`, so by default any visitor could overwrite runs and scores. `validateStateChange` rejects every change whose source is not the server. `startCheck` is deliberately not `@callable`: checks can only be started through the chat tool, which applies validation and the daily limit.

## 17. The Workflow calls Workers AI directly

The summary step uses `env.AI.run(...)` without streaming, not the AI SDK. A background step gains nothing from streaming, and this avoids the stream bug in decision 4. The step retries once. If it still fails (for example, the daily allowance is used up), the report is saved without a summary and the UI says so: the findings do not depend on the model.

## 18. Durable, idempotent steps

Steps: `resolve-dns` → `check-http` → `summarise` → `save-report`. Scoring runs between steps because it is pure and deterministic, so replaying it is harmless. `saveReport` uses the Workflow instance ID as the primary key with `INSERT OR IGNORE`, so a retried save cannot create a duplicate report.

## 19. Protecting the shared free allowance

- 20 checks per browser per day, counted from stored reports.
- One check at a time per browser.
- Only the last 16 chat messages are sent to the model.
- Answers are capped at 500 tokens, and summaries at 350.
- An exhausted allowance produces a plain message ("resets at 00:00 UTC"), not a stack trace.

A determined visitor can bypass the per-browser limit by clearing site data. The README lists this as a known limitation.

## 20. End-to-end smoke test over the agent's WebSocket protocol

**Chosen:** [`scripts/smoke-test.mjs`](scripts/smoke-test.mjs) speaks the same WebSocket messages as the React hooks. It checks the LLM tool call, the Workflow, stored reports, history-based answers, read-only state, and that memory survives reconnecting. It runs against local development or the deployed URL.

**Why:** browser automation was not available, and a script is repeatable anyway. It found three real bugs:

- a non-existent domain scored 75;
- Llama wrote a tool call as JSON text instead of making it (now covered by a prompt rule and a case in the tool-choice check, which passed 21/21 afterwards);
- comparison wording was misleading.

**Local-only quirk:** inside local `workerd`, outbound requests to example.com and example.org fail with "internal error", even with a plain `fetch`. GitHub and Cloudflare work, and Node reaches all four. The smoke test therefore defaults to `cloudflare.com`.
