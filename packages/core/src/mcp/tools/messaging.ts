import { localFileContext, type FileExecutionContext } from '../file-context.js';

import { z } from 'zod';
import type { ToolRegistry } from '../registry.js';
import {
  OursError,
} from '@ours.network/sdk';
import type { OursClient } from '@ours.network/sdk';

import { contactSelector, selected, shown } from '../contact-selector.js';
import { runTool, type McpTextResult, type OursClientProvider, type ToolRequestExtra } from '../tool.js';

function sendResult<T extends object>(text: string, outcome: T, isError = false): McpTextResult {
  const historyWarning = 'history_stored' in outcome && outcome.history_stored === false
    ? '\n\nWARNING: the item was not stored in this identity\'s local history. Delivery and local history are not transactional; there is no fallback or automatic retry.'
    : '';
  return {
    content: [{ type: 'text', text: `${text}${historyWarning}` }],
    structuredContent: { outcome },
    isError,
  };
}

/** Optional supervisor-owned delivery sink. Never obtains an Ours client. */
export type CurrentChatFileSender = (
  input: { path: string; filename?: string; mime?: string }, extra: ToolRequestExtra,
) => Promise<{ id: string; name: string; mimeType: string; size: number; sessionGeneration: string; acpSessionId: string; turnId: string }>;

