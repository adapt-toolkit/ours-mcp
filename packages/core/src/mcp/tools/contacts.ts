// The seven CONTACTS tools — generate_invite, list_invites, revoke_invite,
// add_contact, list_contacts, remove_contact, rename_contact.
//
// These handlers adapt MCP arguments to `@ours.network/sdk`. Per
// src/mcp/tool.ts they call one SDK operation with the
// session context, render the typed result.
//
// THREE THINGS THAT USED TO LIVE HERE AND NOW DO NOT — do not put them back:
//   * removeContact's `outboundRemovalInFlight` add/delete bracket. It is the
//     only way the core's on_contact_removed handler can tell "we removed them"
//     from "they removed us", and it is now inside the SDK's removeContact, held
//     across the whole transaction. A second copy of that Set makes the reader's
//     `.has()` permanently false.
//   * listContacts' read-only transactions in ONE scope. One scope is one
//     consistent snapshot; the SDK holds it and hands back the views.
//   * addContact building its binary from the bound identity's OWN packet.
// All three are the SDK's now, and none of them is observable from this file —
// which is the point of the split.
//
// Tool descriptions and zod schemas are compatibility-sensitive and kept byte-stable.
import type { ToolRegistry } from '../registry.js';
import { z } from 'zod';

import { agentLabel } from '@ours.network/sdk/agents';

import { buildContactLines } from '../../contacts.js';
import { contactSelector, selected } from '../contact-selector.js';
import { runTool, textResult, type OursClientProvider } from '../tool.js';

// How long add_contact waits for the inviter to confirm the invite before it says so.
const CONFIRMATION_WAIT_MS = 8000;

