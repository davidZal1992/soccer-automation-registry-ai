import type { WASocket, WAMessage, WAMessageKey, WAMessageUpdate } from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { getSenderJid, normalizeJid, isBotMentioned, getMessageText, isAdminCommandWindowOpen, isApprovalMessage } from '../utils/helpers.js';
import { isAdmin, loadAdmins, loadTemplate, loadBotControl, saveBotControl, loadPendingApprovalMessageId, savePendingApprovalMessageId, isReplacedApprovalMessage } from '../bot/state.js';
import { executeAdminCommand, overrideTemplateFromText } from '../bot/admin.js';
import { parseAdminCommandWithLLM, looksLikePastedTemplate } from '../bot/claude.js';
import { runAdminAgent, handlePendingConfirmation } from '../bot/adminAgent.js';
import {
  collectRegistrationMessage,
  removeCollectedMessage,
  editCollectedMessage,
  clearCollectedMessages,
} from '../bot/registration.js';
import { logger } from '../utils/logger.js';
import { APPROVE_EMOJI, normalizeEmoji } from '../teams/format.js';
import { learnName } from '../bot/registry.js';
import { loadPlayerCache } from '../teams/playerCache.js';
import { handleTeamsReaction, isSplitWaiting } from '../teams/flow.js';
import { teamsFlowDeps } from '../teams/deps.js';

/**
 * WhatsApp message edits arrive as a new messages.upsert event (not messages.update).
 * They carry a protocolMessage with type=14 (MESSAGE_EDIT) that contains the original
 * message key and the new text content.
 */
function getEditInfo(msg: WAMessage): { originalId: string; newText: string } | null {
  const proto = msg.message?.protocolMessage;
  // type 14 = MESSAGE_EDIT
  if (proto && (proto.type as number) === 14 && proto.key?.id) {
    const newText =
      proto.editedMessage?.conversation ||
      proto.editedMessage?.extendedTextMessage?.text ||
      '';
    if (newText) return { originalId: proto.key.id, newText };
  }
  return null;
}

function getMentionedJids(msg: WAMessage, botJid: string, botLid?: string): string[] {
  const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const normalizedBot = normalizeJid(botJid);
  const normalizedLid = botLid ? normalizeJid(botLid) : null;
  return mentioned
    .map(jid => normalizeJid(jid))
    .filter(jid => jid !== normalizedBot && jid !== normalizedLid);
}

// WhatsApp sometimes delivers a message we can't decrypt: no content, only a CIPHERTEXT stub.
function isUndecryptable(msg: WAMessage): boolean {
  const content = msg.message;
  const hasContent = !!content && Object.keys(content).some(k => k !== 'messageContextInfo' && (content as any)[k] != null);
  return !hasContent || msg.messageStubType === 2; // 2 = CIPHERTEXT
}

const lastUndecryptableReport = new Map<string, number>();
const UNDECRYPTABLE_REPORT_INTERVAL_MS = 15 * 60 * 1000;

async function reportUndecryptable(sock: WASocket, senderJid: string, pushName: string): Promise<void> {
  const botControl = await loadBotControl();
  if (botControl.sleeping) return;
  const template = await loadTemplate();
  if (!template.registrationOpen) return;
  const last = lastUndecryptableReport.get(senderJid) ?? 0;
  if (Date.now() - last < UNDECRYPTABLE_REPORT_INTERVAL_MS) return;
  lastUndecryptableReport.set(senderJid, Date.now());
  await sock.sendMessage(config.groupJids.managers, {
    text: `⚠️ הודעה מ-${pushName || 'שחקן'} בקבוצה לא נקראה (תקלה של וואטסאפ). אם זו הרשמה/ביטול — תעדכנו ידנית.`,
  });
}

/** Only a hint for later — the caller must never lose a message because this failed. */
async function learnSenderName(pushName: string | undefined, senderJid: string): Promise<void> {
  const roster = (await loadPlayerCache()).players;
  const knownPeople = [
    ...await loadAdmins(),
    ...roster.flatMap(p => (p.whatsappId ? [p.name, ...p.aliases].map(name => ({ name, userId: p.whatsappId! })) : [])),
  ];
  await learnName(pushName, senderJid, knownPeople);
}

