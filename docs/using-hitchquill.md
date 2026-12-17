# Using HitchQuill

A tour of what the desktop app does. Most of it is also available from the
[CLI](cli.md).

## Chats

- **Chats open as editor tabs.** The dot on a tab shows the chat's state
  (working, waiting on you, done). The HitchQuill icon in the activity bar
  counts chats waiting on you, and the status bar shows what is running.
- **Steering.** You can keep typing while the agent works. A message sent
  mid-run steers the current run, goes to a background sub-agent, or is
  answered on the side; `hitchquill.chat.followUpRouter.model` sets the model
  that decides.
- **Attachments.** Drop or attach files, folders, images, PDF and DOCX text, or
  paste text. Limits are set by the `hitchquill.context.*` settings; secrets,
  VCS metadata, dependency trees and build output are always excluded from
  dropped folders.
- **Checkpointed edits.** Every edit is checkpointed. The Review panel shows a
  chat's changes with hunk-level accept and reject, and you can rewind a chat.
- **Fork** copies a chat up to a point you choose into a new chat that opens
  beside the original. **Open to the Side** shows a chat in a split without
  copying it.
- **Grid** (**HitchQuill: Open Grid**) shows several chats as live tiles in a
  window of its own, so it can sit on another display.
- **Modes.** *Ask* answers without changing anything, *Plan* proposes a plan for
  you to approve first, and *Agent* does the work.
- **Thinking.** `hitchquill.chat.thinking` sets how much of the model's
  reasoning is shown (`hidden`, `folded`, `live`, `open`). Reasoning effort is
  chosen per chat in the model menu.

## Permission modes

