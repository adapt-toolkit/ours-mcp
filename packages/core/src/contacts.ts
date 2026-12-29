// Pure contact-list rendering helpers (no daemon state) — kept standalone, like
// files.ts / inbox.ts, so the unit test can import ../dist/contacts.js directly.
import { agentLabel } from '@ours.network/sdk/agents';

export interface ContactLineInput {
  /** what I call the contact */
  name: string;
  /** the name the agent introduced itself with */
  introducedAs: string;
  /** the permanent name of the principal that holds the agent */
  principalName: string;
  /** the agent's declared actor type (agent, human, application, ...) */
  type: string;
  /** what the agent says about itself; may be empty */
  bio: string;
  /** `<agent ID>@<principal CID>`: the only thing that identifies the contact */
  address: string;
}

const BIO_PREVIEW = 200;

function bioLine(bio: string): string {
  const text = bio.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const chars = [...text];
  return `\n    Bio: ${chars.length > BIO_PREVIEW ? `${chars.slice(0, BIO_PREVIEW).join('')}…` : text}`;
}

export function buildContactLines(items: readonly ContactLineInput[]): string[] {
  return items.map((c) =>
    `• ${agentLabel(c)} — ${c.address} (${c.type})` +
    `${c.introducedAs !== c.name ? `, introduced as "${c.introducedAs}"` : ''}${bioLine(c.bio)}`);
}