export function handleMessagesUpsert(sock: WASocket) {
  const botJid = sock.user?.id || '';
  const botLid = (sock.user as unknown as Record<string, unknown>)?.lid as string | undefined;

  logger.info({ botJid, botLid }, 'Message handler initialized');

  return async (event: { messages: WAMessage[]; type: string }) => {
    if (event.type !== 'notify') return;

    for (const msg of event.messages) {
      try {
        // Skip own messages and status broadcasts
        if (msg.key.fromMe) continue;
        if (msg.key.remoteJid === 'status@broadcast') continue;

        const chatJid = msg.key.remoteJid;
        if (!chatJid) continue;

        const senderJid = normalizeJid(getSenderJid(msg));

        if (chatJid === config.groupJids.players || chatJid === config.groupJids.managers || chatJid === config.groupJids.test) {
          await learnSenderName((msg as any).pushName, senderJid).catch(err => logger.warn({ err }, 'learnName failed'));
        }

        // Detect WhatsApp edits — come as messages.upsert with protocolMessage type 14,
        // NOT via messages.update. Handle them before the text check.
        const editInfo = getEditInfo(msg);
        if (editInfo) {
          logger.debug({ chatJid, originalId: editInfo.originalId, newText: editInfo.newText.substring(0, 50) }, 'Edit event detected');
          if (chatJid === config.groupJids.players) {
            await editCollectedMessage(editInfo.originalId, editInfo.newText);
          }
          continue;
        }

        const text = getMessageText(msg).trim();

        // No text in Group 2. Reactions, stickers, images, polls etc. are ignored — they are never a
        // registration. Only a message WhatsApp failed to decrypt (no content at all) is flagged to the
        // admins, since it may have been a real registration we can't read. (Registering the sender's
        // display name here caused false registrations and empty list reposts, 2026-11-21.)
        if (!text && chatJid === config.groupJids.players) {
          if (isUndecryptable(msg)) {
            const pushName = ((msg as any).pushName as string | undefined) ?? '';
            logger.warn({ senderJid, pushName }, 'Undecryptable Group 2 message');
            await reportUndecryptable(sock, senderJid, pushName);
          }
          continue;
        }

        // An admin's 👍 on the 12:05 approval message approves the list.
        const reaction = msg.message?.reactionMessage;
        if (reaction && chatJid === config.groupJids.managers) {
          // 👍 on the team flow's own messages
          if (await handleTeamsReaction(teamsFlowDeps(sock), { targetId: reaction.key?.id, emoji: reaction.text, senderJid })) {
            continue;
          }
          if (normalizeEmoji(reaction.text) !== APPROVE_EMOJI || !reaction.key?.id || !(await isAdmin(senderJid))) continue;
          const pendingId = await loadPendingApprovalMessageId();
          if (pendingId && reaction.key.id !== pendingId && (await isReplacedApprovalMessage(reaction.key.id))) {
            await sock.sendMessage(chatJid, { text: `הרשימה עודכנה מאז — לאישור, תגובת ${APPROVE_EMOJI} על הרשימה האחרונה` });
          } else if (pendingId && reaction.key.id === pendingId) {
            const template = await loadTemplate();
            if (!template.firstApprovalDone) {
              logger.info({ senderJid, emoji: reaction.text }, 'Approved by emoji reaction');
              await savePendingApprovalMessageId(null);
              await executeAdminCommand(sock, msg, { type: 'approve' }, senderJid);
            }
          }
          continue;
        }

        if (!text) continue;

        logger.debug({ chatJid, senderJid, text: text.substring(0, 50) }, 'Incoming message');

        // Group 1 (Managers) routing
        if (chatJid === config.groupJids.managers) {
          await handleGroup1Message(sock, msg, text, senderJid, botJid, botLid);
          continue;
        }

        // Group 2 (Players) routing
        if (chatJid === config.groupJids.players) {
          await handleGroup2Message(sock, msg, text, senderJid, botJid, botLid);
          continue;
        }

        // Group 3 (Test) routing — behaves like Group 1
        if (config.groupJids.test && chatJid === config.groupJids.test) {
          await handleGroup1Message(sock, msg, text, senderJid, botJid, botLid);
          continue;
        }
      } catch (error) {
        logger.error({ error, msgKey: msg.key }, 'Error processing message');
      }
    }
  };
}

