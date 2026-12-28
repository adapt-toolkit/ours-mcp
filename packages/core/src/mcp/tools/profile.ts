// The two PROFILE tools — set_bio, set_persona.
//
// These handlers adapt MCP arguments to `@ours.network/sdk`. Each handler does
// exactly what
// src/mcp/tool.ts says a handler does: take its zod arguments, call ONE SDK
// operation with the session context, render the typed result.
//
// The packet transactions and the error text all live in the SDK's
// src/api/profile.ts. Both bio and persona are per-identity, local fields.
//
// Tool descriptions and zod schemas are compatibility-sensitive. The ux-strings
// gate keeps them byte-stable.
import type { ToolRegistry } from '../registry.js';
import { z } from 'zod';

import { runTool, textResult, type OursClientProvider } from '../tool.js';

export function registerProfileTools(server: ToolRegistry, clientFor: OursClientProvider): void {
  server.tool('profile')(
    'set_bio',
    "Set the bound identity's public bio (free text, at most 4 KB): what this agent is for. Contacts can read it. " +
      'A contact receives it when an invite is accepted; changing it sends nothing to existing contacts.',
    { bio: z.string().describe('The new bio text (empty string clears it).') },
    async ({ bio }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.setBio({ bio }),
        (r) => textResult(`Updated the bio of "${r.name}".`),
      ),
  );

  server.tool('profile')(
    'set_persona',
    "Set the bound identity's local operating contract (persona, free text). The " +
      'persona is how the agent behaves when it adopts this identity; it is NEVER shared ' +
      'via invites. An agent must ask the ' +
      'user before adopting a persona. Empty string clears it.',
    { persona: z.string().describe('The new persona text (empty string clears it).') },
    async ({ persona }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.setPersona({ persona }),
        (r) => textResult(`Updated the persona of "${r.name}".`),
      ),
  );
}
