# Plan: site diagnostics agent on Cloudflare

Decisions made: site diagnostics app, Workers Free account, chat only, about one day.

## What we are building

A user types "check example.com" in a chat. The agent starts a Workflow that runs real checks, shows live progress, then posts a plain-language diagnosis. The user can ask follow-ups, or come back later and ask "has example.com improved since last time?"

| Assignment requirement  | How we meet it                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| LLM                     | Llama 3.3 on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) for chat, tool choice and the written diagnosis |
| Workflow / coordination | `DiagnosisWorkflow`, a Cloudflare Workflow with retryable steps, started by the agent                                |
| User input              | React chat UI served as Worker static assets, connected over WebSocket                                               |
| Memory / state          | One Durable Object per browser: chat history, live run state and past reports in SQLite                              |

### Design rules

- **Code finds the problems, the LLM explains them.** Findings come from deterministic rules. The model only prioritises and explains them, so it cannot invent a failing check. If the AI call fails or the daily allowance runs out, the user still gets the findings.
- **Two chat tools only:** `diagnoseSite(url)` and `getSiteHistory(host)`. Fewer tools make Llama's tool choice more reliable.
- **No login.** The browser keeps a random ID in localStorage, which names its Durable Object. The README states this limitation.

### Flow

1. Browser sends a message to `SiteAgent` (extends `AIChatAgent`).
2. Llama calls `diagnoseSite`. The agent validates the URL, calls `runWorkflow(...)` and replies that the check has started.
3. `DiagnosisWorkflow` runs: DNS → HTTP and redirects → rules → LLM diagnosis → save report.
4. Progress reaches the agent through `onWorkflowProgress`, which updates agent state; the UI shows it live.
5. On completion the report is stored and posted into the chat.

### Files

```
src/server.ts            SiteAgent: chat, tools, workflow callbacks, SQL
src/workflow.ts          DiagnosisWorkflow
src/checks/url.ts        parse and validate user URLs
src/checks/dns.ts        A, AAAA and NS lookups through 1.1.1.1 DNS over HTTPS
src/checks/http.ts       status, timing, redirect chain, headers
src/checks/rules.ts      raw results -> findings {id, severity, title, evidence}
src/app.tsx              chat plus a report/progress panel
test/                    unit tests for src/checks
README.md  PROMPTS.md
```

## Your manual steps

| When           | Step                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Before phase 1 | Log in at dash.cloudflare.com and confirm your email is verified                                                       |
| Before phase 1 | Open Workers & Pages once. If asked, choose your `workers.dev` subdomain; it appears in the demo URL                   |
| Phase 1        | Run `npx wrangler login` in the project, click Allow in the browser, then check the account with `npx wrangler whoami` |
| Phase 1        | Run `gh auth status`; if not logged in, run `gh auth login`                                                            |
| Phases 1-5     | Keep an eye on Neurons used today on the Workers AI page of the dashboard                                              |
| Phase 5        | Approve the first public deploy and the creation of the public GitHub repo                                             |
| Phase 6        | Try the live URL yourself, read PROMPTS.md for anything private, submit the links                                      |

Nothing else needs creating in the dashboard. The Durable Object, Workflow and AI binding come from `wrangler.jsonc` on deploy, and no API keys are needed.

## Steps for Claude

Complete each phase's check before starting the next. Append every user prompt to PROMPTS.md verbatim as work proceeds, leaving out personal details.

### Phase 1: scaffold and prove the risky part (1.5 h)

1. Scaffold `cloudflare/agents-starter` in a temporary folder, then copy it here. Keep PLAN.md. The existing Readme.md is empty and can be replaced by README.md.
2. Run `git init`, commit the untouched starter, and create PROMPTS.md starting with the original request.
3. Keep the starter's own package versions. It pins `agents` 0.17.x while npm has 0.36.0, so check the installed types, not just the docs, for `agents/workflows`, `runWorkflow` and the workflow callbacks. Upgrade only if one is missing.
4. Rename the Worker `cf-ai-site-diagnostics` (Worker names cannot contain underscores). Remove the starter's demo tools, MCP code and image support.
5. Switch the chat model to Llama 3.3 and add a stub `diagnoseSite` tool.

