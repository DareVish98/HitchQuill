# Benchmarks

How HitchQuill compares with other coding agents when they all use the same
model on the same tasks. Every number here comes from the data in
[`benchmarks/`](benchmarks/), and the charts are drawn from it by
`scripts/generate-benchmark-chart.mjs`.

## November 2026: against Claude Code and Codex

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="benchmarks/harness-dark.svg">
    <img src="benchmarks/harness-light.svg" alt="Cost per run and median time on five models: HitchQuill is cheaper and faster than Claude Code on Opus, Sonnet and Haiku 5.5, and than Codex on GPT-6.1 Sol and GPT-6 Luna." width="880">
  </picture>
</p>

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

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="benchmarks/pi-dark.svg">
    <img src="benchmarks/pi-light.svg" alt="On Claude Sonnet 4.6, HitchQuill took 28 s and $0.09 per task (median), Pi 26 s and $0.11, Claude Code 37 s and $0.18, OpenCode 56 s and $0.69." width="880">
  </picture>
</p>

An earlier and smaller run, which also included [Pi](https://github.com/badlogic/pi-mono)
and OpenCode: 105 runs, three coding tasks, five runs of every agent on every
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
models, are after that was worked on. Pi was not part of the November run.
OpenCode is missing here because the endpoint rejected its default request for
this model.

The October numbers are in
[`benchmarks/2026-10-harness.json`](benchmarks/2026-10-harness.json).

## Limits

These are small, well-defined coding tasks on one machine, not large
codebases or long sessions, and every agent and model has changed since. Treat
them as a snapshot, not a ranking.
