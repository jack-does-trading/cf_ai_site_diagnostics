# cf_ai_site_diagnostics

An AI agent on Cloudflare that checks a website's health. Tell it a site in chat, and it runs real checks (DNS, HTTPS, redirects, response time, security and caching headers) as a durable Workflow, shows progress live, explains what to fix in plain language, and remembers every report so you can ask later whether the site has improved.

**Live demo:** https://cf-ai-site-diagnostics.hadabhavyadeep04.workers.dev

Try:

- `Check cloudflare.com`
- `Is example.org set up securely?`
- `What should I fix first on example.org?` (after checking it)
- Check the same site twice, then `Has it improved since last time?`

## How it meets the assignment

| Requirement                 | Implementation                                                                                                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LLM**                     | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`). It chats, decides when to call the two tools, and writes each report's summary.                                                                               |
| **Workflow / coordination** | `DiagnosisWorkflow` ([`src/workflow.ts`](src/workflow.ts)), a Cloudflare Workflow with durable, retried steps, started by the agent and reporting progress back to it. A Durable Object per visitor coordinates chat, runs and storage. |
| **User input**              | Chat UI (React) served as Worker static assets, connected to the agent over WebSocket.                                                                                                                                                  |
| **Memory / state**          | Each visitor's `SiteAgent` Durable Object keeps the chat history, live run state synced to the browser, and every report in its own SQLite database.                                                                                    |

## How it works

```mermaid
flowchart LR
  B[Browser chat] <-->|WebSocket| A[SiteAgent<br/>Durable Object]
  A -->|streamText + tools| L[Llama 3.3<br/>Workers AI]
  A -->|runWorkflow| W[DiagnosisWorkflow]
  W -->|DNS over HTTPS| D[1.1.1.1]
  W -->|HTTP, redirects, headers| S[Target site]
  W -->|summary| L
  W -->|progress, saveReport| A
  A --- DB[(SQLite:<br/>messages, reports)]
```

1. The user writes "check example.com". Llama calls the `diagnoseSite` tool. The agent validates the address, starts a Workflow and replies right away.
2. The Workflow runs these steps, each saved by Workflows so a failure resumes from the last finished step:
   - `resolve-dns`: A and AAAA records and DNSSEC, through Cloudflare's 1.1.1.1 DNS-over-HTTPS API.
   - `check-http`: follows redirects one hop at a time, times each one, and checks whether plain HTTP upgrades to HTTPS. A dropped connection is retried once.
   - Scoring: rules in code turn the raw results into findings, each with evidence and a fix.
   - `summarise`: Llama explains the findings and orders the top fixes.
   - `save-report`: stores the report in the agent's SQLite database.
3. Progress goes to the agent, which updates its synced state, so the chat shows a live card that becomes the full report.
4. Follow-up questions call `getSiteHistory`, which returns the saved reports with the differences between runs already worked out (fixed problems, new problems, score change).

**The model never decides what is wrong.** Findings come from deterministic rules in [`src/checks/rules.ts`](src/checks/rules.ts), and the model only explains and prioritises them. A report is still complete if the model call fails.

**Score:** 0 if the site cannot be reached at all. Otherwise it is 100, minus 35 for each critical finding and 8 for each warning.

## Run it locally

You need Node.js 22 or later and a Cloudflare account (free is fine). Workers AI always runs on Cloudflare, even in local development, so you must log in once.

```sh
git clone https://github.com/jack-does-trading/cf_ai_site_diagnostics
cd cf_ai_site_diagnostics
npm ci
npx wrangler login
npm run dev          # http://localhost:5173
```

**Deploy your own:** run `npm run deploy`. Wrangler creates the Durable Object, the Workflow and the AI binding from [`wrangler.jsonc`](wrangler.jsonc). Nothing needs setting up in the dashboard, and no API keys are needed.

## Tests

```sh
npm test                                   # 60 unit tests: URL safety, DNS and HTTP logic, rules, history, stream fix
npm run check                              # format, lint, types
npm run smoke                              # end-to-end against http://localhost:5173
npm run smoke -- https://<your-app>.workers.dev
```

The smoke test ([`scripts/smoke-test.mjs`](scripts/smoke-test.mjs)) uses the same WebSocket protocol as the UI. It checks the chat and tool call, the Workflow stages, the stored report and summary, a follow-up answered from history, that browsers cannot write agent state, and that memory survives reconnecting.

[`scripts/tool-choice-check`](scripts/tool-choice-check) measures how reliably a model picks the right tool. Llama 3.3 scores 7/7.

## Project layout

```
src/server.ts           SiteAgent: chat, tools, workflow callbacks, SQLite, read-only state
src/workflow.ts         DiagnosisWorkflow: durable check steps and LLM summary
src/checks/             url (safety), dns, http, rules (findings and score), types
src/history.ts          report comparison for the model
src/agent-config.ts     model ID, system prompt, tool schemas (shared with the tool-choice check)
src/lib/ai-stream-fix.ts  workaround for duplicated Workers AI stream tokens
src/app.tsx             chat UI, live run cards, recent checks sidebar
test/                   unit tests
scripts/                smoke test, tool-choice check
```

## Design decisions

[`DECISIONS.md`](DECISIONS.md) records each technical choice with the alternatives considered. The main ones:

- **A real upstream bug, worked around:** Workers AI now streams each chunk in two formats, and `workers-ai-provider` (up to 4.0.1) reads both. Every token arrived twice and tool arguments became invalid JSON. Tool choice scored 2/6 without a fix and 6/6 with a small wrapper on the AI binding ([`src/lib/ai-stream-fix.ts`](src/lib/ai-stream-fix.ts)).
- **One Durable Object per browser,** named by a random ID in `localStorage`. The starter shared a single agent between all visitors.
- **Safety for user-supplied URLs:** only http and https, domain names only, standard ports, no private or internal addresses, each redirect re-checked, response bodies never read.
- **Within the free plan:** 20 checks per visitor per day, one at a time, the last 16 messages sent to the model, capped output, and a plain message when the daily AI allowance runs out.

## Known limitations

- **No accounts.** History belongs to the browser. Clearing site data starts afresh, and anyone who knows a browser's ID could open its chat. The daily limit can be bypassed the same way.
- **Checks run from Cloudflare's network,** not from the visitor's location. Response times reflect that, and some sites block data-centre traffic; these are reported as "blocked our checker", not as down.
- **No TLS certificate details** (issuer, expiry date): Workers' `fetch` does not expose them, so only a failed secure connection is detected.
- **Shared free allowance:** on the free plan, all visitors share 10,000 Workers AI Neurons a day, which is roughly 30 conversations.
- **Local development quirk:** inside local `workerd`, requests to example.com and example.org fail, while they work when deployed. Use another site for local testing.

## Built with AI assistance

Built with Claude Code. Every prompt I gave is in [`PROMPTS.md`](PROMPTS.md), and the plan it followed is in [`PLAN.md`](PLAN.md). The project started from Cloudflare's [`agents-starter`](https://github.com/cloudflare/agents-starter) (first commit, unchanged), so `git diff 8eedbc6` shows everything added since.
