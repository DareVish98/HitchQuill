# One store: the app and the browser are the same HitchQuill

Status: building (2.1). Replaces "Chats in sync" in
[cloud-workspace.md](cloud-workspace.md).

## What it does

A person signed in to a team server has **one store** on that server holding
everything HitchQuill keeps for them: chats (every step, as it shows), sidebar
folders, orchestrations, scheduled tasks and their runs, pins and chat
choices, and settings. The Mac app and the cloud workspace behind the browser
both work from it:

- Any change, in either place, is recorded in the store as it happens (a
  turn, a rename, filing a chat, a new task, a setting) and shows in the other
  place within seconds.
- Both places can be used at once, in different chats or the same one. One
  chat runs one turn at a time: while a turn runs in one place, the other
  shows **Running in the Mac app** (or **in the browser**) with its steps live,
  and a message typed there runs when the turn ends.
- The first time a computer meets the store, a **backfill** sends everything
  it already has. It can be run again at any time and only sends what the store
  lacks.
- When the browser's workspace starts, it reads the store and shows
  everything at once. A chat's full history is fetched when it is opened.

**No server, no store.** HitchQuill run on its own (open source, no team
server) keeps everything on the computer exactly as before: none of this
starts, and nothing leaves the machine. Signing out of a server stops the
sync and keeps every local copy; changes made while offline go up when it
connects again. The computer's own files are always the working copy; the
store mirrors them so the browser has them.

## What is in the store

Every record has a `kind`, an `id` that is the same in every place, a body
(sealed on the server with the person's key, as chat copies are today), the
place that wrote it last, and a sequence number.

| Kind | Id | Body |
| --- | --- | --- |
| `project` | its key: the repository's address (`git:<host>/<path>`), `folder:<name>` for a plain folder, or `personal` | name, repository address and default branch |
| `chat` | the chat's id (the same everywhere) | title, project, times, parent chat, sidebar folder, pinned, its model, effort and permission choices, the place running it now, and a pointer to its full history |
| `chat-body` (blob) | content hash | the chat's full export: every message, tool call and result, run, compaction, its sub-agent runs, and the files that hold big tool results |
| `folder` | the sidebar folder's id | project, name, parent folder; for an orchestration its objective and parent chat |
| `task` | the scheduled task's id | everything the task is, including **Runs on** (a computer, or the cloud) |
| `task-run` | the run's id | its task, times, outcome, cost and chat |
| `setting` | the setting's name | its value |

Library items (memory, skills, connectors) already sync through
`/v1/library-items` and stay there.

**Never in the store:** sign-ins, tokens and keychain items, and what only
means something on one machine (folder paths, the computer's id, update
state, window layout). Each place keeps its own.

## How each place uses it

Every place (the app on each computer, the cloud workspace) runs the same
sync engine, only when it has a team server:

1. **Local change → record.** The stores that change (chat end of turn,
   folder file, task file, settings) mark what changed; the engine sends it in
   the background, batched, never in the way of a turn.
2. **Store → local.** The engine reads the changes since the last sequence it
   saw and applies them: a chat's history through the daemon (the same id),
   folders into that project's `chat-folders.json`, tasks into the scheduled
   store, settings into settings.
3. **Projects map to folders here.** On a computer a project is the checkout
   whose origin is that repository, or the folder of that name. In the cloud
   it is the workspace's clone of the repository; until it can clone (no Git
   sign-in yet) or for a plain folder, a folder of that name under
   `Computer folders/`.
4. **A chat in a project this place doesn't have** is listed from its record
   (so it shows, with its folder) and opened read-only until the project is
   here.

## One turn at a time

Before a turn, a place marks the chat's record as running here (a short,
renewed lease); at the end it writes the new history and clears it. The other
place sees the lease, shows **Running in …** with the steps as they stream,
and holds a typed message until the turn ends. A lease that is not renewed
(a computer gone to sleep mid-turn) runs out after two minutes and the chat is
free again.

## Scheduled tasks

One list. **Runs on** is a setting of the task: a computer (the one that runs
it, only while it is on, catching up when it wakes, as today) or the cloud. A
task made in the browser to run on the Mac is run by the Mac. Its runs, and
their chats, show in both places under the task, filed in the task's sidebar
folder. There is one record per task, so it never runs twice.

## Building it

1. **The store and backfill**: the server's records and blobs; the engine
   sending everything from a computer (all chats, not the newest 150, with
   their sub-agent runs and big tool results; folders; orchestrations; tasks
   and runs; settings); the browser listing and opening everything from it.
   Chats keep their ids, replacing the linked duplicates the cloud made before.
2. **Live**: changes pushed to the other place as they happen, and a running
   turn's steps streamed to it.
3. **Running in …**, scheduled tasks' **Runs on**, and settings both ways.

Each step is a release, checked in the app and the browser.
