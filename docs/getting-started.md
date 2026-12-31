# Getting started

HitchQuill runs on your own computer. You need the app (or the CLI) and a model
provider. A server is optional: you only need one to share usage, published
pages and cloud tasks with a team.

## 1. Install

### HitchQuill Code (desktop app)

Download the archive for your platform from the
[releases page](https://github.com/DareVish98/HitchQuill/releases):

| Platform | File |
|---|---|
| macOS, Apple silicon | `hitchquill-code-macos-arm64.zip` |
| macOS, Intel | `hitchquill-code-macos-x64.zip` |
| Linux, x64 | `hitchquill-code-linux-x64.tar.gz` |

On macOS, unzip it and move `HitchQuill Code.app` to `/Applications`. Release
builds are not signed with an Apple Developer ID, so Gatekeeper blocks the
first launch and may say the app "is damaged". It isn't. Clear the quarantine
flag once:

```sh
xattr -dr com.apple.quarantine "/Applications/HitchQuill Code.app"
```

or right-click the app in Finder, choose **Open**, and confirm.

There are no Windows release builds yet. To build the app yourself, see
[Building from source](building-from-source.md).

### The `hqai` CLI

Both apps ship with the CLI: the HitchQuill app and HitchQuill Code. On start
each writes the same small `hqai` launcher to `~/.local/bin` (plus
`hitchquill`, `hitchq` and `hquill`, which run the same CLI), skipping any name
another program already uses. The launcher runs the HitchQuill app's copy, or
HitchQuill Code's when the app is not installed, so it updates with the app.
If `~/.local/bin` is not on your `PATH`, add it, or choose **Install 'hqai'
command** in the app's search (in HitchQuill Code: **HitchQuill: Install 'hqai'
Command in PATH**). `hqai --version` says which app's copy is running.

Without the app, build the CLI from a checkout (Node.js 22 or newer):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node apps/hitchquill-cli/dist/index.js --help
```

See [CLI](cli.md) for what it does.

### JetBrains Rider

The Rider plugin is built from source (`apps/rider-plugin`, see
[Building from source](building-from-source.md#3-rider-plugin)). Install the
resulting ZIP with **Settings | Plugins | Install Plugin from Disk**, then pick a
model provider under **Settings | Tools | HitchQuill**.

## 2. Pick a model provider

On first launch HitchQuill asks which provider to use. You can change it later
with **HitchQuill: Set Up Provider** and check it with **HitchQuill: Test
Provider Connection**.

- **A local model server** (Ollama, LM Studio, vLLM, llama.cpp). Nothing leaves
  your computer. HitchQuill connects to a server that is already running; it
  never downloads model weights.
- **Any OpenAI-compatible API**, for example a hosted gateway or a vLLM server
  on your network. The API key is kept in the operating system's credential
  store.
- **A Databricks workspace**, using its model serving endpoints. Sign in with
  the Databricks CLI or in the browser.

Details, including how to reach Claude and GPT models, are in
[Model providers](model-providers.md).

## 3. Your first chat

Open a folder (a Git repository works best), click the HitchQuill icon in the
activity bar, and type what you want done. A few things worth knowing:

- New chats start in **Review each action** mode: HitchQuill asks before it
  edits a file or runs a command. Change the mode from the picker under the
  message box, or set `hitchquill.defaultPermissionMode`. See
  [Security](security.md#permission-modes).
- In a Git repository, a chat that needs to change code gets its own worktree
  and branch (prefix `hitchquill/`), so several chats can work at once without
  stepping on each other. `hitchquill.chat.worktreeDefault` set to `shared`
  turns this off.
- **Plan** mode has the agent propose a plan before it changes anything.

[Using HitchQuill](using-hitchquill.md) covers the rest of the app.

## Working on your own (no server)

With `hitchquill.artifacts.serverUrl` empty, which is the default, HitchQuill
works entirely on your computer. There is no account and no sign-in.

| What | Where it is kept |
|---|---|
| Chats, history, plans, usage and cost estimates | `~/.hitchquill` and the app's own storage |
| Memory, skills, agents, MCP servers | `~/.hitchquill`, and `.hitchquill/` in a repository |
| Scheduled tasks (they run while the app is open) | the app's own storage |
| Canvases and files HitchQuill makes | files in your workspace |
| API keys and sign-ins | the operating system's credential store |

Features that need a server are hidden, not broken: publishing a page, cloud
tasks, the team usage dashboard and feedback. The only network traffic is to
the model provider you chose, MCP servers you add, and web pages the agent is
allowed to fetch.

## Joining a team server later

Set **HitchQuill › Artifacts: Server Url** (`hitchquill.artifacts.serverUrl`)
to the team's server, for example `https://hitchquill.example.com`. Sign in
from the Library. Local chats and memory stay where they are. Clearing the
setting goes back to working on your own.

If your team publishes an installer, macOS users can install or update the
HitchQuill app with:

```sh
curl -fsSL https://<your-hitchquill-server>/install-app | bash
```

and HitchQuill Code with `/install` in place of `/install-app`. Either puts the
`hqai` command on the `PATH`. The website's **Install** button shows both.

To run a server yourself, see [Self-hosting](self-hosting.md).

## Updates

A build from this repository's release workflow checks this repository's
GitHub releases for signed updates, once the maintainer has set up a release
key (see [Releasing](releasing.md)). Updates are never installed without your
confirmation. A build with no update source never checks; download new
versions from the releases page.
