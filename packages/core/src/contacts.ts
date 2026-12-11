// Pure contact-list rendering helpers (no daemon state) — kept standalone, like
// files.ts / inbox.ts, so the unit test can import ../dist/contacts.js directly.

export interface ContactLineInput {
  /** local display name of the contact */
  name: string;
  /** CID of the principal that holds the remote identity */
  principalCid: string;
  /** the remote identity's own name inside that principal */
  remote: string;
  /** the remote identity's declared actor type (agent, human, application, ...) */
  type: string;
}

/** A contact's address: `name@<principal CID>` (v3 §7.1). */
export function contactAddress(c: Pick<ContactLineInput, 'principalCid' | 'remote'>): string {
  return `${c.remote}@${c.principalCid}`;
}

export function buildContactLines(items: readonly ContactLineInput[]): string[] {
  return items.map((c) => `• ${c.name} — ${contactAddress(c)} (${c.type})`);
}
