// The eight GLOBAL-layer IDENTITY tools — create_identity,
// create_temporary_identity, close_temporary_identity,
// define_local_identity_file, choose_identity, list_identities,
// current_identity, remove_identity.
//
// These handlers adapt MCP arguments to `@ours.network/sdk`. Per src/mcp/tool.ts they take the zod
// arguments, call ONE SDK operation with the session context, render the typed
// result. The temporary-identity ownership checks, the
// lease table and every catalogued error string now live in the SDK's
// src/api/identity.ts — none of them is re-derived here.
//
// WHY ctxFor IS CALLED PER HANDLER, NOT ONCE AT REGISTRATION
// `SessionContext`'s three members are getters, and `clientFor(extra)` is the per-session
// factory the MCP server owns. chooseIdentity and createIdentity REBIND the
// session as part of the call, so they must read the lease table as it is now.
// Nothing below captures ctx.leaseToken() or ctx.sessionId() into a local.
//
// Tool descriptions and zod schemas are compatibility-sensitive and kept byte-stable.
import type { ToolRegistry } from '../registry.js';
import { z } from 'zod';
import { buildIdentityFile, writeIdentityFile } from '@ours.network/sdk/connector';

import {
  OursError,
} from '@ours.network/sdk';
import type { OursClient } from '@ours.network/sdk';

import { filterApplicationIdentities } from '../../application-identities.js';
import type { ApplicationIdentityStore } from '../../application-identities.js';
import { runTool, textResult, type OursClientProvider } from '../tool.js';

type IdentityRow = Awaited<ReturnType<OursClient['listIdentities']>>[number];

// Every identity this MCP connector creates is an agent (v3 §6, §12.3).
const AGENT_TYPE = 'agent';

// An identity's address: its name at the CID of the principal that holds it.
const addressOf = (name: string, principalCid: string): string => `${name}@${principalCid}`;

// The consent sentence create_identity and choose_identity
// both append after binding. One helper avoids identical copies without
// changing the user-facing text.
const monitorHintFor = (name: string): string =>
  `\n\nAsk the user whether to enable this harness's live mail monitor for "${name}". ` +
  'Never enable monitoring without explicit consent.';

// The remove-me notice sentence has two compatibility-sensitive spellings. They are not
// interchangeable: close_temporary_identity's has a leading capital and a
// no-contacts variant; remove_identity's is a trailing
// clause with a leading SPACE and collapses to '' when there were no contacts.
// Both are also built inside the SDK for the deleteError
// path, where they are interpolated into the error message.
const closeNotice = (r: { attempted: number; notified: number; failed: number }): string =>
  r.attempted === 0
    ? 'It had no contacts, so no remove-me notices were needed.'
    : `Remove-me notices: ${r.notified}/${r.attempted} queued, ${r.failed} not sent ` +
      '(best effort — delivery and remote contact deletion are not guaranteed).';

const removeNotice = (r: { attempted: number; notified: number; failed: number }): string =>
  r.attempted === 0
    ? ''
    : ` Remove-me notices: ${r.notified}/${r.attempted} queued, ${r.failed} not sent (best effort).`;

// Keep daemon mutations and the application visibility list in lockstep on all
// synchronous success/failure paths. Adoption is written first so a config
// failure cannot mutate the daemon; daemon failures roll that provisional write
// back. Removal is the mirror image.
async function adoptBeforeMutation<T>(
  identities: ApplicationIdentityStore,
  name: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const wasVisible = await identities.has(name);
  if (!wasVisible) await identities.add(name);
  try {
    return await mutate();
  } catch (error) {
    if (!wasVisible) await identities.remove(name);
    throw error;
  }
}

async function dropBeforeMutation<T>(
  identities: ApplicationIdentityStore,
  name: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const wasVisible = await identities.has(name);
  if (wasVisible) await identities.remove(name);
  try {
    return await mutate();
  } catch (error) {
    if (wasVisible) await identities.add(name);
    throw error;
  }
}

// list_identities' two tag columns, from IdentityRow's typed facts.
// `session: null` covers BOTH "no lease" and "lease held by a dead pid" — the SDK
// already collapsed them because a dead holder must render as free.
const sessionTag = (row: IdentityRow): string => {
  if (row.session === 'mine') return '  ← this session';
  if (row.session === 'other-live') return '  (in use by another session)';
  return '';
};

