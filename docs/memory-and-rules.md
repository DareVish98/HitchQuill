# Memory and rules

HitchQuill carries guidance between chats in three ways: rules applied on every
turn, project knowledge loaded when it is relevant, and (if you turn it on)
memory it suggests from how you work.

## Rules

Rules are short instructions added to every turn.

| Scope | Where |
|---|---|
| Personal | `~/.hitchquill/MEMORY.md` (**HitchQuill: Edit HitchQuill Memory**). The first 4,000 characters are read on each turn; a file over 64,000 bytes is ignored |
| Repository | `AGENTS.md`, `CLAUDE.md`, or Markdown files in `.hitchquill/rules/` |

Keep rules short and specific. To save something from a chat, select the text
and use **Remember** in the chat header (or **Remember Selection…**). Edit it
into one rule, choose personal or project scope, and confirm. Project rules are
written to `.hitchquill/rules/saved-memory.md`, where they can be reviewed and
committed. Nothing is saved just because it appeared in a chat.

From the CLI: `hqai memory list`, `hqai memory add TEXT [--project]`,
`hqai memory rm ID`.

## Project knowledge

Longer documentation can be loaded only when a task matches it. Add
`.hitchquill/knowledge.json` to a repository: a list of Markdown files, the
phrases that should pull each in, and when it was last reviewed.

```json
[
  {
    "path": "docs/building-from-source.md",
    "triggers": ["build the app", "code-oss", "native module"],
    "reviewedAt": "2026-10-09"
  }
]
```

HitchQuill attaches at most two matching excerpts of up to 3,000 characters
each, and tells the agent to read the whole file when it needs more. Use
specific phrases, not common words. Paths must stay inside the workspace;
symlinks that point outside it are ignored. A missing, malformed or oversized
manifest never blocks a chat. Entries reviewed more than 90 days ago are marked
stale.

## Suggested memory (opt-in)

HitchQuill can suggest rules from how you use it. It is **off by default**.
Turn it on with the switch at the top of **Memory** in the Library, or with
`hqai memory learning on`.

- When a chat has been idle for about ten minutes, HitchQuill reads **only your
  own messages** from it (not replies, tool output or files) with the utility
  model, and may propose a lasting preference. Sub-agent and side chats are
  never read, and only chats from the last two weeks are considered.
- Suggestions are pending until you accept them, and are never used before
  that. Review them under **Memory** in the Library or with
  `hqai memory suggestions`; accept, edit and accept, or dismiss each. A
  dismissed suggestion is not proposed again; unreviewed ones expire after 30
  days.
- Each accepted rule applies everywhere or to one project. Either way it is
  stored in `~/.hitchquill/learned-memory.json` (mode 0600) on your computer,
  never in the repository. Up to 2,000 characters of accepted rules are added to
  each turn.
- Anything that looks like a credential, token, key, email address or other
  personal identifier is dropped before it is stored.
- `hqai memory learning off` stops at once; `hqai memory forget-learned`
  removes everything learned. Your own `MEMORY.md` is never edited by it.

Commands: `hqai memory learning [on|off]`, `suggestions [--all]`,
`accept <id> [edited rule]`, `dismiss <id>`, `unlearn <id>`, `promote <id>`,
`forget-learned`.

With a team server, an admin decides whether developers and business users may
use suggested memory at all (the admin site's **Memory** page). Even when it is
allowed, each person still turns it on themselves.

## Memory in cloud tasks

A cloud task follows your personal memory too: the first 4,000 characters of
`~/.hitchquill/MEMORY.md` travel with the task in its Kubernetes Secret and are
written to the pod. `hqai cloud run --no-memory` sends none. Repository rules
are already in the clone. If your memory describes how you name branches, the
task's agent is asked once what to call its branch; see
[Cloud tasks](remote-tasks.md#branches).
