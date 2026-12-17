# Benchmarks

How HitchQuill compares with other coding agents when they all use the same
model on the same tasks. Every number here comes from the data in
[`benchmarks/`](benchmarks/), and the charts are drawn from it by
`scripts/generate-benchmark-chart.mjs`.

## December 2026: against Claude Code and Pi on 20 models

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="benchmarks/overview-dark.svg">
    <img src="benchmarks/overview-light.svg" alt="On 8 Claude models HitchQuill solved 94% of runs at $0.14 per run, Claude Code 94% at $0.23 and Pi 85% at $0.12. On all 20 models HitchQuill solved 92% at $0.094 and Pi 90% at $0.10." width="880">
  </picture>
</p>

858 runs: six coding tasks, three runs of every agent on every model it can
reach. HitchQuill and [Pi](https://github.com/badlogic/pi-mono) ran on 20
models from ten families; Claude Code ran on the eight Claude models.

| | 8 Claude models | All 20 models |
|---|---|---|
| Solved | HitchQuill **135/144**, Claude Code 136/144, Pi 122/144 | HitchQuill **321/348**, Pi 313/348 |
| Cost per run | **$0.14**, against $0.23 for Claude Code (**1.7× cheaper**) and $0.12 for Pi | **$0.094**, against $0.10 for Pi |
| Median time | 24 s, against 25 s and 21 s | 22 s, against 23 s |

HitchQuill was cheaper than Claude Code on every Claude model, by 1.3× on
Opus 5.5 up to 2.4× on Haiku 4.5. Per run it made fewer model calls (5 on
average, against 6.8) and sent about a third as much input (76k tokens against
222k). Pi sent less input still, but none of it was served from the prompt
cache on Claude models, and it solved fewer runs there. Time was close: each
agent was fastest on some models.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="benchmarks/harness-dark.svg">
    <img src="benchmarks/harness-light.svg" alt="Cost per run and median time on eight Claude models: HitchQuill costs less than Claude Code on every model, from $0.043 against $0.10 on Haiku 4.5 to $0.21 against $0.45 on Opus 5." width="880">
  </picture>
</p>

### By model

| Model | Agent | Solved | Cost per run | Median time | Model calls |
|---|---|---|---|---|---|
| Opus 5.5 | **HitchQuill** | 18/18 | $0.19 | 32 s | 4 |
|  | Claude Code | 18/18 | $0.23 | 23 s | 4 |
|  | Pi | 18/18 | **$0.11** | 19 s | 4 |
| Opus 5 | **HitchQuill** | 18/18 | **$0.21** | 43 s | 6 |
|  | Claude Code | 18/18 | $0.45 | 68 s | 9.5 |
|  | Pi | 15/18 | $0.24 | 38 s | 7 |
| Sonnet 5.5 | **HitchQuill** | 18/18 | $0.095 | 18 s | 4 |
|  | Claude Code | 18/18 | $0.13 | 12 s | 4 |
|  | Pi | 18/18 | **$0.066** | 13 s | 4 |
| Sonnet 5 | **HitchQuill** | 18/18 | $0.14 | 29 s | 5 |
|  | Claude Code | 18/18 | $0.31 | 57 s | 8 |
|  | Pi | 14/18 | **$0.13** | 37 s | 6 |
| Haiku 5.5 | **HitchQuill** | 18/18 | $0.043 | 16 s | 3 |
|  | Claude Code | 18/18 | $0.061 | 20 s | 5.5 |
|  | Pi | 15/18 | **$0.028** | 13 s | 4 |
| Haiku 4.5 | **HitchQuill** | 9/18 | **$0.043** | 15 s | 5 |
|  | Claude Code | 10/18 | $0.10 | 23 s | 11 |
|  | Pi | 10/18 | $0.11 | 15 s | 10.5 |
| Fable 5.1 | **HitchQuill** | 18/18 | $0.20 | 37 s | 6 |
|  | Claude Code | 18/18 | $0.26 | 31 s | 4 |
|  | Pi | 17/18 | **$0.16** | 32 s | 5.5 |
| Fable 5 | **HitchQuill** | 18/18 | $0.20 | 40 s | 5.5 |
|  | Claude Code | 18/18 | $0.32 | 45 s | 7 |
|  | Pi | 15/18 | **$0.13** | 30 s | 5 |
| GPT-6.3 Astra | **HitchQuill** | 18/18 | $0.026 | 25 s | 6 |
|  | Pi | 18/18 | **$0.014** | 22 s | 5 |
| GPT-6.2 Sol | **HitchQuill** | 18/18 | $0.027 | 21 s | 6 |
|  | Pi | 18/18 | **$0.018** | 22 s | 5 |
| GPT-6.2 Astra | **HitchQuill** | 15/18 | $0.021 | 30 s | 5 |
|  | Pi | 18/18 | **$0.014** | 22 s | 5 |
| GPT-6.1 Sol | **HitchQuill** | 17/18 | $0.030 | 43 s | 6 |
|  | Pi | 18/18 | **$0.018** | 35 s | 6 |
| gpt-oss 20B | **HitchQuill** | 1/6 | $0.003 | 34 s | 2 |
|  | Pi | 0/6 | **$0.001** | 15 s | 4 |
| Gemini 4 Argon | **HitchQuill** | 18/18 | **$0.037** | 48 s | 3 |
|  | Pi | 18/18 | $0.053 | 52 s | 11 |
| Gemini 3.8 Flash | **HitchQuill** | 17/18 | **$0.014** | 34 s | 8 |
|  | Pi | 18/18 | $0.020 | 38 s | 14 |
| GLM-5.3 | **HitchQuill** | 17/18 | **$0.095** | 18 s | 5 |
|  | Pi | 13/18 | $0.21 | 38 s | 4 |
| GLM-5.2 | **HitchQuill** | 17/18 | **$0.092** | 10 s | 5 |
|  | Pi | 18/18 | $0.28 | 29 s | 8 |
| Grok 4.7 | **HitchQuill** | 16/18 | **$0.11** | 13 s | 4.5 |
|  | Pi | 17/18 | $0.17 | 17 s | 5 |
| Grok 4.6 | **HitchQuill** | 16/18 | **$0.11** | 17 s | 4 |
|  | Pi | 17/18 | $0.13 | 20 s | 5 |
| Kimi K3 | **HitchQuill** | 16/18 | $0.13 | 20 s | 4.5 |
|  | Pi | 18/18 | **$0.11** | 20 s | 6 |

Cost per run is the mean; time and model calls are medians. The cheapest agent
on each model is in bold.

### By task

Runs solved out of runs, on the eight Claude models and on all 20.

| Task | HitchQuill | Claude Code | Pi | | HitchQuill | Pi |
|---|---|---|---|---|---|---|
| Fix an LRU cache to match its documented contract | 21/24 | 21/24 | 20/24 | | 53/58 | 53/58 |
| Fix every bug behind a failing test suite across modules | 22/24 | 24/24 | 24/24 | | 51/58 | 57/58 |
| Add --json output and a new option to a small CLI | 21/24 | 21/24 | 21/24 | | 53/58 | 51/58 |
| Implement an RFC 4180 style CSV parser from a spec | 23/24 | 22/24 | 22/24 | | 49/58 | 51/58 |
| Read-only: trace which functions reach a call through renamed imports | 24/24 | 24/24 | 11/24 | | 57/58 | 44/58 |
| Read-only: report test results without changing any file | 24/24 | 24/24 | 24/24 | | 58/58 | 57/58 |

The two read-only tasks also fail a run that changes, creates or deletes any
file.

### How it was run

- Every agent got the same prompt and a fresh copy of each repository, and ran
  without the user's skills, memory or MCP servers, with permission to edit
  and run commands.
- Hidden tests were copied in after the agent stopped; a run counts as solved
  only if they pass, judged by the test runner's exit code, never by a model.
- Runs were interleaved across agents and models, so a slow hour or a rate
  limit hit everyone alike. Gateway and rate-limit errors were retried and
  counted apart from wrong answers.
- Cost is each run's token counts priced with one rate card for every agent,
  so it compares the agents rather than reproducing each one's bill.
- Codex ran on a ChatGPT plan, which allows only its default model, so it
  shares no model with the others and is not compared. It solved 18/18 at an
  estimated $0.041 per run.
- A gap of one or two solved runs on a model is within noise.

The raw runs, with token counts, are in
[`benchmarks/2026-12-harness-runs.json`](benchmarks/2026-12-harness-runs.json).

## November 2026: against Claude Code and Codex

329 runs: 11 coding tasks, three runs of every agent on every model. Claude
models are compared with Claude Code and GPT models with Codex, because each
of those only runs its own vendor's models.

| | Claude models (Opus, Sonnet, Haiku 5.5) | GPT models (GPT-6.1 Sol, GPT-6 Luna) |
|---|---|---|
| Cost per run | **$0.14** against $0.30 for Claude Code (**2.1× cheaper**) | **$0.041** against $0.066 for Codex (**1.6× cheaper**) |
| Median time | **35 s** against 52 s (**33% faster**) | **34 s** against 49 s (**30% faster**) |
| Solved | **96/99** against 93/98 | 65/66 against 65/66 |

HitchQuill was cheaper and faster on all five models. It gets there by doing
more in each model call (a median of 5 calls on Claude models, against Claude
Code's 12): it reads several files at once, batches edits, and updates its plan
in the same call as the work. It also keeps the prompt cache warm, so most of
each call's input is billed at the cache price.

### By model

| Model | Agent | Solved | Cost per run | Median time | Model calls |
|---|---|---|---|---|---|
| Claude Opus 5.5 | **HitchQuill** | **31/33** | **$0.23** | **42 s** | 5 |
| | Claude Code | 30/32 | $0.49 | 59 s | 11.5 |
| Claude Sonnet 5.5 | **HitchQuill** | **33/33** | **$0.11** | **27 s** | 4 |
| | Claude Code | 31/33 | $0.25 | 34 s | 10 |
| Claude Haiku 5.5 | **HitchQuill** | 32/33 | **$0.086** | **46 s** | 6 |
| | Claude Code | 32/33 | $0.17 | 60 s | 15 |
| GPT-6.1 Sol | **HitchQuill** | **33/33** | **$0.070** | **26 s** | 7 |
| | Codex | 32/33 | $0.12 | 41 s | not reported |
| GPT-6 Luna | **HitchQuill** | 32/33 | **$0.012** | **50 s** | 9 |
| | Codex | **33/33** | $0.014 | 54 s | not reported |

Cost per run is the mean; time is the median. One Claude Code run on Opus did
not record a result, so it has 32.

### By task

Runs solved out of runs. HQ is HitchQuill, CC is Claude Code.

| Task | Opus HQ | Opus CC | Sonnet HQ | Sonnet CC | Haiku HQ | Haiku CC | Sol HQ | Sol Codex | Luna HQ | Luna Codex |
|---|---|---|---|---|---|---|---|---|---|---|
| qs: sparse arrays count holes against arrayLimit | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| qs: parse mutates object input | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| qs: own `__proto__` key copied through setter | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| semver: `inc()` with dotted prerelease ids | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| semver: long build metadata in ranges | 3/3 | 2/2 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| semver: tilde ranges with `includePrerelease` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Fix 4 bugs behind failing tests | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Build a rate limiter from a spec | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Change a signature across 6 callers | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Cron next-run parser from a spec | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Mini semver from a spec | 1/3 | 2/3 | 3/3 | 1/3 | 2/3 | 2/3 | 3/3 | 2/3 | 2/3 | 3/3 |

### How it was run

- Six tasks are real bug fixes from the open-source [qs](https://github.com/ljharb/qs)
  and [node-semver](https://github.com/npm/node-semver) libraries, each starting
  at the commit before the fix. Five are specs written for this test.
- A run counts as solved only if tests the agent never saw pass afterwards.
- Every agent reached each model through the same endpoints.
- Cost is priced from each run's token counts with one rate card for every
  tool, so it compares the tools rather than reproducing each one's bill.
- A gap of one or two solved runs is within noise.

The raw runs, with token counts, are in
[`benchmarks/2026-11-harness-runs.json`](benchmarks/2026-11-harness-runs.json).

## October 2026: against Pi, Claude Code and OpenCode

An earlier and smaller run, which also included Pi and OpenCode: 105 runs, three coding tasks, five runs of every agent on every
task. The tasks are the first three spec tasks above. The models are older
ones, so compare agents within this section, not with the numbers above.

### Claude Sonnet 4.6

| Agent | Solved | Time per task (median) | Range | Model calls | Input tokens | Cache hit | Est. cost per task |
|---|---|---|---|---|---|---|---|
| **HitchQuill** | **15/15** | 28 s | 23–44 s | 8 | 81k | 93% | **$0.09** |
| Pi | 15/15 | **26 s** | 20–33 s | 7 | 29k | 0%* | $0.11 |
| Claude Code | 15/15 | 37 s | 24–46 s | 14 | 263k | 94% | $0.18 |
| OpenCode | 14/15 | 56 s | 30–78 s | 16 | 212k | 0% | $0.69 |

On Claude, HitchQuill had the lowest cost of the four and was within two
seconds of Pi, the fastest.

\* Pi's prompt cache did not engage in this setup, so its cost is for uncached
input.

| Agent | Task 1 | Task 2 | Task 3 |
|---|---|---|---|
| HitchQuill | 35 s / $0.12 | **25 s / $0.06** | 27 s / **$0.08** |
| Pi | **29 s** / $0.17 | 26 s / $0.11 | **21 s** / $0.10 |
| Claude Code | 38 s / $0.19 | 34 s / $0.15 | 41 s / $0.21 |
| OpenCode | 61 s / $0.82 | 41 s / $0.48 (4/5 solved) | 60 s / $0.69 |

Median seconds and estimated cost per task.

### GPT-5.5

| Agent | Solved | Time per task (median) | Range | Model calls | Input tokens | Cache hit | Est. cost per task |
|---|---|---|---|---|---|---|---|
| Pi | 15/15 | **20 s** | 16–34 s | 8 | 23k | 55% | **$0.10** |
| Codex | 15/15 | 27 s | 21–42 s | not reported | 82k | 87% | $0.13 |
| HitchQuill | 15/15 | 33 s | 28–49 s | 8 | 58k | 75% | $0.15 |

On GPT-5.5 that October build was slower and more expensive than Pi and
Codex: it cached less of its input. The November results above, on newer GPT
models, are after that was worked on. Pi was not part of the November run;
it is in December's.
OpenCode is missing here because the endpoint rejected its default request for
this model.

The October numbers are in
[`benchmarks/2026-10-harness.json`](benchmarks/2026-10-harness.json).

## Limits

These are small, well-defined coding tasks on one machine, not large
codebases or long sessions, and every agent and model has changed since. Treat
them as a snapshot, not a ranking.