const tempTag = (row: IdentityRow): string => {
  if (!row.temp) return '';
  switch (row.temp.state) {
    case 'closing':
      return ' [temporary — closing]';
    case 'mine':
      return ' [temporary — owned by THIS session]';
    case 'other-live':
      return ` [temporary — owned by another live session (pid ${row.temp.ownerPid})]`;
    case 'stale':
      return ' [temporary — STALE, owner gone, pending cleanup]';
  }
};

export function registerIdentityTools(
  server: ToolRegistry,
  clientFor: OursClientProvider,
  applicationIdentities: ApplicationIdentityStore,
  options: { managedLifetime?: boolean } = {},
): void {
  server.tool('binding')(
    'create_identity',
    'Create a new named identity of type "agent" and bind it to this session. The name is ' +
      'what peers see for you in invites. Persisted permanently; reject if the name already ' +
      'exists on this host. The identity lives in the default principal unless `principal` ' +
      'names another principal of this host. Identities in the same principal message each ' +
      'other by name without an invite.',
    {
      name: z.string().min(1).describe('Name of the new identity, e.g. "alice".'),
      bio: z.string().default('').describe('Optional free-text bio for the identity profile.'),
      principal: z.string().min(1).optional().describe('Optional principal to create the identity in. Omitted: the default principal.'),
    },
    async ({ name, bio, principal }, extra) =>
      runTool(
        clientFor(extra),
        (c) => adoptBeforeMutation(
          applicationIdentities,
          name,
          () => c.createIdentity({ name, type: AGENT_TYPE, bio, ...(principal ? { principal } : {}) }),
        ),
        async (r) => textResult(
          `Created identity "${r.info.name}" (${addressOf(r.info.name, r.info.principalCid)}, type ${r.info.type}) ` +
            `in principal "${r.info.principal}" and bound it to this session.${monitorHintFor(r.info.name)}`,
        ),
      ),
  );

  server.tool('binding')(
    'create_temporary_identity',
    'Create a TEMPORARY identity owned by this session and bind it. Temporary ' +
      'means session-scoped LOCAL lifetime: when it is explicitly closed or its ' +
      'owner is authoritatively released, each contact is sent one best-effort "remove me from your contacts" ' +
      'notice and then ALL local state — keys, profile, contacts, messages, files — ' +
      'is deleted; the identity disappears from listings. The remove-me notice is ' +
      'fire-and-forget: remote contact deletion is NOT guaranteed (an offline or ' +
      'pre-0.13 peer keeps its entry). Ownership is exclusive: no other session can ' +
      'bind or delete it while this session lives. The identity has type "agent" and lives ' +
      'in the default principal unless `principal` names another principal of this host. ' +
      'Omit name for a collision-resistant random one.',
    {
      name: z.string().min(1).optional().describe('Optional public display name. Omitted: a random public-safe name like "tmp-1a2b3c4d5e" is generated.'),
      bio: z.string().default('').describe('Optional free-text bio for the identity profile.'),
      principal: z.string().min(1).optional().describe('Optional principal to create the identity in. Omitted: the default principal.'),
    },
    async ({ name, bio, principal }, extra) =>
      runTool(
        clientFor(extra),
        async (c) => {
          const args = { name, type: AGENT_TYPE, bio, ...(principal ? { principal } : {}) };
          if (name) {
            return adoptBeforeMutation(
              applicationIdentities,
              name,
              () => c.createTemporaryIdentity(args),
            );
          }
          const result = await c.createTemporaryIdentity(args);
          try {
            await applicationIdentities.add(result.info.name);
          } catch (configError) {
            try {
              await c.closeTemporaryIdentityOp({ name: result.info.name });
            } catch (cleanupError) {
              throw new AggregateError(
                [configError, cleanupError],
                `Failed to adopt generated temporary identity ${JSON.stringify(result.info.name)} and failed to close it.`,
              );
            }
            throw configError;
          }
          return result;
        },
        async (r) => {
          // r.info.name, not the `name` argument: when it was omitted the SDK minted
          // the random `tmp-…` one and that is what must be reported back.
          return textResult(
            `Created TEMPORARY identity "${r.info.name}" (${addressOf(r.info.name, r.info.principalCid)}, type ${r.info.type}) ` +
              `in principal "${r.info.principal}" and bound it to this session ` +
              `(owner: this session's lease).\n\n` +
              'Lifetime: session-scoped and local. Close it explicitly with close_temporary_identity ' +
              'when done. In native host-profile mode a delivered SessionEnd hook releases the owner; ' +
              'without that hook, MCP/stdio exit retains it for resume and does not claim cleanup. ' +
              'On close, contacts get one best-effort remove-me notice (remote deletion NOT ' +
              'guaranteed) and all local state is deleted permanently.',
          );
        },
      ),
  );

  server.tool('lifecycle')(
    'close_temporary_identity',
    'Close a temporary identity NOW: it stops accepting work, each contact is sent ' +
      'one best-effort fire-and-forget remove-me notice (delivery and remote ' +
      'removal are NOT guaranteed and not retried), then all of its local state — ' +
      'keys, profile, contacts, messages, files — is deleted permanently and it ' +
      'disappears from listings. Idempotent: closing an already-closing or ' +
      'already-gone identity is not an error. Only the owning session may close a ' +
      'temporary identity whose owner is still alive; a STALE one (owner process ' +
      'dead) may be closed by anyone to reclaim it. Defaults to the identity bound ' +
      'to this session.',
    { name: z.string().min(1).optional().describe('Temporary identity to close. Defaults to the one bound to this session.') },
    async ({ name }, extra) =>
      runTool(
        clientFor(extra),
        async (c) => {
          const target = name ?? (await c.currentIdentity()).name;
          return dropBeforeMutation(
            applicationIdentities,
            target,
            () => c.closeTemporaryIdentityOp({ name: target }),
          );
        },
        (r) => (
          // `result: null` is the idempotent no-op — a name that no longer exists.
          // A missing identity is an idempotent NON-error result, which is
          // why the SDK returns it instead of throwing.
          r.result === null
            ? textResult(`close_temporary_identity: no identity named "${r.name}" — nothing to close (already cleaned up?).`)
            : textResult(`Temporary identity "${r.name}" closed and all local state deleted. ${closeNotice(r.result)}`)
        ),
      ),
  );

  server.tool('workspace-pin')(
    'define_local_identity_file',
    'Write a `.ours-identity` workspace-pin file that ties a directory to an ' +
      'identity. The pin is ADVISORY: a future Codex or Claude Code session here is told about ' +
      'it and asks the user before binding (or creating) the identity — nothing is ' +
      'auto-triggered by the file alone. Use this instead of hand-writing the file. ' +
      'Because this daemon is shared and its CWD is not the user\'s ' +
      'project, you MUST pass an absolute `path` (the target directory, or the full ' +
      'path ending in .ours-identity). Refuses to overwrite unless overwrite=true.',
    {
      name: z.string().min(1).describe('Identity name the workspace belongs to.'),
      path: z
        .string()
        .min(1)
        .describe('Absolute target: a directory (file is created inside it) or a full path ending in .ours-identity.'),
      force: z
        .boolean()
        .default(false)
        .describe('Once the user approves binding, eviction of another holder is pre-approved (no second confirmation).'),
      overwrite: z.boolean().default(false).describe('Replace an existing .ours-identity file.'),
    },
    async ({ name, path, force, overwrite }, extra) => {
      try {
        const options = { name, force };
        const written = writeIdentityFile(path, options, overwrite);
        return textResult(`Wrote ${written}:\n${JSON.stringify(buildIdentityFile(options), null, 2)}`);
      } catch (error) {
        return textResult(`define_local_identity_file failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  server.tool('binding')(
    'choose_identity',
    'Bind an existing identity to this session so the messaging tools act as it. ' +
      'Binding is exclusive: if the identity is already in use by another session, ' +
      'this is declined unless force=true, which evicts the other session. Never ' +
      'pass force=true on your own initiative — ask the user and get an explicit ' +
      'confirmation first.',
    {
      name: z.string().min(1).describe('Name of the identity to bind.'),
      force: z.boolean().default(false).describe('Evict another session that holds this identity.'),
    },
    async ({ name, force }, extra) =>
      runTool(
        clientFor(extra),
        (c) => adoptBeforeMutation(
          applicationIdentities,
          name,
          () => c.chooseIdentity({ name, force }),
        ),
        async (r) => {
          let msg = `Bound to identity "${r.name}" (${addressOf(r.name, r.principalCid)}).`;
          if (r.switchedFrom) {
            msg += `\n\nSwitched away from "${r.switchedFrom}" — disable any live monitor previously armed for it.`;
          }
          msg += monitorHintFor(r.name);
          return textResult(msg);
        },
      ),
  );

  server.tool('inventory')(
    'list_identities',
    'List identities adopted by this ours-mcp application — name, address ' +
      '(name@principal CID), actor type and principal — marking which one ' +
      'is bound to this session and which are in use elsewhere. Temporary ' +
      '(session-scoped) identities are tagged with their lease state: owned by this ' +
      'session, owned by another live session, stale (owner gone, pending cleanup), ' +
      'or closing.',
    {},
    async (_args, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.listIdentities(),
        async (daemonRows) => {
          const rows = await filterApplicationIdentities(applicationIdentities, daemonRows);
          if (daemonRows.length === 0) {
            return textResult('No identities yet. Create one with create_identity.');
          }
          if (rows.length === 0) {
            return textResult('No identities are adopted by this application. The daemon contains identities outside this view.');
          }
          const lines = rows.map((row) =>
            `• ${row.name} — ${addressOf(row.name, row.principalCid)} (${row.type}, principal "${row.principal}")` +
              `${tempTag(row)}${sessionTag(row)}`,
          );
          return textResult(`Identities (${rows.length}):\n${lines.join('\n')}`);
        },
      ),
  );

  server.tool('bound')(
    'current_identity',
    'Report the identity currently bound to this session (if any): its address ' +
      '(name@principal CID), actor type and principal.',
    {},
    // ⚠ THE ONE HANDLER IN THIS SLICE THAT DOES NOT GO THROUGH runTool, and it is
    // deliberate. The not-bound case is a NON-error text result, unlike
    // every other tool. Those four binding failures arrive from the SDK as
    // OursError, and runTool renders an OursError with isError: true, which would
    // flip this tool's flag and change its UX. So the message is rendered here with
    // the required non-error flag; the text itself is still the SDK's, unwrapped and
    // unmodified, and a non-OursError is still rethrown as a protocol error exactly
    // as runTool does. Keeping this exception local avoids widening the common
    // adapter contract for this one exception.
    async (_args, extra) => {
      const client = await clientFor(extra);
      try {
        const r = await client.currentIdentity();
        const place = `, type ${r.type}, principal "${r.principal}"`;
        const temp = r.temporary
          ? options.managedLifetime
            ? '\nTEMPORARY identity owned by the Fleet supervisor for this logical agent instance. Bridge or harness disconnect retains it; terminal supervisor release deletes local state with best-effort peer notices.'
            : '\nTEMPORARY identity owned by this session — session-scoped local lifetime: closed ' +
            '(best-effort remove-me to each contact, then full local deletion) on ' +
            'close_temporary_identity or an authoritative owner release. Native MCP/stdio exit alone retains it for resume.'
          : '';
        const bio = r.bio ? `\nBio: ${r.bio}` : '';
        const persona = r.persona ? `\nPersona: ${r.persona}` : '';
        return textResult(`Bound to "${r.name}" (${addressOf(r.name, r.principalCid)}${place}).${temp}${bio}${persona}`);
      } catch (err) {
        // NOT a missing `true` and NOT a forgotten runTool: it renders
        // the not-bound case with isError FALSE, and this handler preserves that.
        if (err instanceof OursError) return textResult(err.message);
        throw err;
      }
    },
  );

  server.tool('lifecycle')(
    'remove_identity',
    'Permanently delete a persisted identity — its packet and all on-disk state. ' +
    'This cannot be undone.',
    { name: z.string().min(1).describe('Name of the identity to delete.') },
    async ({ name }, extra) => {
      const client = await clientFor(extra);
      try {
        const r = await dropBeforeMutation(
          applicationIdentities,
          name,
          () => client.removeIdentity({ name }),
        );
        return r.kind === 'temporary' && r.close
          ? textResult(`Removed temporary identity "${r.name}" and its state.${removeNotice(r.close)}`)
          : textResult(`Removed identity "${r.name}" and its state.`);
      } catch (error) {
        if (error instanceof OursError && error.code === 'NO_SUCH_IDENTITY') {
          await applicationIdentities.remove(name);
          return textResult(`Identity "${name}" was already absent; removed it from this ours-mcp application's identity list.`);
        }
        if (error instanceof OursError) return textResult(error.message, true);
        throw error;
      }
    },
  );
}