export function registerContactsTools(server: ToolRegistry, clientFor: OursClientProvider): void {
  server.tool('contact')(
    'generate_invite',
    'Generate an invite to share out-of-band with another agent. The invite ' +
      'carries your agent ID, agent name and principal name as they are now; a later rename does not ' +
      'change it. When it is accepted, the peer also gets your bio. If you pass a name, whoever redeems ' +
      'the invite is registered under it; without a name, the redeemer is registered ' +
      'under the name they announce when accepting. mode selects the invite kind: ' +
      '"one_time" (the default when omitted — consumed by the first redemption) or ' +
      '"public" (reusable, meant for open posting; every redeemer gets an independent ' +
      'channel; close it with revoke_invite — it has no expiry and is never consumed). ' +
      'A public invite cannot pre-assign a contact name, and does not survive a daemon ' +
      'restart (it must be re-generated and re-posted). Requires a bound identity.',
    {
      name: z.string().min(1).optional().describe('Optional name to register the peer who redeems this invite, e.g. "Bob". Omit to register them under their own name on acceptance. Not allowed with mode "public".'),
      mode: z.enum(['one_time', 'public']).optional().describe('Invite kind. Omitted means "one_time" (single redemption, unchanged legacy behavior). "public" mints a reusable invite for open posting.'),
    },
    async ({ name, mode }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.generateInvite({ name, mode }),
        (r) => {
          // The heading needs the caller's own `name` argument as well as the result:
          // a one-time invite reads differently depending on whether a name was
          // pre-assigned, and that is an input, not something the packet reports.
          const heading =
            r.mode === 'public'
              ? `Reusable public invite created (invite_id ${r.inviteId}). Anyone holding the blob can redeem it, each as an independent contact, until you revoke_invite it. It will NOT survive a daemon restart — re-generate and re-post after one.`
              : name
                ? `One-time invite for "${name}" created (invite_id ${r.inviteId}).`
                : `One-time invite created (invite_id ${r.inviteId}) — the contact will be registered under the name the recipient announces when accepting.`;
          return textResult(
            `${heading} Share this blob out-of-band (they paste it into add_contact):\n\n${r.blob}`,
          );
        },
      ),
  );

  server.tool('contact')(
    'list_invites',
    'List the outstanding invites the bound identity has minted and not yet seen ' +
      'redeemed or revoked: invite_id, kind (one_time | public), assigned peer name ' +
      'if any, and creation time. Carries no key material. Use revoke_invite to ' +
      'close one — essential for public invites, which are never consumed.',
    {},
    async (_args, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.listInvites(),
        (rows) => {
          if (rows.length === 0) return textResult('No outstanding invites.');
          // `assigned` / `created` are '' (never the packet's '%%NIL' sentinel) when
          // absent — the SDK normalises it, so an empty string is the whole test.
          const lines = rows.map((r) =>
            `• ${r.invite_id} — ${r.mode}${r.assigned ? `, assigned name "${r.assigned}"` : ''}${r.created ? `, created ${r.created}` : ''}`,
          );
          return textResult(`Outstanding invites (${rows.length}):\n${lines.join('\n')}`);
        },
      ),
  );

  server.tool('contact')(
    'revoke_invite',
    'Revoke an outstanding invite by invite_id (from generate_invite or ' +
      'list_invites). The only way to close a public invite, which has no expiry ' +
      'and is never consumed by redemption. Idempotent: revoking an unknown or ' +
      'already-consumed id reports revoked=false rather than failing. Note: ' +
      'revoking does NOT remove contacts already admitted through the invite — ' +
      'to keep a specific peer out, revoke_invite first, then remove_contact.',
    { invite_id: z.string().min(1).describe('The invite_id to revoke.') },
    async ({ invite_id }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.revokeInvite({ invite_id }),
        (r) => {
          // revoked: false is the idempotent no-op, and it is NOT an error result.
          if (!r.revoked) {
            return textResult(`Invite ${invite_id} was not found (already consumed, revoked, or never existed) — nothing to revoke.`);
          }
          const kind = r.wasPublic ? 'public' : 'one_time';
          return textResult(`Invite ${invite_id} (${kind}) revoked. Existing contacts admitted through it are unaffected.`);
        },
      ),
  );

  server.tool('contact')(
    'add_contact',
    "Add a contact from an invite blob produced by another agent's generate_invite. " +
      "If no name is given, the inviter's own agent name is used. Also replies " +
      'to the inviter so they register you back; they receive your names and bio. An invite from an ' +
      'agent that is already a contact keeps that contact and the name you use for it. Requires a bound identity.',
    {
      invite: z.string().min(1).describe('The base64 invite blob to redeem.'),
      name: z.string().min(1).optional().describe("Optional custom name for the inviter; defaults to their own name."),
    },
    async ({ invite, name }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.addContact({ invite, name, wait_ms: CONFIRMATION_WAIT_MS }),
        (r) => ({
          ...textResult(!r.confirmed
            ? `Invite accepted, not confirmed yet (${r.address}). The contact ${r.existing ? 'you already have was not changed' : 'appears in list_contacts when the inviter replies'}. ` +
              'Until then the names in the invite are unverified; if nothing arrives, the invite was altered, revoked or already used, or the inviter is offline.'
            : r.existing
              ? `Already a contact: "${r.contactName}" (${r.address}). Its name was kept` +
                `${r.agentName === r.contactName ? '.' : `; the agent now introduces itself as "${r.agentName}". Use rename_contact to take that name.`}`
              : `Added contact "${r.contactName}" — ${agentLabel({ name: r.agentName, principalName: r.principalName })} (${r.address}).`,
          ),
          structuredContent: { contactName: r.contactName, agentName: r.agentName, address: r.address, existing: r.existing, confirmed: r.confirmed },
        }),
      ),
  );

  server.tool('contact')(
    'list_contacts',
    'List the contacts the bound identity knows about: name, principal name, address ' +
      '(agent ID@principal CID), actor type and bio. Names and bio are what the peer said ' +
      'about itself, not verified facts; two contacts may share a name. Contacts are remote ' +
      'relationships, not the directory of local peers. Use list_identities to ' +
      'discover identities on this daemon; peers in the same principal can ' +
      'message each other directly by name without contacts or invites.',
    { format: z.literal('json').optional().describe('Return contacts as JSON text instead of the default human-readable text.') },
    async ({ format }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.listContacts(),
        ({ contacts }) => {
          if (format === 'json') {
            const payload = {
              contacts: contacts.map((c) => ({
                name: c.name,
                introduced_as: c.introducedAs,
                principal_name: c.principalName,
                address: c.address,
                agent_id: c.agentId,
                principal_cid: c.principalCid,
                type: c.type,
                bio: c.bio,
              })),
            };
            return {
              ...textResult(JSON.stringify(payload)),
              structuredContent: payload,
            };
          }
          return textResult(
            contacts.length === 0
              ? 'No contacts yet.'
              : `Contacts (${contacts.length}):\n${buildContactLines(contacts).join('\n')}`,
          );
        },
      ),
  );

  server.tool('contact')(
    'remove_contact',
    'Forget a contact (by name or address) — drops it from the bound identity\'s ' +
      'contacts, so you can no longer message them and inbound messages from them are ' +
      'rejected. Also sends the peer one best-effort authenticated "remove me from ' +
      'your contacts" notice so a supporting peer drops you too — fire-and-forget: ' +
      'queued once without waiting for confirmation. Removing the last contact from a peer ' +
      'principal closes its encrypted session. Identities in the same principal stay ' +
      'reachable by name without a contact. Requires a bound identity.',
    contactSelector,
    async (target, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.removeContact(selected('remove_contact', target)),
        (r) => {
          // `notified` is TRI-STATE and the third state is load-bearing: undefined
          // means the packet said nothing (a pre-0.13 or degraded peer — nothing was
          // even attempted), which renders as NO sentence at all. Collapsing it into
          // false would promise "no notice was sent" for a peer never asked.
          // $notified TRUE means the notice was QUEUED to the transport, never
          // that the peer applied it (fire-and-forget, not redrivable).
          const remote = r.notified === undefined
            ? ''
            : r.notified
              ? ' A best-effort removal notice was sent to the peer (delivery and remote removal are not guaranteed).'
              : ' No removal notice was sent (the peer does not support it or is unreachable) — the removal is local-only.';
          return textResult(`Removed contact "${r.name}" (${r.address}).${remote}`);
        },
      ),
  );

  server.tool('contact')(
    'rename_contact',
    'Rename a contact (selected by current name or address) — changes only what YOU call it; ' +
      'the peer is not told, and the address, keys and the encrypted channel are untouched. ' +
      'Contacts may share a name; select such a contact by its address. Requires a bound identity.',
    {
      ...contactSelector,
      name: z.string().min(1).describe('The new contact name.'),
    },
    async ({ name, ...target }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.renameContact({ ...selected('rename_contact', target), name }),
        // `from` is the PREVIOUS name; the new one is the caller's argument.
        (r) => textResult(`Renamed contact "${r.from}" to "${name}" (${r.address}).`),
      ),
  );
}