export function registerMessagingTools(
  server: ToolRegistry,
  clientFor: OursClientProvider,
  files: FileExecutionContext = localFileContext,
  currentChatFile?: CurrentChatFileSender,
  currentChatFileDirectory?: string,
): void {
  server.tool('bound')(
    'send_message',
    'Send an end-to-end-encrypted message to a contact (by name or by address), or to another ' +
      'identity in the same principal (no contact needed). A name that several contacts share is ' +
      'refused with their addresses. An identity in another principal must be a contact first ' +
      '(generate_invite / add_contact). To reply to a specific message, pass ' +
      'reply_to_wire_id (from get_messages or list_history) and optionally ' +
      'reply_to_sentence (1-based index of the sentence you are answering). ' +
      'Requires a bound identity.',
    {
      ...contactSelector,
      text: z.string().min(1).describe('The message text.'),
      reply_to_wire_id: z
        .string()
        .optional()
        .describe('wire_id (from get_messages or list_history) of the message this replies to.'),
      reply_to_sentence: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional 1-based sentence index in the replied-to message.'),
    },
    async ({ contact, address, text, reply_to_wire_id, reply_to_sentence }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.sendMessage({ ...selected('send_message', { contact, address }), text, reply_to_wire_id, reply_to_sentence }),
        (v) => {
          switch (v.kind) {
            case 'refused':
              return sendResult(
                `Couldn't send to ${shown({ contact, address })} (wire_id ${v.wireId}): the peer’s encryption bundle is unavailable.`,
                v,
                true);
            case 'e2e':
              if (v.notRetained) {
                return sendResult(
                  `Message sent to ${shown({ contact, address })} over the end-to-end session (wire_id ${v.wireId}) — ` +
                  'WARNING: the message body exceeds the redrive budget, so it is NOT retained for automatic ' +
                  'resend. If the recipient loses its session, this message will NOT re-deliver automatically — ' +
                  'confirm receipt or resend once the contact is confirmed back.', v,
                );
              }
              return sendResult(`Message sent to ${shown({ contact, address })} over the end-to-end session (wire_id ${v.wireId}).`, v);
            default:
              return sendResult(`Message sent to ${shown({ contact, address })} (wire_id ${v.wireId}).`, v);
          }
        },
      ),
  );

  server.registerTool('filesystem')(
    'send_file',
    { description: (currentChatFile ? 'Omit contact and address to attach a file to this ACP chat. ' + (currentChatFileDirectory ? `Write the completed file under ${JSON.stringify(currentChatFileDirectory)} relative to your working directory, then pass its path (maximum 20 MiB). ` : '') + 'Provide path; no inline bytes or reply fields for chat delivery. One attempt, no automatic retries. Specify contact or address to send through Ours. ' : '') +
    'Send a file to a contact (by name or by address). Provide EITHER `path` ' +
      '(the connector reads it as your OS user) OR `data_base64` + `filename` (inline bytes). ' +
      'Files and text are distinct messages — to caption a file, also send_message. ' +
      'Requires a bound identity.',
    inputSchema: z.object({
      ...contactSelector,
      ...(currentChatFile ? {
        contact: z.string().min(1).regex(/\S/).optional().describe('Name of the Ours recipient. Omit both contact and address ONLY to attach to this ACP chat.'),
      } : {}),
      path: z.string().min(1).optional().describe('Filesystem path to the file to send (preferred). Read by the ours connector as YOUR OS user, then streamed to the daemon.'),
      data_base64: z.string().min(1).optional().describe('Inline file bytes, base64-encoded (alternative to path).'),
      filename: z.string().min(1).optional().describe('Filename to advertise (required with data_base64; defaults to basename of path).'),
      mime: z.string().optional().describe('MIME type (inferred from the path extension when omitted).'),
      reply_to_wire_id: z.string().optional().describe('wire_id (from unread or persistent-history tools) this file replies to.'),
      reply_to_sentence: z.number().int().positive().optional().describe('Optional 1-based sentence index in the replied-to item.'),
    }).strict() },
    // ⚠ `path` IS READ HERE, NOT BY THE DAEMON, AND THAT IS THE WHOLE POINT.
    //
    // `sendFile({path})` reads the file in the DAEMON's process as the DAEMON's OS
    // user. That is correct only while the caller and the daemon are one process.
    // This connector runs as the AGENT's user, so it reads the file itself and
    // streams the bytes to the staging route; the send then names the upload.
    //
    // Passing `path` straight through typechecks perfectly and fails only at
    // runtime, on someone else's machine, with a permissions error that has no
    // workaround. A green compile on this handler is not evidence of correctness.
    async ({ contact, address, path, data_base64, filename, mime, reply_to_wire_id, reply_to_sentence }, extra) => {
      if (currentChatFile && contact === undefined && address === undefined) {
        extra.signal.throwIfAborted();
        if (!path || data_base64 !== undefined || reply_to_wire_id !== undefined || reply_to_sentence !== undefined)
          throw Error('Current chat delivery requires path only, without Ours reply fields');
        const attachment = await currentChatFile({ path, filename, mime }, extra);
        return { ...sendResult(`File "${attachment.name}" attached to this ACP chat (${attachment.size} B).`, attachment),
          structuredContent: { attachment, destination: 'current_chat', status: 'attached' } };
      }
      return runTool(
        clientFor(extra),
        async (c) => {
          extra.signal.throwIfAborted();
          const recipient = selected('send_file', { contact, address });
          const inputs = Number(Boolean(path)) + Number(Boolean(data_base64));
          if (inputs !== 1) {
            throw new OursError('FILE_UNREADABLE', 'send_file requires exactly one of path or data_base64.');
          }
          if (!path) {
            return c.sendFile({ ...recipient, data_base64, filename, mime, reply_to_wire_id, reply_to_sentence });
          }
          const source = await files.read(path, extra);
          let staged: { upload_id: string };
          try {
            staged = await c.uploadFile(source.body, {
              filename: filename ?? source.filename, mime, size: source.size,
            });
          } finally { await source.close(); }
          extra.signal.throwIfAborted();
          return c.sendFile({
            ...recipient,
            upload_id: staged.upload_id,
            filename,
            mime,
            reply_to_wire_id,
            reply_to_sentence,
          });
        },
        (v) => {
          // The three facts the SDK carries for exactly this prefix:
          // `bytes` is the length of what was actually sent, so it is right for both
          // the `path` and the `data_base64` input forms.
          const desc = `File "${v.filename}" (${v.bytes} B${v.mime ? `, ${v.mime}` : ''})`;
          switch (v.kind) {
            case 'refused':
              return sendResult(
                `Couldn't send ${desc} to ${shown({ contact, address })} (wire_id ${v.wireId}): the peer’s encryption bundle is unavailable.`, v,
                true);
            case 'e2e':
              if (v.notRetained) {
                return sendResult(
                  `${desc} sent to ${shown({ contact, address })} over the end-to-end session (wire_id ${v.wireId}) — ` +
                  'WARNING: the file exceeds the 2 MiB redrive budget, so it is NOT retained for automatic ' +
                  'resend. If the recipient loses its session (e.g. it was mid-restart), this file will NOT ' +
                  're-deliver automatically — confirm receipt or resend it once the contact is confirmed back.', v,
                );
              }
              return sendResult(`${desc} sent to ${shown({ contact, address })} over the end-to-end session (wire_id ${v.wireId}).`, v);
            default:
              return sendResult(`${desc} sent to ${shown({ contact, address })} (wire_id ${v.wireId}).`, v);
          }
        },
      );
    },
  );

  server.tool('bound')(
    'get_messages',
    'Fetch the oldest unread messages for the bound identity and atomically mark that ' +
      'bounded batch read. Defaults to 50 and returns at most 200, plus the remaining unread ' +
      'count. Bodies remain available through persistent list_history/get_history_item. ' +
      'Read receipts are best-effort after the local read commit; there is no defer, outbox, ' +
      'fallback, or automatic retry.',
    { limit: z.number().int().min(1).max(200).optional().describe('Batch size from 1 to 200 (default 50).') },
    async ({ limit }, extra) =>
      runTool(
        clientFor(extra),
        (c) => c.getMessages({ limit }),
        (payload) => {
          const result = {
            count: payload.messages.length,
            messages: payload.messages,
            command_results: payload.command_results,
            commands_handled: payload.commands_handled,
            remaining: payload.remaining,
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: false,
          };
        },
      ),
  );
}