async function handleGroup1Message(
  sock: WASocket,
  msg: WAMessage,
  text: string,
  senderJid: string,
  botJid: string,
  botLid?: string,
): Promise<void> {
  const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid;
  logger.info({ botJid, botLid, mentioned, senderJid, text: text.substring(0, 50) }, 'Group 1 message received');

  // Bot ONLY responds when @tagged
  if (!isBotMentioned(msg, botJid, botLid)) {
    logger.info('Dropped: bot not mentioned');
    return;
  }

  // Must be admin
  if (!(await isAdmin(senderJid))) {
    logger.info({ senderJid }, 'Dropped: not admin');
    return;
  }

  // Must be within command window
  if (!isAdminCommandWindowOpen()) {
    logger.info('Dropped: outside command window');
    await sock.sendMessage(msg.key.remoteJid!, { text: 'פקודות סגורות עכשיו — נפתחות שוב במוצ״ש ב-23:00' });
    return;
  }

  // Strip bot mention from text to get the command
  const commandText = text.replace(/@\d+/g, '').trim();

  // Reply to a pending "are you sure?" (reset / replace list)
  if (await handlePendingConfirmation(sock, msg, commandText, senderJid)) return;

  // Sleep / wake commands — handled before LLM to avoid unnecessary API calls
  if (SLEEP_PATTERN.test(commandText)) {
    await saveBotControl({ sleeping: true });
    await clearCollectedMessages();
    await sock.sendMessage(config.groupJids.managers, { text: 'בוט הולך לישון 😴' });
    return;
  }
  if (WAKE_PATTERN.test(commandText)) {
    await saveBotControl({ sleeping: false });
    await sock.sendMessage(config.groupJids.managers, { text: 'בוט התעורר! 🌅' });
    return;
  }

  // The weekly list is approved only by 👍 on the approval message — text never approves.
  if (isApprovalMessage(commandText)) {
    const { firstApprovalDone } = await loadTemplate();
    let reply = `אישור הוא רק בתגובת ${APPROVE_EMOJI} על הודעת הרשימה`;
    if (firstApprovalDone) {
      reply = await isSplitWaiting()
        ? `הקבוצות עוד לא נשלחו — לאישור, תגובת ${APPROVE_EMOJI} על הודעת הקבוצות`
        : 'הרשימה כבר אושרה';
    }
    await sock.sendMessage(msg.key.remoteJid!, { text: reply });
    return;
  }

  logger.info({ commandText }, 'Parsing admin command with LLM');

  // Extract mentioned JIDs (excluding the bot itself)
  const mentionedJids = getMentionedJids(msg, botJid, botLid);

  // Admin / remove-admin need an @mention of the target — keep the strict parser for those.
  if (mentionedJids.length > 0) {
    const command = await parseAdminCommandWithLLM(commandText, mentionedJids);
    if (command && (command.type === 'add_admin' || command.type === 'remove_admin')) {
      logger.info({ command }, 'Executing admin command');
      await executeAdminCommand(sock, msg, command, senderJid);
      return;
    }
  }

  // A pasted full list is applied directly, as on the Oracle version (no confirmation round-trip).
  if (looksLikePastedTemplate(commandText)) {
    logger.info('Pasted template detected — applying override');
    await executeAdminCommand(sock, msg, { type: 'override_template', rawText: commandText }, senderJid);
    return;
  }

  try {
    await runAdminAgent(sock, msg, commandText, senderJid);
  } catch (err) {
    logger.error({ err }, 'Admin agent failed — falling back to classic parser');
    const command = await parseAdminCommandWithLLM(commandText, mentionedJids);
    if (!command) {
      await sock.sendMessage(msg.key.remoteJid!, { text: 'לא הבנתי — אפשר לנסח שוב?' });
      return;
    }
    await executeAdminCommand(sock, msg, command, senderJid);
  }
}

const SLEEP_PATTERN = /^(שינה|לישון|תלך\s*לישון|לך\s*לישון)$/;
const WAKE_PATTERN = /^(התעורר|תתעורר|קום|תקום)$/;
// Matches a message that contains at least 3 numbered lines (1. xxx, 2. xxx, 3. xxx)
const OVERRIDE_PATTERN = /(?:^|\n)\d+\.\s*.+(?:\n\d+\.\s*.+){2,}/m;

async function handleGroup2Message(
  sock: WASocket,
  msg: WAMessage,
  text: string,
  senderJid: string,
  botJid: string,
  botLid?: string,
): Promise<void> {
  const pushName = (msg as any).pushName as string | undefined;
  logger.info({ senderJid, pushName, text: text.substring(0, 50) }, 'Group 2 message received');

  const botMentioned = isBotMentioned(msg, botJid, botLid);

  // Admin + @mention commands
  if (botMentioned && (await isAdmin(senderJid))) {
    const commandText = text.replace(/@\d+/g, '').trim();

    if (SLEEP_PATTERN.test(commandText)) {
      await saveBotControl({ sleeping: true });
      await clearCollectedMessages();
      await sock.sendMessage(config.groupJids.players, { text: 'הבוט הולך לישון 😴' });
      return;
    }
    if (WAKE_PATTERN.test(commandText)) {
      await saveBotControl({ sleeping: false });
      await sock.sendMessage(config.groupJids.players, { text: 'הבוט התעורר! 🌅' });
      return;
    }

    // Override template — admin pastes a numbered list
    if (OVERRIDE_PATTERN.test(commandText)) {
      await overrideTemplateFromText(commandText);
      return;
    }
  }

  // If bot is @mentioned for anything else, ignore
  if (botMentioned) return;

  const botControl = await loadBotControl();

  // If sleeping, ignore everything else
  if (botControl.sleeping) return;

  // Check if registration is open
  const template = await loadTemplate();
  if (!template.registrationOpen) return;

  // Collect all messages to disk — processed every 30 min by cron
  const msgId = msg.key.id || '';
  await collectRegistrationMessage(msgId, senderJid, text);
}

export function handleMessagesDelete() {
  return async (event: { keys: WAMessageKey[] } | { jid: string; all: true }) => {
    if ('all' in event) return;

    for (const key of event.keys) {
      if (!key.id || key.remoteJid !== config.groupJids.players) continue;
      await removeCollectedMessage(key.id);
    }
  };
}

export function handleMessagesUpdate() {
  return async (updates: WAMessageUpdate[]) => {
    for (const update of updates) {
      const key = update.key;
      if (!key.id || key.remoteJid !== config.groupJids.players) continue;

      const editedMsg = update.update?.message;
      if (!editedMsg) continue;

      const newText =
        editedMsg.conversation ||
        editedMsg.extendedTextMessage?.text ||
        '';
      if (!newText) continue;

      await editCollectedMessage(key.id, newText);
    }
  };
}
