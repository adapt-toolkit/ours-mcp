import type { OursClient } from '@ours.network/sdk';

export type WatchedIdentity = { id: string; name: string };

/** The live identity with this name. A watch then follows its agent ID, so a rename does not end it. */
export async function identityNamed(client: Pick<OursClient, 'identities'>, name: string): Promise<WatchedIdentity> {
  const row = (await client.identities()).find((candidate) => candidate.name === name);
  if (!row) throw new Error(`no identity named ${JSON.stringify(name)}`);
  return { id: row.id, name: row.name };
}
