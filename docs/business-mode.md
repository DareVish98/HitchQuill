# Business mode

HitchQuill Code has two editions in one app:

- **Developer**: the full editor with HitchQuill in the sidebar.
- **Business**: a chat-first window for people who never need an editor.

The edition changes what the window shows, never what the agent may do.
Business users keep every tool and have no folder restriction. Without a team
server everyone uses the developer edition.

## Who gets which edition

With a team server, the control plane decides at sign-in, from the token's
`groups` claim:

| Variable                                 | Meaning                                                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON` | `{"<group>": "business" \| "developer"}`. Group names are trimmed and compared without regard to case. Business wins when someone is in both |
| `HITCHQUILL_DEFAULT_EDITION`             | Edition for everyone not matched: `developer` (default) or `business`                                                                        |
| `HITCHQUILL_ADMIN_USERS`                 | Comma-separated admin emails or subject IDs, in addition to the `HitchQuill.Admin` role claim                                                |

To make everyone a business user except one group, set
`HITCHQUILL_DEFAULT_EDITION=business` and map that group to `developer`. A
token with no `groups` claim counts as unmatched, so check that your provider
sends the claim (see [Microsoft Entra ID](self-hosting.md#microsoft-entra-id)
for group overage).

**Making one person a developer by hand.** On the admin site's Users page, the
**Developers** panel keeps a list of work emails (`GET`/`PUT /v1/admin/developers`,
admin only, versioned and audited like the Admins list). Anyone on it gets the
developer edition whatever their groups say, even a group mapped to `business`.
Removing them puts them back on what their groups decide. The server reads the
list every minute, and the window picks the edition up when the person next
signs in or restarts HitchQuill.

`/auth/me` and `/v1/me/policy` return the edition.

## The business window

- The chat navigator is the only sidebar, with Chats, Connectors, Skills,
  Canvases and Usage. The activity bar, status bar and panel are hidden (and
  restored when the view is left). The command palette and the usual developer
  shortcuts open a short HitchQuill menu instead.
- The model is always **Auto**: the control plane routes each request using
  the admin routing table, and rejects an explicit model that is not in it.
- New chats start in **Accept edits**: file edits (the person's deliverables)
  are not asked about one by one, and commands still go through the command
  policy. The permission picker is still available.
- Step labels and approval questions use plain language.
- A chat's default folder is `~/HitchQuill/Chat <date> <id>`. The agent is told
  about it but is not confined to it.
- **Made for you** in the Review panel lists what the chat created
  (presentations, documents, spreadsheets, PDFs, canvases, published pages and
  images), with Open, Show in folder and Publish. For business chats it also
  scans the chat's folder when a turn ends, which catches files a script wrote.
- If the daemon stops, the app keeps trying to restart it about once a minute
  and says the chats are safe. The message box stays usable and sends when
  HitchQuill is back.

The native menu bar and a few built-in shortcuts remain, because this is done
without forking the editor's window layout.

**Switching views.** Developers and admins can switch either way from the
HitchQuill menu (**Switch to the Business View** / **Switch to the developer
view**). Switching to business resets open chats to Auto and Accept edits.
Other business users cannot switch to the developer view.

## Routing for business users

The control plane sorts each business request into a type (spreadsheet,
presentation, dashboard, plan, script, document, quick answer and so on) and
uses that type's model chain from the routing table, or the general chain when
the type has none. Admins edit the table on the admin site's **Models** page;
the starting table comes from `apps/control-plane/seed/routing-table.json` (or
`HITCHQUILL_ROUTING_SEED_FILE`).

## Connectors

Admins maintain a catalog of approved MCP servers and skills on the admin
site's **Connectors** page. Business users only turn entries on or off; the
app writes enabled entries to their personal MCP configuration.

A connector hosted by the person's own Databricks workspace (its managed MCP
endpoints, `https://<workspace>/api/2.0/mcp/external/<connection>`) can use the
same Databricks sign-in as the models: choose "The user's Databricks sign-in"
as the catalog entry's sign-in type. Each person must log in once to the
underlying connection in Databricks.

## Admin site

`/admin`, for admins only. Pages: **Overview, Users, Activity, Models,
Connectors, Health, Budgets, Memory, Feedback**.

- **Numbers only.** Cost, tokens, models, tools and timings. No prompts, replies
  or chat titles are stored or shown anywhere, including per-person views.
- **Users** shows per-person usage with names, and exports `users.csv`.
- **Models** shows usage by model, the routing table, and models whose calls
  have no price yet. A call with no price shows as **Price unavailable**, never
  $0; add a price there (or `POST /v1/prices`) and earlier calls are re-priced.
- **Health** shows daemon crashes by day, version and cause. The app reports
  codes only (exit code, signal, startup stage, version, edition, OS), at most
  ten an hour.
- **Budgets** holds budgets and the budget-increase approval workflow.
- **Memory** decides whether developers and business users may use suggested
  memory (see [Memory and rules](memory-and-rules.md#suggested-memory-opt-in)).
- **Feedback** lists what people sent with **Send Feedback**. It is the only
  place admins see text people chose to send.

People who are not admins see two pages on the site: **Usage** (their own
spend, tokens and models) and **Artifacts** (what they published, with folders
and search, and a directory of artifacts published to everyone on the server).

## Usage reporting

When signed in, the daemon reports counts only to `/v1/usage/events`: model,
tokens, cache tokens, timings, and tool, connector and skill names, with chat
IDs hashed. Prices come from the server's price table, seeded from
`apps/control-plane/seed/model-prices.json`.

Each app also checks its own records against the server at most once a day
and sends only the calls the server is missing, so usage recorded while offline
is not lost. `HITCHQUILL_USAGE_RECONCILE=off` turns this off; **Check My Usage
Against the Dashboard** in the HitchQuill menu runs it now.
