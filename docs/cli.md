# CLI

The CLI's command is `hqai`. `hitchquill`, `hitchq` and `hquill` run the same
CLI. It needs Node.js 22 or newer and uses the same agent daemon, session store,
command policy and approvals as the desktop app. See
[Getting started](getting-started.md#the-hqai-cli) to install it.

`hqai help` lists every command, and most commands take `--help`.

## Chat in a terminal

```sh
hqai                         # open the full-screen chat
hqai "fix the failing test"  # open it and send that message
hqai -c                      # continue the most recent chat
hqai -r                      # pick a chat to resume (or: hqai -r ID)
hqai -p "what does this repo do?"   # answer once, without the chat
```

- Output goes into the terminal's own scrollback, so it scrolls, selects and
  copies like any other output. Answers render as Markdown, each tool call gets
  a title line, long output is folded (Ctrl-O shows everything) and diffs are
  coloured.
- Keep typing while the agent works: Enter sends the message to the run. Esc or
  Ctrl-C stops the run; press it again to force the stop.
- Approvals, questions and plans open under the transcript. An approval offers
  Yes, "don't ask again" for a command pattern, the sandbox when it is
  available, and No.
- A new chat gets a Git worktree of its own, as in the app; `--here` works in
  the current folder instead.
- `--screen-reader` (or `chat --screen-reader`) gives a flat, linear layout;
  `--reduced-motion` and `--no-color` are also available.

Chat commands inside the session include `/changes`, `/undo`, `/worktree`,
`/bg`, `/image`, `/open`, `/cloud`, `/schedule`, `/usage`, `/model`,
`/rename`, `/search`, `/rewind [N [--code]]`, `/fork`, `/compact`, `/mode`,
`/perm`, `/attach FILE` and `/skill NAME`.

Like Claude Code, the session also has:

- `/config` (or `/settings`): vim mode, notifications, reduced motion, the
  status line and the model, saved in `~/.hitchquill/cli-settings.json`.
- `/vim`: vim keys in the prompt. Esc goes to normal mode (`h l w b e 0 $ x
  dd dw cw D C i a I A o O`); Enter sends from either mode.
- `/statusline COMMAND` (or `off`): a line under the prompt from a command
  you choose. It reads the session as JSON on stdin (`model.display_name`,
  `workspace.current_dir`, `cost.total_cost_usd`, `mode`, …) and its first
  line is shown, colours kept. It runs again after each turn.
- `/hooks`: the hooks in `.hitchquill/hooks` and any that do not parse.
- `/plugins` lists installed plugins; `/plugins enable|disable ID` turns one
  on or off.
- `/init`: asks the chat to write (or improve) `AGENTS.md` for the repo.
- `/review [quick|deep|security] [uncommitted|staged|branch] [--base REF]`:
  a read-only review of your changes, using the repo's review rules.

## One-shot and scripted use

```sh
hqai ask "explain src/index.ts"
hqai plan "add retry to the uploader"
hqai agent "rename Foo to Bar across the repo"
git diff | hqai ask "review this"          # prompts can come from stdin
hqai agent --json "run the tests"          # one versioned JSON document
hqai agent --jsonl "run the tests"         # ordered JSON events, one per line
```

`ask`, `plan`, `agent`, `debug` and `run` send one prompt in that mode.
`steer`, `interrupt`, `emergency-stop`, `resume` and `follow` control a running
chat.

**Approvals in scripts fail closed.** With no terminal to ask in, any request
for approval is denied. There is no "yes to everything" switch: a command runs
only if an existing workspace grant covers it or a real sandbox is available.
Git changes print a proposal first and need `--confirm` to go ahead.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Failure |
| 2 | Usage error |
| 3 | Denied by policy |
| 4 | Unavailable |
| 5 | Timed out |
| 130 | Cancelled |

Global options: `--workspace PATH`, `--model ID`, `--profile ID`,
`--session ID`, `--json`, `--jsonl`, `--timeout MS`, `--quiet`, `--no-color`,
`--screen-reader`, `--reduced-motion`, `--trace-id ID`, and `--effort LEVEL` for
one run.

## Other commands

| Command | What it does |
|---|---|
| `sessions list\|search\|open\|fork\|rewind\|compact\|delete\|export` | Manage saved chats |
| `memory ...` | Personal and project memory; see [Memory and rules](memory-and-rules.md) |
| `review [--mode quick\|deep\|security] [--scope branch\|staged\|uncommitted]` | Review changes |
| `verify [--base REF] [--run]` | Run the repository's checks |
| `git status\|create-branch\|switch-branch\|worktree\|commit\|push [--confirm]` | Git operations through the policy |
| `terminal ...` | Managed terminals the agent can use |
| `agents list\|attach\|cancel` | Sub-agents |
| `orchestrate "<objective>"` | Multi-step plans; `orchestrate list\|status\|attach` |
| `auto show \| edit` | Automatic model selection |
| `schedule list\|add\|edit\|run\|pause\|resume\|logs\|rm` | Scheduled tasks |
| `artifacts list\|open\|publish` | Files chats made; publishing needs a server |
| `canvas run NAME \| list` | Show a canvas in your browser, sandboxed |
| `models`, `providers`, `effort` | Choose the model and default reasoning effort |
| `skills ...`, `connectors ...`, `mcp list` | Skills, connectors and MCP servers |
| `harnesses ...` | Agent harnesses (HitchQuill Native is the default; OpenCode is optional) |
| `context`, `config`, `doctor` | Inspect context and configuration, check the setup |
| `usage [--month\|--day\|--days N] [--by model\|day\|chat\|repo]` | Your spend estimates |
| `support`, `feedback` | Support report (no message text or titles); feedback to your server's admins |
| `completion bash\|zsh\|fish\|powershell` | Shell completion |

## Schedules

```sh
hqai schedule add "Summarise yesterday's merged changes" \
  --name standup --cron "weekdays at 9:30" --tz Europe/London
```

`--cron` takes a cron line (`30 9 * * 1-5`) or words (`every 2 hours`).
`--trusted` lets a task edit files and run commands; without it the task is
read-only. `--cloud` runs it on your team server while your computer is off.

## Cloud tasks

With a team server that has cloud tasks enabled (see
[Cloud tasks](remote-tasks.md)):

```sh
export HITCHQUILL_API_URL=https://hitchquill.example.com
export HITCHQUILL_API_TOKEN=...

hqai cloud run "fix the flaky test" --follow
hqai cloud list | status ID | follow ID | cancel ID | shell ID | profiles
hqai cloud logs ID [--pod] [--follow]
```

`run` takes `--chat ID`, `--profile NAME`, `--read-only`,
`--token-budget N`, `--budget USD`, `--model ID`, `--no-snapshot`, `--no-mcp`
and `--no-memory`.

## Environment

| Variable | Purpose |
|---|---|
| `HITCHQUILL_DAEMON_COMMAND` | The daemon to run, when it is not the bundled one |
| `HITCHQUILL_API_URL`, `HITCHQUILL_API_TOKEN` | A team server, for cloud tasks and remote runs |
| `HITCHQUILL_STATE_HOME` | Where `.hitchquill` state lives (default: your home folder) |

Provider variables (`HITCHQUILL_PROVIDER`, `HITCHQUILL_MODEL` and so on) are in
[Model providers](model-providers.md#running-the-daemon-directly). The CLI
never uploads local transcripts.
