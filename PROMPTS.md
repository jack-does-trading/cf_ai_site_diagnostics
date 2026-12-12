# Prompt history

This project was built with Claude Code (model: Claude Opus 5.5) as the coding assistant. Below are the prompts I gave, verbatim and in order, plus the choices I made when the assistant asked me questions. The assistant's replies are summarised in italics so the history can be followed.

---

## 1. Planning

> This is the task
>
> We plan to fast track candidates who complete an assignment to build a type of AI-powered application on Cloudflare. An AI-powered application should include the following components:
> LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> User input via chat or voice (recommend using Pages or Realtime)
> Memory or state
> Find additional documentation here.
> Note: AI-assisted coding is encouraged, but you have to submit prompt history.
>
> ref:https://agents.cloudflare.com/
> https://developers.cloudflare.com/agents/
>
> make a plan for completing this task , ask me clarifying questions if necessary , make me a concrete follow plan for claude and any manual steps that might be necessary over the cloudfare software

_The assistant read the Cloudflare Agents, Workers AI, Workflows and Durable Objects docs, then asked four questions._

My answers:

- App idea: **Site diagnostics agent** (over a research brief agent and an interview coach)
- Cloudflare account: **Free account**
- Input: **Chat only**
- Time available: **About 1 day**

_The assistant wrote [PLAN.md](PLAN.md): six phases with a check at the end of each, plus my manual steps._

## 2. Build

> yes, follow the plan throughly , explain all the developmental steps and technical details as you go , what are you doing , why did you choose this path and why didn't you go with the other alternative , i want every technical decision acknoledged, prompt me if you require my input or any humal approval step , else complete this assignment as fully functioning github repo

_The assistant scaffolded the Cloudflare agents-starter and asked three questions._

My answers:

- Cloudflare login: **I ran `npx wrangler login` myself**
- GitHub account for the public repo: **my logged-in account**
- Commit author email: **keep my existing git settings**

_The assistant built phases 1–4: a tool-choice check for Llama 3.3, which found and worked around a duplicated-token bug in Workers AI streaming; the DNS, HTTP and header checks with unit tests; the diagnosis Workflow, the agent's memory and the chat UI; and an end-to-end smoke test, which found three bugs that were then fixed. It then asked for approval to deploy and to create the public repo._

My answers:

- Deploy to Cloudflare: I asked **"any costs involved in this?"**

_The assistant explained that the Workers Free plan never bills: requests fail at the daily limits instead. It asked again._

- Deploy: **Yes, deploy**
- GitHub repo: **Yes, create and push** (public)
