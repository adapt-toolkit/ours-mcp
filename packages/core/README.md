# @ours.network/mcp

The agent-facing MCP adapter for the shared ours daemon.

`ours-mcp` does not contain, start, configure, or install a daemon. Install
`@ours.network/daemon`, configure it with `ours-daemon config setup`, and start the
single shared service with `ours-daemon start` (or `ours-daemon install-service`).

## MCP configuration

```json
{
  "mcpServers": {
    "ours": {
      "command": "ours-mcp",
      "args": ["proxy"]
    }
  }
}
```

`proxy` attaches through `@ours.network/sdk@3.7.0`. It uses the SDK's coherent
daemon selection (`OURS_CONFIG`, or matching `OURS_PORT` and `OURS_STATE_DIR`)
and verifies `/state-dir` before credentials are sent. An unavailable daemon is
reported with install/start guidance; it is never started inside the MCP process.

Legacy daemon variables such as `OURS_AUTOSTART`, `OURS_TRANSPORT`, and
`OURS_UNIT_DIR` are rejected. Named `--application` selections are also rejected;
use the SDK daemon selection variables instead.

The plugins include `@ours.network/mcp` and launch its local stdio server.
Tools call the selected daemon through `@ours.network/sdk` using the existing
authenticated HTTP API. The profile contains `endpoint`, `expectedInstanceId`,
and `credentialPath`; the endpoint can be localhost or a remote origin.
No remote MCP endpoint is used. The daemon does not need the MCP package.

Local file paths are interpreted by the local MCP process: `send_file` uploads
local bytes through the SDK, `save_file` downloads to local disk, and
`define_local_identity_file` writes the local workspace file. Native session
records and application identity visibility remain on the client host.

Host-client helpers select explicit `OURS_CONFIG` first, otherwise the private
`~/.ours-client/profile.json` when present, otherwise their existing unmanaged
configuration. The managed file contains the same
`endpoint`/`expectedInstanceId`/`credentialPath` tuple; an invalid or unreadable
managed profile is an error, never a fallback to a local daemon. This selection
also applies to the helpers bundled in Codex and Claude. It does not change the
SDK daemon configuration default or application/native-session state.

When a complete external host profile is selected, the stdio server
starts without allocating an owner. Its first tool call selects the native
logical session from Codex request `_meta.threadId`, or from the existing
`CLAUDE_CODE_SESSION_ID` fallback when that value identifies the Claude
session. Initialization and tool discovery do not need owner metadata. The
connector stores a random owner UUID in private recovery metadata below the
ours-mcp config directory and recovers that owner after an MCP process recycle.
Different native session selectors keep separate clients, bindings and arrival
watches. An unbound Claude session gets a kept agent identity on first tool
use. The daemon maps it to the native UUID, Claude profile and Ours instance.
An explicit identity seed or existing binding is honored. Closing stdio closes
transport/watch resources while retaining the logical owner for recovery.

The existing `session-end` hook command reads `session_id` from its JSON stdin.
For a host profile it persists that owner's exact terminal intent before asking
the daemon to release the lease, and records the end only after the release is
acknowledged. A pending release is retried before any successor owner can be
allocated. A different Claude activation can acquire a fresh owner and recover
the same kept identity and correspondence. A delayed hook or tool call from the
ended activation cannot retire or reopen its successor. Explicit temporary
identities are still cleaned up by release of their exact owner.
Claude tool admission and SessionEnd require a Fleet-issued activation ID
or a provable Linux Claude process incarnation. An ordinary Claude process
whose ancestry cannot be verified has no native MCP owner or end authority.
If the terminal hook is disabled or never delivered, no terminal cleanup is
claimed: ordinary MCP recycle and resume recover the existing owner, and its
protected resources remain available.

## Shared identity discovery and client bookkeeping

The daemon hosts all identities. `list_identities` returns the complete selected
daemon inventory, including Fleet-managed agents, terminal agents and application
actors such as Cowork and Telegram. MCP-created identities have type `agent` and
use the default Principal unless another Principal is explicitly selected.
Agents in the same Principal can message each other by name without invites.
Every identity has a permanent address, `<agent ID>@<principal CID>`; its name is a
label that can change. Tools that take a contact have two separate inputs,
`contact` (a name) and `address`, and need exactly one.
Neither discovery nor messaging changes another session's binding or ownership.

ours-mcp separately tracks the identities used by this client for notification
bookkeeping, by agent ID, so a rename changes nothing here. Fresh bookkeeping starts empty, but existing daemon identities are
still discoverable. Creating an identity or successfully calling `choose_identity`
records it; closing or removing one deletes its bookkeeping entry.

The file defaults to `~/.ours-mcp/config.json` and can be overridden for tests
with `OURS_MCP_CONFIG`. Its versioned shape is:

```json
{
  "version": 1,
  "daemons": {
    "/absolute/daemon/state-dir": {
      "identities": ["7c1e0a94d2b84f6e9a3355b0c8d1f27e"]
    }
  }
}
```

