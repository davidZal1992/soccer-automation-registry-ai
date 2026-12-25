import type { WASocket, proto } from '@whiskeysockets/baileys';
import { loadWeekly, saveWeekly, loadTemplate, saveTemplate, loadBotControl } from './state.js';
import { renderTemplate } from './template.js';
import { addPlayerToTemplate, removePlayerFromTemplate, promoteFromWaitingList } from './admin.js';
import { parseRegistrationMessages } from './claude.js';
import { normalizeJid } from '../utils/helpers.js';
import { updateRegistry, loadRegistry } from './registry.js';
import { loadAdmins } from './state.js';
import { nameTokens, namesMatch } from './nameMatch.js';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import type { CollectedMessage } from '../types.js';

// weekly.json is read, changed and written back. When messages arrive together (12:00 burst) those steps
// overlapped and the last write erased the others, so every change goes through this queue.
let weeklyQueue: Promise<unknown> = Promise.resolve();
function withWeekly<T>(fn: () => Promise<T>): Promise<T> {
  const run = weeklyQueue.then(fn);
  weeklyQueue = run.catch(() => {});
  return run;
}

// Track last bot message in Group 2 for delete-before-repost
let lastGroup2MsgKey: proto.IMessageKey | null = null;

export async function sendTemplateToGroup2(sock: WASocket, text: string): Promise<void> {
  // Delete previous bot message
  if (lastGroup2MsgKey) {
    try {
      await sock.sendMessage(config.groupJids.players, { delete: lastGroup2MsgKey });
    } catch (e) {
      logger.debug({ error: e }, 'Could not delete previous Group 2 message');
    }
  }

  const sent = await sock.sendMessage(config.groupJids.players, { text });
  if (sent?.key) {
    lastGroup2MsgKey = sent.key;
  }
}

export async function collectRegistrationMessage(
  msgId: string,
  senderJid: string,
  text: string,
): Promise<void> {
  await withWeekly(async () => {
    const weekly = await loadWeekly();
    weekly.messagesCollected.push({
      msgId,
      senderJid: normalizeJid(senderJid),
      text,
      timestamp: Date.now(),
    });
    await saveWeekly(weekly);
  });
}

export async function removeCollectedMessage(msgId: string): Promise<void> {
  await withWeekly(async () => {
    const weekly = await loadWeekly();
    const idx = weekly.messagesCollected.findIndex(m => m.msgId === msgId);
    if (idx !== -1) {
      weekly.messagesCollected.splice(idx, 1);
      await saveWeekly(weekly);
      logger.debug({ msgId }, 'Removed deleted message from collected buffer');
    }
  });
}

/**
 * The newest text of a message always wins. Still waiting: replace its text, keeping its place in line.
 * Already processed: queue the new text. It can correct or cancel an existing registration, but not create one —
 * a player whose message had no name when it was processed missed their chance and has to send a new message.
 */
export async function editCollectedMessage(msgId: string, senderJid: string, newText: string): Promise<void> {
  await withWeekly(async () => {
    const sender = normalizeJid(senderJid);
    const weekly = await loadWeekly();
    const msg = weekly.messagesCollected.find(m => m.msgId === msgId && m.senderJid === sender); // only the author can edit
    if (msg) {
      msg.text = newText;
      delete msg.attempts;
    } else {
      weekly.messagesCollected.push({ msgId, senderJid: sender, text: newText, timestamp: Date.now(), edited: true });
    }
    await saveWeekly(weekly);
    logger.info({ msgId, sender, queued: !msg, newText: newText.substring(0, 50) }, 'Message edited — using the new text');
  });
}

export async function clearCollectedMessages(): Promise<void> {
  await withWeekly(async () => {
    const weekly = await loadWeekly();
    weekly.messagesCollected = [];
    await saveWeekly(weekly);
  });
  logger.info('Cleared collected messages buffer (bot going to sleep)');
}

const MAX_PARSE_ATTEMPTS = 3;

