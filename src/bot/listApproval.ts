import type { WASocket } from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { APPROVE_EMOJI } from '../teams/format.js';
import { loadPendingApprovalMessageId, savePendingApprovalMessageId } from './state.js';
import type { TemplateState } from '../types.js';

export const LIST_APPROVAL_PROMPT = `לאישור: תגובת ${APPROVE_EMOJI} על ההודעה הזו`;

/**
 * Post a message that shows the current list. While the Friday approval is pending, a list posted in the
 * admins group becomes the message to 👍 — otherwise the only approvable message shows an outdated list.
 */
export async function postList(sock: WASocket, chatJid: string, text: string, template: TemplateState): Promise<void> {
  const awaitingApproval = chatJid === config.groupJids.managers
    && !template.firstApprovalDone
    && (await loadPendingApprovalMessageId()) !== null;
  const sent = await sock.sendMessage(chatJid, { text: awaitingApproval ? `${text}\n\n${LIST_APPROVAL_PROMPT}` : text });
  if (awaitingApproval && sent?.key?.id) await savePendingApprovalMessageId(sent.key.id);
}