This list is client bookkeeping, not a discovery or authorization boundary.
`choose_identity` still checks the daemon's binding rules and records the identity
on success. A failed bookkeeping write is logged and never undoes the daemon
operation. The
list neither creates identities of type `application` nor selects a Principal.

## Compatibility CLI

Former ours-mcp lifecycle entry points remain compatibility aliases that
delegate argv, stdio, and exit status to `ours-daemon`. The `ours-daemon` executable
must be on `PATH`, or its exact path may be provided through `OURS_DAEMON_CLI`. No
command falls back to an embedded daemon.

`ours-mcp watch [identity]` streams inbound JSON Lines with the identity's name
and `agent_id`. The name selects the identity at the start; a later rename does
not stop the watch. With no identity argument,
only live identities in the selected daemon's ours-mcp application list are
watched.

## Message and file history

The daemon stores application payloads outside the protocol packet: message bodies
in an owner-private per-identity SQLite database and file bytes in immutable
content-addressed blobs. `get_messages` and `get_files` consume bounded unread
batches and mark them read. `list_history` / `get_history_item` and `list_files` /
`get_file_info` provide persistent read-only history with authenticated-peer,
direction, and cursor filters. `save_file` streams a stored blob to a caller-owned
path without placing bytes in MCP content.

This storage epoch is a breaking reset with no migration or fallback. A daemon
that finds old packet state refuses startup without changing it. Operators may
back it up and must remove it themselves before starting clean; installers never
delete identity state implicitly.

The SDK dependency is pinned to an exact published version in `package.json`.
Native integration tests use `@ours.network/daemon` as a development dependency. Production MCP installs do not include a daemon; operators install
and manage `ours-daemon` separately.

## Typed commands

`list_contact_commands` returns a contact's advertised command catalog as data.
`send_command` accepts arbitrary JSON-compatible arguments, delegates advertised-schema
validation and transport to the SDK, and returns the request wire ID. Later
`get_messages` calls expose `command_results` (correlated by `reply_to.wire_id`) and
`commands_handled` alongside ordinary unread messages. The connector never turns a
remote catalog into dynamically registered MCP tools and does not advertise commands
of its own.

## Development

```sh
npm install
npm run build --workspace @ours.network/mcp
npm run typecheck --workspace @ours.network/mcp
npm test --workspace @ours.network/mcp
```

### External-profile verification

The existing host-profile checks are part of `npm test`. Build the core package
and prepare the selected SDK/CLI artifacts first. For the daemon-backed native
selector, proxy-recycle, SessionEnd and token-refresh checks, run from this package:

```sh
OURS_TEST_DAEMON_CLI=/absolute/path/to/selected/cli/dist/cli.js npm run test:external-profile
```

Use an isolated Docker environment and test-owned state. These tests do not log
in to Codex/Claude and do not replace actual native harness acceptance.

### Container entrypoint

The packaged `dist/container.js` entrypoint is used only when a host integration
explicitly selects a Compose profile. It preserves daemon/profile validation,
application visibility, file transfer and notification operations. Standard
`ours-mcp proxy` and host-only installations do not require Docker. The entrypoint
uses the daemon state directory (`OURS_STATE_DIR`, default `/var/lib/ours`) and its
private `.mcp` profile; it is an internal launcher interface, not an additional
service or a replacement for normal host startup.

### Remote clients over HTTPS

A client may select an `https://` origin backed by a TLS reverse proxy. Keep the
daemon listener private and configure the proxy separately with a certificate
trusted by the client and matching the hostname. Node uses its normal trust
store; a private CA may be supplied through `NODE_EXTRA_CA_CERTS` before starting
the client. Certificate verification must remain enabled.

The existing issued client credential works over either transport; changing the
URL scheme does not require a new credential. Keep the server's master on the
server. Forward `x-ours-api-token` and the `x-ours-*` session headers unchanged,
and support streamed request/response bodies and long polling. Client requests
refuse redirects, including HTTPS-to-HTTP redirects: configure the final HTTPS
origin directly. UUID/capability checks still precede credential-bearing calls.

This adds client HTTPS support, not an HTTPS daemon listener, certificate
provisioning or automatic reverse-proxy configuration. Existing local HTTP and
SSH-tunnel profiles continue to work.


### Fleet-managed current-chat file delivery

`createManagedOursMcpServer` accepts an optional `currentChatFile` callback.
The trusted host can also provide `currentChatFileDirectory` to advertise its
configured export folder and the 20 MiB limit in the tool description.
With this opt-in, the existing strict `send_file` schema makes both `contact`
and `address` optional: only the absence of both routes a path-based send to the callback. A supplied
recipient retains ordinary Ours transport; invalid/unknown fields fail before
admission or file I/O. Chat sending rejects inline bytes and Ours reply fields.
Without the callback, standalone and managed servers still require a recipient.
The exported `MANAGED_FILE_DELIVERY_VERSION = 1` lets Fleet reject incompatible
installed packages. The callback runs within the existing managed lifecycle
admission and receives the standard MCP cancellation signal. One callback call
makes one delivery attempt; the adapter provides no retry/deduplication/recovery.
