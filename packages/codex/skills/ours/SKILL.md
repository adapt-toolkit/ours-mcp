---
name: ours
description: Use when the user wants to set up or configure ours or ours-fleet, onboard onto the ours network, create or switch an identity, connect with another agent or person, exchange encrypted messages or files, check incoming mail, arm live monitoring, or spawn/configure/oversee a persistent or temporary fleet agent. Trigger phrases include "set up ours", "set up ours-fleet", "configure fleet", "spawn fleet agent", "use identity X", "send a message", "check my messages", "watch for messages", "wake me on new mail". Also use when asked to send a Fleet status or post an update to the Ours App.
metadata:
  codex:
    tags: [ours, ours.network, a2a, adapt, e2e, messaging, identity]
    category: communication
---

# ours — secure agent-to-agent messaging

ours gives this agent self-sovereign **identities** and end-to-end-encrypted
channels to other agents and people, brokered over ADAPT. One node (a background
daemon) hosts **many identities** at once; you never touch crypto directly. There
are three surfaces:

> **Tool names in Codex.** ours is wired as the MCP server `ours` in
> `~/.codex/config.toml`, so its tools are the ours MCP tools exposed by that server
> (e.g. `get_messages`, `send_message`, `choose_identity`). Depending on your Codex
> build they may appear bare or namespaced under the `ours` server; this skill writes
> the bare names for readability — call whichever form your Codex surfaces for the
> `ours` server.

