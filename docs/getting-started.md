# Getting started

HitchQuill runs on your own computer. You need the app (or the CLI) and a model
provider. A server is optional: you only need one to share usage, published
pages and cloud tasks with a team.

## 1. Install

### The HitchQuill app

Download `HitchQuill.app` for your Mac from the `app-v*` releases on the
[releases page](https://github.com/DareVish98/HitchQuill/releases), or install
it with your team server's installer (see below). Release builds are not
signed with an Apple Developer ID, so Gatekeeper blocks the first launch and
may say the app "is damaged". It isn't. Clear the quarantine flag once:

```sh
xattr -dr com.apple.quarantine "/Applications/HitchQuill.app"
```

or right-click the app in Finder, choose **Open**, and confirm.

HitchQuill Code, the earlier app built on Code OSS, is retired: the HitchQuill
app replaces it, and you can delete `HitchQuill Code.app` once the app is
installed. There are no Windows builds yet.

### The `hqai` CLI

The HitchQuill app ships with the CLI. Each time it opens it links `hqai` in
`~/.local/bin` (plus `hitchquill`, `hitchq` and `hquill`) to the copy inside
the app, taking over the links HitchQuill Code made and skipping any name
another program already uses. If `~/.local/bin` is not on your `PATH`, add it.
The command always runs the CLI bundled with the installed app, so it updates
with the app, and it uses the app's model provider and Auto model choice
(the app keeps them, without secrets, in `~/.hitchquill/app-env.json`).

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

If your team publishes an installer, macOS users can install or update with:

```sh
curl -fsSL https://<your-hitchquill-server>/install | bash
```

To run a server yourself, see [Self-hosting](self-hosting.md).

## Updates

A build from this repository's release workflow checks this repository's
GitHub releases for signed updates, once the maintainer has set up a release
key (see [Releasing](releasing.md)). Updates are never installed without your
confirmation. A build with no update source never checks; download new
versions from the releases page.