export async function processCollectedMessages(
  sock: WASocket,
  options?: { skipGroup2?: boolean },
): Promise<void> {
  const botControl = await loadBotControl();
  if (botControl.sleeping) {
    logger.info('Skipping processCollectedMessages — bot is sleeping');
    return;
  }

  const messages = await withWeekly(async () => {
    const weekly = await loadWeekly();
    const collected = weekly.messagesCollected;
    if (collected.length > 0) await saveWeekly({ ...weekly, messagesCollected: [] });
    return collected;
  });
  if (messages.length === 0) return;

  const ok = await processMessages(sock, messages, options);
  if (!ok) await requeueFailedMessages(sock, messages);
}

/** Claude failed: put the batch back (ahead of newer messages) so the next cycle retries it. */
async function requeueFailedMessages(sock: WASocket, messages: CollectedMessage[]): Promise<void> {
  const retry: CollectedMessage[] = [];
  const dropped: CollectedMessage[] = [];
  for (const m of messages) {
    const attempts = (m.attempts ?? 0) + 1;
    (attempts >= MAX_PARSE_ATTEMPTS ? dropped : retry).push({ ...m, attempts });
  }
  await withWeekly(async () => {
    const weekly = await loadWeekly();
    // Edited while Claude was failing: the newer text is already in the buffer — don't bring the old one back.
    const idOf = (m: CollectedMessage) => `${m.senderJid}|${m.msgId}`; // ids are chosen by the sender's phone
    const newer = new Map(weekly.messagesCollected.map(m => [idOf(m), m]));
    const kept = retry.map(m => {
      const edit = newer.get(idOf(m));
      return edit ? { ...m, text: edit.text } : m;
    });
    const keptIds = new Set(kept.map(idOf));
    weekly.messagesCollected = [...kept, ...weekly.messagesCollected.filter(m => !keptIds.has(idOf(m)))];
    await saveWeekly(weekly);
  });
  logger.warn({ requeued: retry.length, dropped: dropped.length }, 'Registration parse failed — messages kept for retry');

  if (dropped.length > 0) {
    const lines = dropped.map(m => `• ${m.text}`).join('\n');
    await sock.sendMessage(config.groupJids.managers, {
      text: `⚠️ לא הצלחתי לעבד את ההודעות האלה מהקבוצה (תקלה זמנית). תעדכנו ידנית אם צריך:\n${lines}`,
    }).catch(e => logger.error({ errMessage: (e as Error)?.message }, 'Failed to report dropped messages'));
  }
}

const listSnapshot = (t: { slots: unknown; waitingList: unknown }) => JSON.stringify([t.slots, t.waitingList]);

// Words that appear in cancel/registration messages but are not names.
const NON_NAME_WORDS = new Set(
  ['מבטל', 'מבטלת', 'ביטל', 'ביטלה', 'בטל', 'תבטל', 'תבטלו', 'לא', 'יכול', 'יכולה', 'מגיע', 'מגיעה', 'בא', 'באה', 'אני',
    'אותי', 'תוריד', 'תורידו', 'את', 'המתנה', 'מהמתנה', 'בפנים', 'תרשום', 'תרשמו', 'השבוע', 'היום', 'סורי', 'מצטער', 'גם', 'הוא', 'היא']
    .map(w => nameTokens(w)[0]),
);

/** Names (from the list, this week's map and the directory) that a cancel message may be talking about. */
function otherPlayerMentioned(text: string, ownNames: string[], knownNames: string[]): string | null {
  const ownTokens = new Set(ownNames.flatMap(n => nameTokens(n)));
  const words = nameTokens(text).filter(w => w.length >= 3 && !NON_NAME_WORDS.has(w) && !ownTokens.has(w));
  if (words.length === 0) return null;
  for (const name of knownNames) {
    const tokens = nameTokens(name);
    if (tokens.length < 2) continue; // only full names — display names like "Bar" are too vague
    if (tokens.some(t => t.length >= 3 && words.includes(t))) return name;
  }
  return null;
}

const HEBREW = /[֐-׿]/;

/**
 * True unless the sender is clearly registering someone else: they have a known full Hebrew name
 * (admin entry or directory) and the registered name shares no word with any of them.
 * Unknown senders (first-timers, English display names) count as registering themselves.
 */