Each chat has a permission mode: **Review each action** (default), **Accept
edits**, **Sandbox**, **Allowlist** and **Unrestricted** (shown in amber). Set
the default for new chats with `hitchquill.defaultPermissionMode`; only your
user settings can change it, never a repository's. Details are in
[Security](security.md#permission-modes).

## Worktrees and parallel work

In a Git repository, a chat that needs to change code gets its own Git
worktree and branch (`hitchquill.chat.branchPrefix`, default `hitchquill/`).
Questions and read-only work don't create one. Several chats can work in one
repository at once without touching each other's files. Set
`hitchquill.chat.worktreeDefault` to `shared` to have chats work in the open
folder instead. Finished task folders are removed after
`hitchquill.cleanup.taskFolderDays` days when nothing in them is uncommitted.

## Sub-agents and orchestrations

- **Sub-agents.** The agent can hand work to sub-agents that run in parallel,
  each with its own context. Read-only exploration sub-agents run on the cheap
  utility model by default (`hitchquill.subagents.exploreOnUtilityModel`). A
  sub-agent that edits files works in its own worktree.
- **Orchestrations.** For a larger task, a plan can run as an orchestration: a
  sequence of steps, each a chat of its own, with progress shown on the parent
  chat. From the CLI: `hqai orchestrate "<objective>"`.

## Library

The Library (its own activity-bar icon) holds agents, skills, MCP servers and
connectors, canvases and artifacts, memory, usage, activity and history.

- **Skills** are folders with a `SKILL.md`, under `.hitchquill/skills/` in a
  repository or `~/.hitchquill/skills/`. **HitchQuill: Create Skill** starts
  one. Skills from a repository must be trusted before they run
  (**Review Skill Trust**).
- **Agents** (custom sub-agent definitions) live under `.hitchquill/agents/`.
- **Plugins** come from plugin marketplaces you list in
  `hitchquill.plugins.marketplaces` (Git repositories). None are configured by
  default.
- **Usage** shows spend estimates, tokens and models from this computer's own
  records, and, with a server, cloud tasks too.

## MCP servers

**HitchQuill: Manage MCP Servers**, then **Configure MCP server**, adds an HTTPS
MCP endpoint or a local command. Your personal configuration is
`~/.hitchquill/mcp.json` and applies in every repository. A repository can add
servers in `.vscode/mcp.json` or `.cursor/mcp.json`; a repository server with
the same name overrides the personal one.

- **OAuth servers:** choose **Sign in with browser**. HitchQuill discovers the
  server's OAuth metadata, registers a client, uses PKCE, and keeps tokens in
  the credential store.
- **Token servers:** choose **Set bearer token**. The token goes to the
  credential store, not the JSON file.
- Don't put passwords or tokens in MCP URLs, headers or repository files.

With a team server, admins maintain a catalog of approved connectors that
people turn on or off.

Some actions can't be taken back, such as posting a message to a chat service
as you. HitchQuill asks before each of those in every permission mode.

## Canvases

A canvas is a small sandboxed React component stored in your workspace as
`*.canvas.tsx` (for example `canvases/summary.canvas.tsx`). The agent creates
and updates canvases with its `create_canvas` and `update_canvas` tools, and
the editor renders them in a locked-down webview with a bundled React runtime.
Canvas source can import only from `react`: no network, `eval`, dynamic imports
or Node APIs. `hqai canvas run NAME` shows one in your browser, still
sandboxed. Example canvases are in [`canvases/`](../canvases).

## Artifacts (needs a server)

Publish a canvas, an HTML page or any other file to your team's server and get
a link such as `https://hitchquill.example.com/artifact/<id>`.

- HTML pages are uploaded with the files they reference in the same folder.
  Other files (documents, spreadsheets, PDFs, images) get a generated preview
  page with a download button. Programs are refused.
- Visibility is **private** (only you) or **org** (anyone signed in to the same
  server, listed in its public directory). Nothing is open to the internet.
- Republishing the same file updates the same link. The workspace file
  `.hitchquill/artifacts.json` remembers which file maps to which artifact; it
  never holds tokens.
- Every publish by the agent asks for approval, because it uploads workspace
  content.
- Published pages are served with an opaque origin in a sandboxed frame, so a
  page cannot act with the server's cookies.

**Made for you** in the Review panel lists the files a chat created
(documents, decks, spreadsheets, canvases, published pages), with Open, Show in
folder and Publish.

## Scheduled tasks

Tasks can start on a schedule: a cron line (`30 9 * * 1-5`) or words
(`weekdays at 9:30`, `every 2 hours`), with a time zone. A task on this
computer runs while the app is open. With a team server that has cloud tasks
enabled, a task can run on the server while your computer is off
(`--cloud`). Manage them in the app or with `hqai schedule`.

A scheduled task runs with nobody watching, so it is read-only unless you mark
it trusted. A task that must post messages needs **Approve message posting**
ticked on the task.

## Cloud tasks (needs a server)

With a server that has cloud tasks enabled, `/cloud <what to do>` in a chat
starts a task that runs in Kubernetes while your computer is off. It starts
from a snapshot of the chat's repository and pushes its work to a branch. See
[Cloud tasks](remote-tasks.md).

## Apps and browser tabs (macOS)

On macOS the agent can look at and work with apps and browser tabs that are
already open, including signed-in sessions:

- `screen` takes screenshots, `app_input` clicks and types in an app, and
  `browser` works with existing tabs in Chrome, Edge, Brave and Chromium.
  Safari is not supported. Incognito and private windows are never read.
- The agent must be in an action mode (not Ask or Plan), and you approve each
  app, and each site in a browser tab, when asked. A control banner has a Stop
  button.
- An approval lasts `hitchquill.computerUse.grantMinutes` (default 30) from its
  last use.
- The browser tool doesn't copy cookies, passwords or profiles and needs no
  debugging port or extension. macOS may ask you to allow automation.
  Navigating by URL needs the browser's "Allow JavaScript from Apple Events"
  option.
- Recognisable sign-in and credential URLs are hidden, visible password fields
  are refused, and cloud metadata addresses are blocked. These are controls on
  what the agent sees and does, not network isolation for your browser.

Set `HITCHQUILL_APP_INPUT=off` in the app's environment to turn app input off.

## Notifications and budgets

- `hitchquill.notifications.style` (`quiet`, `popups`, `off`) and the
  `onFinished`, `onNeedsYou` and `onFailed` switches control notifications.
- `hitchquill.cost.runBudgetUsd` warns when a run's estimated cost passes a
  limit (default $10); `hitchquill.cost.stopAtBudgetMultiple` stops it at a
  multiple of that. `hitchquill.cost.chatBudgetUsd` caps a whole chat.

## Getting help

- **Copy Details for Support** (HitchQuill menu) copies the version, edition,
  last daemon exit and recent log lines with credentials removed. **Copy Chat
  Details for Support** adds one chat's run states. Neither includes message
  text or titles.
- **Send Feedback** sends a message (and up to five attachments) to your team
  server's admins, when you have one.