**Check:** across 5 varied prompts, Llama streams text and calls the tool correctly at least 4 times, including one prompt where it should not call it. If it fails, use `@cf/zai-org/glm-4.7-flash` for chat and keep Llama 3.3 for the diagnosis step.

### Phase 2: checks (1.5 h)

1. `url.ts`: accept http and https only. Reject IP addresses, localhost, credentials and custom ports. Apply the same validation to every redirect hop.
2. `dns.ts` and `http.ts`: 10-second timeout, at most 5 redirects followed manually, no caching, response body discarded.
3. `rules.ts`: DNS failure, no IPv6, unreachable, 4xx/5xx, slow response, long or looping redirects, HTTP not upgraded to HTTPS, missing HSTS / CSP / `X-Content-Type-Options`, missing or weak `Cache-Control`.
4. A 403 or 429 is reported as "blocked our checker", not "site is down", because sites may reject requests from Workers.
5. Unit test `url.ts` and `rules.ts` with Vitest and fixed inputs, no network.

**Check:** tests pass, and results for 3 real sites match `dig` and `curl -I`.

### Phase 3: Workflow and memory (2 h)

1. Add `DiagnosisWorkflow` and its `workflows` entry in `wrangler.jsonc`. Each stage is its own `step.do` with a retry limit.
2. LLM step: pass only the findings, ask for a short summary and ordered fixes, cap output at about 400 tokens. On failure, save the report without a summary.
3. Create a `reports` table (run ID, host, time, findings JSON, summary). Use the run ID as primary key so a retried save cannot duplicate a report.
4. Connect progress, completion and error callbacks to agent state and chat.
5. Implement `getSiteHistory` to return the last two reports for a host, so the model can compare them.

**Check:** a run completes locally; reloading the page keeps the chat and reports; a second run of the same site produces a correct comparison; a non-existent domain gives a useful report instead of an error.

### Phase 4: UI (1 h)

1. Add a panel with stage progress, findings by severity with evidence, and recent sites.
2. Add three example prompts to the empty state.
3. Show a clear message when the daily AI allowance is used up.

**Check:** walk through the full flow in the browser at desktop and phone width with no console errors.

### Phase 5: deploy (45 min)

1. Run type check, lint and tests, then ask the user before running `npm run deploy`.
2. Repeat the phase 3 checks on the live URL. Use `npx wrangler tail` if anything differs from local.
3. Ask the user before creating the public repo `cf_ai_site_diagnostics` and pushing.

**Check:** the live URL works in a private browser window, and no secrets or personal details are in the repo.

### Phase 6: write-up (45 min)

1. README: what it does, live link, requirement table, flow diagram, local setup, tests, design choices, known limitations.
2. Finish PROMPTS.md.
3. Clone the repo into a clean folder and follow the README exactly.

**Check:** the clean clone runs using only the README.

### If time is short or left over

- **Cut first:** recent-sites list, then the phone layout.
- **Add only if phases 1-6 are done:** daily re-check of a site using `this.schedule` with a cron string.

## Free plan limits that matter

- **Workers AI:** 10,000 Neurons a day across the account, reset at 00:00 UTC. Llama 3.3 costs 26,668 per million input tokens and 204,805 per million output tokens. A session of one diagnosis and a few follow-ups should use roughly 600, so about 15 sessions a day. This is an estimate; measure it in phase 3.
- **Shared allowance:** visitors to the live demo use the same 10,000. Avoid heavy testing on the day you submit.
- **Workflows:** 10 ms of compute per step. Waiting on the network or the model does not count, so the planned steps should fit.
- **Local development:** AI calls always run on Cloudflare, so assume local testing uses the allowance too. Work on the UI with saved reports.