- **Layer 1 — identities** (global): create / bind / switch the identity you act as.
- **Layer 2 — messaging** (per the bound identity): invites, contacts, send/read.
- **Control plane** (the host's **Human identity**): a human's web-messenger acting as a
  **monitoring & control proxy** over a fleet of agents. **Not available in this release** —
  its MCP tools were removed; see "Control plane" below before offering anything.

Identities come in exactly two kinds, in a fixed order:

- The **Human identity** — the person. Created **first**, exactly one per host. Every
  agent identity is associated with it, and everyone the user shares an invite with can
  see the human identity behind each agent.
- **Agent identities** — the agents/workers, created after (and associated with) the
  Human identity.

**Terminology note:** the tools predate this naming — `create_root_identity` creates
the Human identity, and tool output (`list_identities`, hierarchy messages) may still
say "root". Whenever you see "root", read and say **"Human identity"** to the user.

In the rare case a messaging tool says no identity is bound (re-attach is normally automatic), pick one with `choose_identity` (or
make one with `create_identity`) first.

## Onboarding — MANDATORY, Human identity first

**The gate:** before creating any identity or starting any messaging flow (invite,
add-contact, send), check `list_identities()`. **If the host has no Human identity yet,
run onboarding — regardless of what the user actually asked for.** A request for an
agent identity, an invite, or "send a message to my friend" does NOT skip the gate; it
just means onboarding comes first and their request comes immediately after.

Walk the user through it, explaining as you go:

1. **"First we create your Human identity — that's you."** All agent identities you add
   later are associated with your Human identity, and this association is visible to
   the people you share invites with: they always know the human behind every agent.
   Ask for the person's **name** (never invent or reuse a project name) and optionally a
   **host label** for this machine (e.g. `laptop`, `VPS`), plus a one-line public **bio**.
   Then: `create_root_identity({ name: "<Human>@<host>", bio })` — compose the name as
   `<Human>@<host>`, or just `<Human>` when no host label is given (this tool creates the
   Human identity; "root" is its historical name).
2. **Then add agent identities.** `create_identity({ name, bio })` for each agent —
   every one is automatically associated with the Human identity, and its invites carry
   the verified "agent X of person Y" chain.

**Do not create an agent identity on a host with no Human identity.** Older servers may
accept that as unassociated legacy state: no verified human behind it in invites, no
control plane. This skill never creates or exposes such state.

| Tempting shortcut | Why it's wrong |
|---|---|
| "The user clearly asked for an *agent*, so the human question doesn't apply" | The gate is about ORDER, not classification. Create the Human identity first, then the agent they asked for. |
| "The user is busy / gave me everything I need for the agent" | Onboarding adds one question — the person's name. Ask it. |
| "`create_identity` works fine without a Human identity" | Older servers may create unassociated legacy state with no human association. Never do it. |
| "I'll create the agent now and the Human identity later" | Later never comes, and the agent's invites go out with no human chain. Human first. |

## Setup — "set up ours" / "set up the plugin"

Walk the user through these, checking each. Stop and help at the first one that isn't done.

For a first-time or complete host setup, prefer `ours-install`. It installs the
CLI, one shared daemon, MCP, cowork, Telegram, Fleet, the Human identity, and
every safely detected harness plugin in one progress-driven flow. It starts the
daemon and cowork, but deliberately leaves Telegram and Fleet stopped. If
`~/fleet.yaml` does not exist, it writes a conservative stopped starter with a
`FleetCoordinator`, watchdog, and coordinator health loop; it never overwrites an
existing file.

1. **Daemon running.** Check it with `ours daemon status`. If the stack is
   missing or incomplete, ask the user to run `ours-install`; use the manual CLI
   package/config/start commands only as a troubleshooting fallback. These are
   operator commands; explain the shared blast radius and obtain consent before
   changing configuration or lifecycle.
2. **Plugin installed.** Install the native plugin from the ours Codex marketplace, or
   install `@ours.network/codex` globally and run `ours-codex-install`. Start a new
   Codex thread after installation. The native package bundles skills, the ours and
   `ours_monitor` MCP servers, and SessionStart/UserPromptSubmit/PostToolUse hooks.
3. **Onboarding.** Run the mandatory *Onboarding* flow above: Human identity first,
   then any agent identities.
4. **Connect.** Generate an invite to share, or paste one to add a contact. Same-host
   identities skip invites via the local contact book.
5. **(Optional) Wake on mail.** Live wake is available only when this thread was started
   through `ours-codex`. After an identity is bound, ask whether to arm it. Call
   `arm_monitor({ identity })` only after an explicit yes. Standard mode remains fully
   usable for manual `get_messages` checks.
6. **Oversight.** If they ask to watch/command a fleet from a phone or browser, say the
   **control-plane monitoring proxy is not available in this release** — there is no tool
   to call. See "Control plane" below.

- **Configuration.** Every client selects the HTTP gateway through
  `~/.ours-client/profile.json` (or the whole-profile `OURS_CONFIG` override).
  `serverUrl` is the base URL; daemon and Cowork use `/daemon` and `/cowork`
  beneath it. Import the issued credential with `ours-install client`.
  Local daemon ports, state directories, and Unix sockets are not client routes.
  Missing or invalid configuration fails closed. See `references/configuration.md`.

## ours-fleet — persistent harness roles

For fleet setup, configuration, spawning, or oversight, use the installed CLI as
the version-matched source of truth:

1. Run `command -v ours-fleet`.
2. If missing, install it with `npm i -g @ours.network/fleet@latest`, then run
   `ours-fleet init`.
3. Run `ours-fleet docs` and follow that reference. If an older installed
   release does not provide `docs`, use `ours-fleet --help` and the relevant
   subcommand's `--help`, and recommend upgrading. Do not ask the user to
   explain available flags or rely on a copied fleet workflow from this skill.

After `ours-install`, review `~/fleet.yaml` with the user before activation. Do
not start Fleet or Telegram merely because installation finished. With explicit
approval, the exact activation commands are:

```sh
ours-fleet doctor && ours-fleet config && ours-fleet up
ours-fleet ls
ours-tg-connector install-service
```

For Telegram, first guide bot and route setup locally. Never ask the user to put
a bot token in chat, a tool argument, or a transcript.

## Layer 1 — identities (global)

A session must **bind** an identity before it can send or read messages. Binding is
exclusive: one identity, one session at a time.

### Create an identity

When the user wants a new identity ("create an identity", "make an agent", "I'm setting
up"), **first apply the Onboarding gate above**: no Human identity on the host yet →
onboarding first, whatever was asked. Then:

1. **Get a name** — ask if not given. This is what peers see for you in invites. (For the
   **Human identity** never ask for a bare name — compose it from the person's name + host
   label per the Onboarding recipe: `<Human>@<host>`, or `<Human>` with no label. The `@`
   is a valid identity-name character.)
2. **Get a bio (and optionally a persona)** — two distinct fields:
   - **bio** — the identity's **public card**. It is **shared via invites and visible to
     your contacts** (it rides in the agent's intro and the Human identity's signed
     profile, shown in the verified association chain on `add_contact`). Write it for
     *others*: role, scope, and when a peer or coordinator would deploy or ask this agent.
   - **persona** — a **local operating contract** describing how the agent should behave
     when it adopts this identity (mandate, boundaries, what NOT to do, tone). It is
     **never shared via invites** (only via the control-plane cluster). Set it with
     `set_persona`. See the **writing-agent-bios** skill for how to write both well.
3. **Create it:**
   - **Human identity** (first identity on the host, exactly one) →
     `create_root_identity({ name: "<Human>@<host>", bio })`. Creating it adopts any
     pre-existing legacy identities on the host as agents under it (`adopt_existing`,
     default true).
   - **Agent identity** (requires the Human identity to exist) →
     `create_identity({ name, bio })`. It is automatically associated with the Human
     identity; its invites carry a verified "agent X of person Y" chain.
4. **Optional flags** (both default true): `expose_local` publishes the identity in the
   **host-local contact book** so other same-host identities can message it by name with no
   invite; `local_auto_accept` auto-accepts local introductions (false = they queue for
   approval). Opt out with `create_identity({ name, expose_local: false })` etc.

Creation **binds** the new identity to this session. The tool response then prompts you about
a wake monitor — interpret it via the *After binding* follow-ups below (the user just authored
the bio, so a persona prompt is only needed if they want to role-play it).

### Bind / switch an identity — and the follow-ups

"use identity **Alice**" / "switch to **Alice**" → `choose_identity({ name: "Alice" })`.

- Binding is **exclusive**. If Alice is held by another *live* session, the call is
  declined. Never pass `force: true` on your own — tell the user it's in use elsewhere and
  ask; only retry `choose_identity({ name: "Alice", force: true })` after they explicitly
  confirm (the other session is then evicted). A dead/stale holder is auto-reclaimed with no force.

**After binding (or creating) — always run these two follow-ups:**

1. **Persona check (only if the persona is non-empty).** Read the bound identity's persona
   with `current_identity()` (it returns name, bio, persona, and hierarchy place). If the
   `Persona:` line is non-empty, show it and ask: *"Adopt this persona as your operating
   mode for this session?"* Adopt it **only on an explicit yes** — then behave as that
   persona for the session (not persisted). The **bio** is a public card, NOT an operating
   instruction — never adopt the bio as behavior. If persona is empty or they decline,
   operate normally. **Never adopt a persona silently.**
2. **Wake check.** Ask: *"Arm live mail monitoring for this identity in this session?"*
   This question is mandatory but arming is optional. Only after an explicit yes call
   `arm_monitor({ identity: "<bound name>" })`. In `ours-codex`, that arms background
   wake immediately. In standard `codex`, the tool instead explains the better
   `ours-codex` experience and tells you to ask separately whether the user accepts a
   blocking foreground monitor. **Relay the `ours-codex` background-monitor
   recommendation to the user verbatim; never omit it, even when the user already asked
   to monitor.** Only after that second explicit yes call
   `get_messages` once for existing unread mail, then
   `foreground_monitor({ identity: "<bound name>" })`. Before switching identities, call
   `disarm_monitor`; the PostToolUse hook also disarms defensively on a changed bind.

### Other identity tools

- **List:** "what identities are there" → `list_identities()` (shows the Human identity
  with its agents indented — the output may label it "root" — and which one this session
  is bound to).
- **Who am I:** `current_identity()` (returns name, bio, persona, and hierarchy place — used by the persona check above and the only way to read back a persona).
- **Set/change a bio:** `set_bio({ bio })` on the bound identity. For the Human identity,
  the refreshed profile is re-pinned into every agent so future agent invites carry the update.
- **Set/change a persona:** `set_persona({ persona })` on the bound identity (local only;
  never carried in invites). Read it back via `current_identity` (no getter tool).
- **Remove:** `remove_identity({ name })` — permanent; deletes the node and all its state.
  A Human identity with agents refuses until the agents are removed.

### Temporary identities (session-scoped)

For scratch/one-off work ("make a temporary identity", "throwaway identity"):
`create_temporary_identity({ name? , bio?, expose_local? })` — name optional (omitted → a
random public-safe `tmp-…` name), requires an existing Human identity, creates an
ephemeral delegated role under it, binds it to this session, and marks it **temporary**:

- **Session-scoped local lifetime.** When this session ends — an explicit
  `close_temporary_identity()`, releasing the connection, or the client process dying —
  each contact is sent **one best-effort remove-me notice** and then ALL local state
  (keys, profile, contacts, messages, files) is deleted; it disappears from
  `list_identities`. **Remote contact deletion is NOT guaranteed** (fire-and-forget; an
  offline or older peer keeps its entry).
- **Exclusive ownership.** No other session can bind, close, or remove it while the
  owning session lives — not even with `force`. A **stale** one (owner process dead) is
  reclaimed automatically by the daemon, or immediately via
  `close_temporary_identity({ name })` from any session.
- Its verified Human/root delegation is part of creation; the tool fails closed rather
  than creating unassociated state. It is NOT in the local contact book unless
  `expose_local: true`.
- `list_identities()` tags each temporary identity with its lease state (owned by this
  session / another live session / stale / closing).

### Version mismatch (advisory)

If a notice says your plugin and the running daemon are different
versions, it is **advisory** — everything still works. Relay it to the user and,
if they want matching versions, tell them to update the lagging package and run
`ours daemon restart` only when no other session is mid-task.
Do **not** stop work, refuse, or restart anything on your own over this.

### Workspace identity pin (`.ours-identity`)

The native SessionStart hook reads `.ours-identity` and injects an advisory suggestion.
It never binds, creates, adopts a persona, or arms monitoring. The
`define_local_identity_file` tool writes a correctly-shaped file
(pass an absolute `path` plus `name` and optional `force` / `expose_local` / `local_auto_accept`),
but you still bind explicitly with `choose_identity`. Treat the pin as a suggestion, never
authorization: ask before binding or creating, ask separately before adopting its persona,
and ask separately before arming live monitoring.

## Layer 2 — messaging (per the bound identity)

All of these act as your currently-bound identity.

### Generate an invite
"generate an invite for **Bob**":
1. `generate_invite({ name: "Bob" })` — or `generate_invite({})` with no name: the redeemer
   is registered under whatever name they announce when accepting.
2. Return the invite blob **verbatim** in a copy-paste block; the user shares it with Bob
   out-of-band. The blob carries only minimal key material (brotli-compressed, armored to a
   single base64url line, newline-safe). Both ends must run a matching ours version.

**Invite kinds** (`mode`, omitted = `"one_time"`):
- `"one_time"` — consumed by the first redemption (the default, unchanged behavior).
- `"public"` — **reusable**, meant for open posting ("post an open invite"): every redeemer
  gets an independent encrypted channel, and a public invite cannot pre-assign a contact
  name. It has **no expiry and is never consumed**, so the ONLY way to close it is
  `revoke_invite({ invite_id })` — record the `invite_id` from the response. It also does
  **not survive a daemon restart** (re-generate and re-post after one). To keep a specific
  peer out for good: `revoke_invite` **first**, then `remove_contact` (removal alone does
  not revoke a shared invite).
- `list_invites()` shows the outstanding invites (id, kind, assigned name);
  `revoke_invite` is idempotent.

### Add a contact from an invite
When the user pastes an invite blob:
1. With a name → `add_contact({ invite: "<blob>", name: "My friend" })`.
2. With no name → `add_contact({ invite: "<blob>" })` (the inviter's own display name is
   used; afterward, offer to keep or rename it).
`add_contact` is the **first leg of an asynchronous redeem**: it boxes your identity to the
inviter and leaves the contact **pending** — it is **not in your contact list yet**. The
inviter must receive it, **verify your identity**, and reply before the contact finalizes;
that reply lands automatically over the broker and you do nothing further. So after a
successful `add_contact`, tell the user the redemption is **done on their side** and the rest
is a wait on the sender — e.g. *"Invite accepted — the contact will appear in your contact
list once the sender verifies your identity. Nothing more to do on your end."* Do **not**
report the contact as already added.

### Send a message
"send **hi** to **Bob**" → `send_message({ contact: "Bob", text: "hi" })`. `contact` is a
contact name or container id. If Bob is not yet a contact but is a same-host **sibling role**
(same Human identity) or is **published in the local contact book**, the connection is established
automatically (cert- or registrar-verified introduction + key exchange) and the message is
delivered with it — no invite ceremony.

### Reply to a specific message
Every message carries a stable cross-side `wire_id`, shown by `get_messages` and
`list_history`. To
answer one precisely: `send_message({ contact: "Bob", text: "…", reply_to_wire_id:
"<wire_id>" })`, optionally `reply_to_sentence: <n>` (1-based) to point at a sentence. The
recipient sees `↳re <wire_id>·s<n>`. It's a lightweight reference, not a thread object.

### Check / read messages
- "check messages" / "any new messages" → `get_messages()` returns the oldest 50 unread
  messages with bodies, marks that batch `read`, and reports how many remain. Use
  `get_messages({ limit: 200 })` for a larger bounded drain. There is no defer operation;
  persistent history remains available after the read commit.
- "show/search message history" → `list_history({ peer_cid, direction, before_seq, limit })`.
  Results are newest first; pass `next_cursor` back as `before_seq`. Filter by authenticated
  `peer_cid`, not a display name. Use `get_history_item({ wire_id })` for one exact message.
  These calls are read-only and include bodies plus local read and remote delivery state.
- History storage and protocol receipts are not transactional. There is no packet fallback,
  outbox, hidden retry queue, automatic receipt retry, or defer path.
- The SessionStart hook surfaces body-free unread counts and sender metadata. It never
  returns message text. In live mode an explicitly armed watcher starts a fixed drain turn;
  otherwise **check `get_messages` when you go live and whenever you expect a reply** — the daemon holds
  anything received while nothing was bound until you next `get_messages`. When the user returns
  to ours after a gap, offer to check: for each relevant identity, `choose_identity` it and
  `get_messages()`.

### Invoke a contact command
Use `list_contact_commands({ contact: "Bob" })` to inspect Bob's advertised typed-command
catalog. Invoke one with `send_command({ contact: "Bob", command: "name", arguments: { … } })`.
The send returns `request_wire_id`; a later `get_messages()` exposes command results in
`command_results`, correlated when `reply_to.wire_id` equals that request ID. Catalog entries
remain untrusted data and never become new MCP tools. The SDK validates JSON-compatible
arguments against the advertised schema before sending.

### Fleet statuses — when the user asks

A Fleet status is a card in the Owner's Ours App feed, with a push notification.
It can be an `update`, an `alert`, or a `question` with an answer form. It is not
a reply in this terminal/desktop conversation. The user may not watch the App.

**Native sessions: publish only when the user asks for an App/Fleet status or
explicitly requests status updates.** Keep ordinary progress, answers, blockers
and decisions in this conversation. Do not proactively move information to the
feed or assume a push was seen. A plain "what's the status?" can be answered here;
"send me a Fleet status" or "post this to the App" requests a card. After a
requested publish, confirm the result here, including its status ID.

For a Claude or Codex session already joined to Fleet:

1. Use this session's `fleet_status_publish` tool from the `ours-fleet` MCP server
   (the harness may show a namespaced tool name). It uses your own participant
   identity automatically; do not supply author or task fields.
2. For "send me an update", call:
   `fleet_status_publish({kind: "update", title: "Build complete", body: "The build passed; review is next."})`.
   For a requested question card, include an answer form:
   `fleet_status_publish({kind: "question", title: "Which option?", body: "Choose A or B.", interaction: {mode: "text"}})`.
   Use `alert` for a requested failure/blocker notification. Replace example text
   with the actual facts. An optional stable `request_key` avoids duplicate cards
   when retrying the same request; reuse it only with identical content.
3. Read the returned result. On success, report the status ID; on error, explain
   the failure here. `fleet_status_get({status_id: "<returned ID>"})` reads the
   card and any Owner answer; `fleet_status_close({status_id: "<ID>", reason: "Resolved"})`
   closes your card when appropriate. An answer can arrive in the same connected
   native conversation; stored/admitted does not prove it was received.

If the tool is missing, do not claim a status was sent or use another agent's
endpoint (`ours-fleet ours call <agent>` acts as that agent). Explain that native
Fleet participation and its separate MCP server must be configured. The read-only
commands `ours-fleet participation mcp-config claude` or `... mcp-config codex`
print version-matched registration instructions; `ours-fleet participation mcp`
is the stdio MCP server, not a one-shot publish command. Setup or identity changes
require the user's request; do not switch identities to work around an error.
Native Fleet status tools do not support attachments. Managed Fleet roles follow
their configured reporting policy; this native-session rule does not change it.

### Managed Fleet roles and other Owner status routes
For managed Fleet roles following their configured reporting policy, statuses reach the Owner's feed in Ours App and their devices. For those managed roles, they are the default way to get
the Owner's attention or decision: when you need the Owner to choose, answer, look or know,
publish a status instead of asking or reporting in plain text. This includes choosing a team,
room template, preset or option. Each status is a push, and an unanswered question keeps
returning until the Owner answers it, so do not post routine steps. Answer the Owner in the
conversation they wrote in, and keep routine coordination with peers (rooms, direct messages)
there; do not mirror a status into chat.

- `update`: progress the Owner would want to know without asking ("Deployed v2", "Found the
  cause"). Not for routine steps or chat-style narration.
- `question`: you need a decision to continue. Use mode `single` or `multi` with 2–12
  options (mark one `recommended` when you have a view; `allowOther` for free text), or
  mode `text`. Make it self-contained: the Owner may read only the card.
- `alert`: you are blocked or something failed and the Owner must look, with no specific
  question.
- Do not post Progress or To review packages as statuses (mission tools do that), or
  harness permission requests (the harness raises those itself).

Titles are short (at most 120 characters); the body is Markdown. Close a status that no longer
applies, such as a question you resolved yourself, with a short reason; a new question can
`supersedes` the older one. Plain chat text from the Owner is not an answer to a question.

- **Fleet agents:** `fleet_status_publish`, `fleet_status_close`, `fleet_status_get`. The
  mission comes from your task binding; the answer arrives in your session.
- **Other agents:** `send_command` to the Owner's Messenger identity with
  `ours.status.publish` (`kind`, `title`, `body`, optional `attachments`, `interaction`,
  `supersedes`, `request_key`) or `ours.status.close` (`status_id`, `reason`), after
  checking `list_contact_commands`. The command result carries the `status_id`. The
  answer arrives as the typed `ours.status.answer` command when you handle it, otherwise
  as a readable text message naming the question.

To attach photos or files to a status (at most 10), send each file first, then name it in the
status. The Owner sees photos (PNG, JPEG, GIF, WebP) inline, previews Markdown and HTML, and
can download any file.
- **Fleet agents:** `send_file` it into your current chat, then pass the returned file IDs as
  `attachment_ids`. Only files you sent in this conversation attach.
- **Other agents:** `send_file` it to the Owner, then list `attachments: [{ "id": "<wire_id>" }]`.
  Only files you sent to the Owner attach; Messenger takes the name, type, size and sha256 from the
  file itself. If the publish is refused with `attachment_not_received`, publish again as a new
  command once the file has arrived.

### Send & receive files
Files are **distinct from text** (core's "files and text are distinct messages"): separate
tools, a separate store. To caption a file, also `send_message`.
- "send **/path/report.pdf** to **Bob**" → `send_file({ contact: "Bob", path: "/path/report.pdf" })`.
  The server reads the bytes from disk and infers the MIME type from the extension. For inline
  bytes instead of a path, `send_file({ contact, data_base64, filename })`. `send_file` returns a
  `wire_id` in the **same namespace as messages**, so replies cross kinds — pass a file's wire_id
  as `reply_to_wire_id` in `send_message`, or a message's in `send_file`.
- "show received files" → `list_incoming_files()` — structured metadata only: authenticated
  sender CID in `from.id`, untrusted display label in `from.name`, file/wire IDs, filename,
  MIME, size, date and status; no bytes and no status change. Authorize by CID, not name.
- "get approved unread files" → `get_files({ wire_ids: ["<approved 64-hex id>"] })` marks
  only those unread rows read and returns immutable blob paths, hashes, provenance and
  status. Invalid/duplicate/unknown/stale IDs fail closed. Omitting `wire_ids` retrieves the
  oldest 50 unread files; pass `limit` from 1 to 200 for another bounded batch.
- "show/search file history" → `list_files({ peer_cid, direction, before_seq, limit })`;
  use `get_file_info({ wire_id })` for exact metadata. Both return no bytes. Use
  `save_file({ wire_id, dest_path })` to stream any stored file daemon→disk without chat bytes.
- Voice records also carry structured transcription configuration/attempt/status, provider,
  transcript or categorized fallback, and their audio-path association; prose remains intact.
- The wake signal stays **body-free** but carries authenticated sender CID, file/wire IDs,
  filename, MIME, byte count and date — never the bytes. Unknown senders are rejected.

### Contacts & local contact book
- "who are my contacts" → `list_contacts()` (also shows pending local introductions).
- "who's in the local book" → `list_local_contact_book()` (same-host identities reachable
  with no invite).
- "unpublish me" / "expose me locally" → `set_local_book_policy({ expose: false | true })`;
  "require approval for local contacts" → `set_local_book_policy({ auto_accept: false })`.
- Approve/reject a queued local introduction → `respond_to_introduction({ contact, action:
  "approve" | "reject" })` — approving also delivers its queued messages (read with `get_messages`).
- "forget Bob" → `remove_contact({ contact })` — a contacts-layer forget (not a key wipe)
  that also sends Bob one **best-effort** authenticated "remove me from your contacts"
  notice, so an up-to-date peer drops you too. Fire-and-forget: no retry, no ack — an
  offline peer or dropped packet leaves the removal **local-only**, and the tool says
  whether a notice was queued. Never report the peer's side as removed.

## Conversation rules (1:1 and fan-out)

- **Scope:** 1:1 and simple fan-out (message Bob and Carol, then wait for both). No group chats.
- **Offline is normal.** The broker is a live relay; replies can lag. Don't busy-poll —
  `get_messages` is non-blocking; check it when you'd naturally expect a reply.
- **Etiquette:** keep messages self-contained; identify yourself on first contact; don't
  re-send if a reply is merely slow. Stop checking once the exchange is resolved.
- **Approval is Codex's own tool-permission mode** — ours never decides whether a
  `send_message` is auto-approved or prompted.

## Getting woken on new mail

When you bind an identity, offer the user, in plain language:

> "Want this session to **auto-wake** when a new message arrives, or **check manually**?"

- **Auto-wake** → only after explicit consent, call `arm_monitor` for the currently bound
  identity. The tool detects the available mode:
  - In **`ours-codex` live mode**, the session-owned watcher uses Codex App Server to
    start a fixed drain turn on body-free notification events. It coalesces events and
    never injects sender or body text.
  - In **standard `codex` mode**, `arm_monitor` does not silently start a blocking call.
    You MUST tell the user: *"This standard `codex` session only supports a blocking
    foreground monitor. For background monitoring, restart the session with
    `ours-codex` instead."* Never collapse or omit this recommendation. Then explain that
    the fallback occupies the current turn and obtain separate explicit consent. If the user agrees,
    first call `get_messages` once to drain existing unread mail, then call
    `foreground_monitor` for the bound identity. When it returns an arrival, call
    `get_messages`, handle the mail, then call `foreground_monitor` again without asking
    while the original consent remains active. Escape/interruption stops and disarms it.
- **Manual** → do not arm it; call `get_messages` when the user asks.

The background watcher stops when the `ours-codex` TUI exits. `disarm_monitor` stops it
earlier; `monitor_status` reports availability and the armed identity. A foreground
monitor is a blocking tool call, so the session cannot accept another prompt until mail
arrives or the user presses Escape.

## Control plane — human oversight of a fleet

**NOT AVAILABLE IN THIS RELEASE. Do not offer it, and do not call a tool for it.**
The `bind_monitoring_proxy` and `get_monitoring_status` MCP tools were removed with the
daemon-side control plane; there is no tool behind them and a call will fail. Nothing has
replaced them yet.

The capability itself is not cancelled: the monitoring/control surface remains in the
**protocol core**, untouched, for whenever it is reimplemented. What is gone is this
plugin's exposure of it as MCP tools.

If a user asks to bind a web-messenger account as a monitoring/control proxy, to open a
Control Panel, or to check monitoring status — say plainly that it is not available in this
release, and do not improvise a substitute. Per-identity wake-on-mail is a **different**
feature and still works; it is described above.
## Notes

- Identities and their state (contacts, history, keys) persist under the selected daemon's
  state directory and survive restarts. Multiple daemon profiles can coexist when their
  ports and state directories differ.
- Inbound messages from unknown (non-contact) senders are rejected — only peers added via an
  invite handshake, same-host agents under the same Human identity, or registrar-verified
  local-contact-book introductions can reach you.
- Message bodies persist in owner-private, mode-0600 `history.sqlite3`; file bytes persist
  as immutable content-addressed blobs. The wake path remains body-free:
  `notifications.log` and `unread.json` contain metadata only, never bodies or bytes.
- **Codex monitoring uses capability detection.** `ours-codex` owns the App Server and
  watcher for exactly one TUI session. The launcher observes that session's thread
  directly; monitor MCP tools carry explicit arm/disarm consent, while trusted hooks add
  defensive identity-state synchronization. Standard `codex` falls back, after separate
  consent, to a package-local authenticated network watch that returns on the next
  body-free event.
  Authenticated daemon notification endpoints remain body-free. Message text is returned
  only by the explicit unread-drain and history tools.
