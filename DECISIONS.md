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

## 6. Post finished reports with `persistMessages`, not `saveMessages`

**Why:** `saveMessages()` also triggers `onChatMessage()`, so each finished report would start a model turn. That costs Neurons and lets the model reply to its own report. `persistMessages()` only stores and broadcasts.

## 7. One agent per browser, not one shared agent

**Problem:** the starter's `useAgent({ agent: "ChatAgent" })` passes no `name`, so every visitor shares one Durable Object, called "default", and sees everyone's chat.

**Chosen:** each browser generates a random ID, keeps it in `localStorage`, and uses it as the agent name.

**Rejected:** accounts and login. Too much for a one-day build. The README lists this as a limitation: clearing site data loses the history, and anyone who knows an ID can open that chat.