function isSelfRegistration(name: string, senderNames: string[]): boolean {
  const known = senderNames.filter(n => HEBREW.test(n) && nameTokens(n).length >= 2);
  if (known.length === 0) return true;
  const tokens = new Set(nameTokens(name));
  return known.some(n => namesMatch(n, name) || nameTokens(n).some(t => tokens.has(t)));
}

/** Returns false when Claude could not parse the batch (caller keeps the messages for retry). */
async function processMessages(
  sock: WASocket,
  collected: CollectedMessage[],
  options?: { skipGroup2?: boolean },
): Promise<boolean> {
  const weeklyForPrompt = await loadWeekly();
  const current = await loadTemplate();
  const listed = new Set([
    ...Object.keys(weeklyForPrompt.userIdMap),
    ...[...current.slots, ...current.waitingList].filter(p => p?.userId).map(p => normalizeJid(p!.userId)),
  ]);
  // Late edits count only for players already on the list
  const messages = collected.filter(m => !m.edited || listed.has(normalizeJid(m.senderJid)));
  if (messages.length < collected.length) {
    logger.info({ ignored: collected.length - messages.length }, 'Ignored late edits from players who are not registered');
  }
  if (messages.length === 0) return true;
  const actions = await parseRegistrationMessages(messages, weeklyForPrompt.userIdMap);
  if (actions === null) return false;
  if (actions.length === 0) return true;

  const template = await loadTemplate();
  const weekly = await loadWeekly();
  const before = listSnapshot(template);
  const registry = await loadRegistry();
  const admins = await loadAdmins();

  const namesOfJid = (jid: string): string[] => [
    ...Object.entries(registry).filter(([, id]) => normalizeJid(id) === jid).map(([n]) => n),
    ...admins.filter(a => normalizeJid(a.userId) === jid).map(a => a.name),
  ];
  const knownNames = [
    ...new Set([
      ...template.slots.filter(Boolean).map(s => s!.name),
      ...template.waitingList.map(w => w.name),
      ...Object.values(weekly.userIdMap),
      ...Object.keys(registry),
    ]),
  ];

  // Security: build set of actual sender JIDs from the message batch
  const senderJids = new Set(messages.map(m => normalizeJid(m.senderJid)));
  const textsBySender = new Map<string, string[]>();
  const msgIdsBySender = new Map<string, string[]>();
  for (const m of messages) {
    const jid = normalizeJid(m.senderJid);
    textsBySender.set(jid, [...(textsBySender.get(jid) ?? []), m.text]);
    msgIdsBySender.set(jid, [...(msgIdsBySender.get(jid) ?? []), m.msgId]);
  }

  // Senders who edited the very message that registered them
  const registeredMsgIds = (weekly.registeredMsgIds ??= {});
  const correctedRegistration = new Set(
    messages
      .filter(m => m.edited && registeredMsgIds[normalizeJid(m.senderJid)]?.includes(m.msgId))
      .map(m => normalizeJid(m.senderJid)),
  );

  const sentNewMessage = new Set(messages.filter(m => !m.edited).map(m => normalizeJid(m.senderJid)));

  // Dedup: one action per userId
  const seen = new Set<string>();
  const promotedPlayers: { name: string; userId: string }[] = [];
  const reports: { senderJid: string; text: string; name: string }[] = [];
  const unclear: { senderJid: string; text: string }[] = [];

  for (const action of actions) {
    const normalizedId = normalizeJid(action.userId);
    if (seen.has(normalizedId)) continue;
    seen.add(normalizedId);

    // A cancel whose text names another player ("וקסמן ביטל") is a report about that player, not the sender cancelling.
    if (action.type === 'cancel' || action.type === 'cancel_waiting') {
      const ownNames = [weekly.userIdMap[normalizedId], ...namesOfJid(normalizedId)].filter(Boolean) as string[];
      const other = (textsBySender.get(normalizedId) ?? [])
        .map(t => otherPlayerMentioned(t, ownNames, knownNames))
        .find(Boolean);
      if (other) {
        logger.warn({ userId: normalizedId, other }, 'Cancel names another player — treating as third-party report');
        action.type = 'third_party';
        action.name = other;
      }
    }

    if (action.type === 'unclear') {
      // Only worth an admin's attention if the sender is actually on the list.
      const onList = !!weekly.userIdMap[normalizedId]
        || template.slots.some(p => p && normalizeJid(p.userId) === normalizedId)
        || template.waitingList.some(p => normalizeJid(p.userId) === normalizedId);
      if (onList) unclear.push({ senderJid: normalizedId, text: (textsBySender.get(normalizedId) ?? []).join(' / ') });
      continue;
    }

    if (action.type === 'third_party') {
      reports.push({ senderJid: normalizedId, text: (textsBySender.get(normalizedId) ?? []).join(' / '), name: action.name });
      continue;
    }

    if (action.type === 'register') {
      const name = action.name?.trim();
      if (!name || name.split(/\s+/).length < 2) continue;
      if (!senderJids.has(normalizedId)) {
        logger.warn({ actionUserId: normalizedId }, 'Blocked register — userId is not an actual sender');
        continue;
      }
      // Skip if already registered by userId — unless they edited that registration, which corrects the name
      const previousName = weekly.userIdMap[normalizedId];
      if (!previousName && !sentNewMessage.has(normalizedId)) continue; // a late edit never creates a registration
      if (previousName && (previousName === name || !correctedRegistration.has(normalizedId))) continue;
      const existing = previousName
        ? [...template.slots, ...template.waitingList].find(p => p?.name === previousName
          && (p.registeredBy ? p.registeredBy === normalizedId : !p.userId || normalizeJid(p.userId) === normalizedId))
        : undefined;
      if (previousName && !existing) {
        logger.info({ previousName, name, userId: normalizedId }, 'Ignored edit — the entry was removed or now belongs to someone else');
        continue;
      }
      // Skip if this name is already in the template (different person, same name)
      const nameExists = template.slots.some(s => s && s.name === name)
        || template.waitingList.some(w => w.name === name);
      if (nameExists) {
        logger.info({ name, userId: normalizedId }, 'Skipped duplicate name registration');
        continue;
      }
      weekly.userIdMap[normalizedId] = name;
      const self = isSelfRegistration(name, namesOfJid(normalizedId));
      let slotUserId = normalizedId;
      if (self) {
        await updateRegistry(name, normalizedId);
      } else {
        // Registered on someone else's behalf: never record the sender's id under the other person's name,
        // and tag the real person (if we know them) instead of the sender.
        const real = registry[name] ? normalizeJid(registry[name]) : '';
        slotUserId = real && real !== normalizedId ? real : '';
        logger.info({ name, sender: normalizedId, slotUserId }, 'Registration on behalf of another player');
      }
      registeredMsgIds[normalizedId] = msgIdsBySender.get(normalizedId) ?? [];
      if (existing) {
        existing.name = name; // same place in the list, same roles
        existing.userId = slotUserId;
        logger.info({ previousName, name, userId: normalizedId }, 'Corrected name after edit');
        continue;
      }
      addPlayerToTemplate(template, {
        name,
        userId: slotUserId,
        isLaundry: false,
        isEquipment: false,
        isReserve: false,
        registeredBy: normalizedId,
      });
    } else if (action.type === 'cancel_waiting') {
      // Security: only allow cancellation if the userId was an actual sender in this batch
      if (!senderJids.has(normalizedId)) {
        logger.warn({ actionUserId: normalizedId, type: action.type }, 'Blocked cancel — userId is not an actual sender');
        continue;
      }
      // "מבטל המתנה" — only remove from the waiting/holding list, no promotion
      let waitIndex = template.waitingList.findIndex(
        w => normalizeJid(w.userId) === normalizedId,
      );
      // Fallback: the name this sender registered (manual override, or registered on someone's behalf)
      if (waitIndex === -1 && weekly.userIdMap[normalizedId]) {
        const playerName = weekly.userIdMap[normalizedId];
        waitIndex = template.waitingList.findIndex(w => w.name === playerName);
      }
      if (waitIndex === -1) continue; // not in holding list, ignore
      template.waitingList.splice(waitIndex, 1);
      delete weekly.userIdMap[normalizedId];
      delete registeredMsgIds[normalizedId];
    } else if (action.type === 'cancel') {
      // Security: only allow cancellation if the userId was an actual sender in this batch
      if (!senderJids.has(normalizedId)) {
        logger.warn({ actionUserId: normalizedId, type: action.type }, 'Blocked cancel — userId is not an actual sender');
        continue;
      }
      // Check both weekly map and template directly (player may have been added via Group 1)
      const playerName = weekly.userIdMap[normalizedId];
      const inTemplate = template.slots.some(s => s && normalizeJid(s.userId) === normalizedId)
        || template.waitingList.some(w => normalizeJid(w.userId) === normalizedId);
      delete weekly.userIdMap[normalizedId];
      delete registeredMsgIds[normalizedId];
      if (inTemplate) {
        const { promoted } = removePlayerFromTemplate(template, normalizedId);
        if (promoted?.userId) {
          promotedPlayers.push({ name: promoted.name, userId: promoted.userId });
        }
      } else if (playerName) {
        // Remove by the name this sender registered (override with empty id, or someone they registered)
        const slotIdx = template.slots.findIndex(s => s && s.name === playerName);
        if (slotIdx !== -1) {
          template.slots[slotIdx] = null;
          const promoted = promoteFromWaitingList(template, slotIdx);
          if (promoted?.userId) {
            promotedPlayers.push({ name: promoted.name, userId: promoted.userId });
          }
        } else {
          const wIdx = template.waitingList.findIndex(w => w.name === playerName);
          if (wIdx !== -1) template.waitingList.splice(wIdx, 1);
        }
      }
    }
  }

  await saveTemplate(template);
  // Messages that arrived meanwhile are on disk only — keep them.
  await withWeekly(async () => saveWeekly({ ...weekly, messagesCollected: (await loadWeekly()).messagesCollected }));

  if (reports.length > 0) {
    const lines = reports.map(r => `• ${weekly.userIdMap[r.senderJid] ?? namesOfJid(r.senderJid)[0] ?? 'מישהו'} כתב: "${r.text}"`);
    await sock.sendMessage(config.groupJids.managers, {
      text: `ℹ️ הודעות בקבוצה על שחקנים אחרים — לא שיניתי כלום, תעדכנו ידנית אם צריך:\n${lines.join('\n')}`,
    }).catch(e => logger.error({ errMessage: (e as Error)?.message }, 'Failed to send third-party report'));
  }

  if (unclear.length > 0) {
    const lines = unclear.map(u => `• ${weekly.userIdMap[u.senderJid] ?? namesOfJid(u.senderJid)[0] ?? 'מישהו'}: "${u.text}"`);
    await sock.sendMessage(config.groupJids.managers, {
      text: `⚠️ לא בטוח מה התכוונו — לא שיניתי כלום. אם זה ביטול, תעדכנו ידנית:\n${lines.join('\n')}`,
    }).catch(e => logger.error({ errMessage: (e as Error)?.message }, 'Failed to send unclear report'));
  }

  const changed = listSnapshot(template) !== before;

  // Send template to Group 2 only when the list really changed (unless skipped for admin approval flow)
  if (changed && !options?.skipGroup2) {
    const rendered = renderTemplate(template);
    await sendTemplateToGroup2(sock, rendered);

    if (promotedPlayers.length > 0) {
      const mentions = promotedPlayers.map(p => p.userId);
      const tags = promotedPlayers.map(p => `@${p.userId.replace(/@.*/, '')}`).join(' ');
      const verb = promotedPlayers.length === 1 ? 'נכנסת' : 'נכנסתם';
      await sock.sendMessage(config.groupJids.players, {
        text: `${tags} ${verb}`,
        mentions,
      });
    }
  }

  logger.info({ actionCount: actions.length, changed, reports: reports.length, unclear: unclear.length }, 'Processed registration messages');
  return true;
}
