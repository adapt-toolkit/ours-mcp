// A contact is selected by its name or by its address, in two separate inputs.
// Nothing guesses from how a text looks: a name may look like an address.
import { z } from 'zod';

import { OursError, type ContactSelector } from '@ours.network/sdk';

export const contactSelector = {
  contact: z.string().min(1).optional()
    .describe('Contact name, or the name of another identity in the same principal. Give either contact or address.'),
  address: z.string().min(1).optional()
    .describe('Agent address "<agent ID>@<principal CID>" from list_contacts or list_identities. Give either contact or address. Use it when several contacts share a name.'),
};

type ContactInput = { contact?: string; address?: string };

/** The selector to pass to the SDK; exactly one of the two must be given. */
export function selected(tool: string, { contact, address }: ContactInput): ContactSelector {
  if (contact !== undefined && address === undefined) return { contact };
  if (address !== undefined && contact === undefined) return { address };
  throw new OursError('CONTACT_ARGS', `${tool}: give either contact (a name) or address, not both.`);
}

/** How the caller named the recipient, for the result text. */
export const shown = ({ contact, address }: ContactInput): string => `"${contact ?? address}"`;
