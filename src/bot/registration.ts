import type { WASocket, proto } from '@whiskeysockets/baileys';
import { loadWeekly, saveWeekly, loadTemplate, saveTemplate, loadBotControl } from './state.js';
import { renderTemplate } from './template.js';
import { addPlayerToTemplate, promoteFromWaitingList } from './admin.js';
import { parseRegistrationMessages } from './claude.js';
import { normalizeJid } from '../utils/helpers.js';
import { updateRegistry, loadRegistry } from './registry.js';
import { loadAdmins } from './state.js';
import { couldBeSamePerson, nameTokens, namesMatch } from './nameMatch.js';
import { loadPlayerCache } from '../teams/playerCache.js';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import type { CollectedMessage, PlayerSlot } from '../types.js';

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

/**
 * Name fallback for cancels may only hit an entry with no WhatsApp id (override / registered on someone's
 * behalf), the sender's own, or one the sender registered — never another player who carries the same name.
 */
function ownedBy(entry: { userId: string; registeredBy?: string }, senderJid: string): boolean {
  return !entry.userId || normalizeJid(entry.userId) === senderJid || entry.registeredBy === senderJid;
}

// The sender talking about themselves, in a cancel that could also be about the friend they registered.
const SELF_WORDS = ['אני', 'אותי'].map(w => nameTokens(w)[0]);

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
  const entries = [...current.slots, ...current.waitingList].filter(e => e !== null);
  // Players on the list, including those added without a WhatsApp id whose identity is proven (see findOwnEntry)
  const listed = new Set([
    ...Object.keys(weeklyForPrompt.userIdMap),
    ...entries.filter(e => e.userId).map(e => normalizeJid(e.userId)),
    ...(await loadPlayerCache()).players.filter(p => p.whatsappId && entries.some(e => e.playerId === p.id)).map(p => normalizeJid(p.whatsappId!)),
    ...(await loadAdmins()).filter(a => entries.some(e => !e.userId && namesMatch(e.name, a.name))).map(a => normalizeJid(a.userId)),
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
  const roster = (await loadPlayerCache()).players; // local copy, empty when unavailable

  const namesOfJid = (jid: string): string[] => [
    ...Object.entries(registry).filter(([, id]) => normalizeJid(id) === jid).map(([n]) => n),
    ...admins.filter(a => normalizeJid(a.userId) === jid).map(a => a.name),
    ...roster.filter(p => p.whatsappId && normalizeJid(p.whatsappId) === jid).map(p => p.name),
  ];

  /**
   * The sender's own entry: the one with their WhatsApp id, or one added by someone else (friend, admin, pasted
   * list) that is provably theirs — by the TeamsBuilder link or the admin list. A WhatsApp display name is not
   * proof: anyone can set theirs to another player's name.
   */
  const findOwnEntry = (jid: string): PlayerSlot | null => {
    const entries = [...template.slots, ...template.waitingList].filter(e => e !== null);
    const byId = entries.find(e => normalizeJid(e.userId) === jid);
    if (byId) return byId;
    const linked = roster.find(p => p.whatsappId && normalizeJid(p.whatsappId) === jid);
    const adminName = admins.find(a => normalizeJid(a.userId) === jid)?.name;
    const own = entries.filter(e => (linked && e.playerId === linked.id) || (!e.userId && namesMatch(e.name, adminName)));
    return own.length === 1 ? own[0] : null;
  };

  /** Which entry a cancel is about: the sender's own, or the one they registered for a friend. */
  const findCancelTarget = (jid: string, waitingOnly: boolean): PlayerSlot | 'unclear' | null => {
    const inScope = (e: PlayerSlot | null): e is PlayerSlot => !!e && (!waitingOnly || template.waitingList.includes(e));
    const ownEntry = findOwnEntry(jid);
    const own = inScope(ownEntry) ? ownEntry : null;
    const registeredName = weekly.userIdMap[jid];
    const friend = registeredName
      ? [...template.slots, ...template.waitingList].find(e => inScope(e) && e !== ownEntry && e.name === registeredName && ownedBy(e, jid)) ?? null
      : null;
    if (!own || !friend) return own ?? friend;

    // Both are on the list — go by who the message talks about, and never guess.
    const words = new Set((textsBySender.get(jid) ?? []).flatMap(t => nameTokens(t)));
    const ownWords = nameTokens(own.name);
    const friendWords = nameTokens(friend.name);
    const aboutFriend = friendWords.some(w => !ownWords.includes(w) && words.has(w));
    const aboutSelf = ownWords.some(w => !friendWords.includes(w) && words.has(w)) || SELF_WORDS.some(w => words.has(w));
    if (aboutFriend === aboutSelf) return 'unclear';
    return aboutFriend ? friend : own;
  };
  const reportCancelNotFound = (jid: string): void => {
    logger.warn({ userId: jid }, 'Cancel that could not be matched to one entry');
    unclear.push({ senderJid: jid, text: (textsBySender.get(jid) ?? []).join(' / ') });
  };
  /** The sender may register again once the entry they registered is gone (but not when only their own spot is). */
  const forgetRegistration = (jid: string, removed: PlayerSlot): void => {
    const stillListed = weekly.userIdMap[jid] !== removed.name
      && [...template.slots, ...template.waitingList].some(e => e && e !== removed && e.name === weekly.userIdMap[jid] && ownedBy(e, jid));
    if (stillListed) return;
    delete weekly.userIdMap[jid];
    delete registeredMsgIds[jid];
  };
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
      // A sender linked in TeamsBuilder is known for sure; otherwise judge by the names seen on their WhatsApp id.
      const linked = roster.find(p => p.whatsappId && normalizeJid(p.whatsappId) === normalizedId);
      const self = linked
        ? [linked.name, ...linked.aliases].some(n => couldBeSamePerson(n, name))
        : isSelfRegistration(name, namesOfJid(normalizedId));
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
        delete existing.playerId; // belonged to the old name — saveTemplate attaches the right one
        logger.info({ previousName, name, userId: normalizedId }, 'Corrected name after edit');
        continue;
      }
      addPlayerToTemplate(template, {
        name,
        userId: slotUserId,
        registeredBy: normalizedId,
        isLaundry: false,
        isEquipment: false,
        isReserve: false,
      });
    } else if (action.type === 'cancel_waiting') {
      // Security: only allow cancellation if the userId was an actual sender in this batch
      if (!senderJids.has(normalizedId)) {
        logger.warn({ actionUserId: normalizedId, type: action.type }, 'Blocked cancel — userId is not an actual sender');
        continue;
      }
      // "מבטל המתנה" — only remove from the waiting/holding list, no promotion
      const target = findCancelTarget(normalizedId, true);
      if (target === null || target === 'unclear') {
        reportCancelNotFound(normalizedId);
        continue;
      }
      template.waitingList.splice(template.waitingList.indexOf(target), 1);
      forgetRegistration(normalizedId, target);
    } else if (action.type === 'cancel') {
      // Security: only allow cancellation if the userId was an actual sender in this batch
      if (!senderJids.has(normalizedId)) {
        logger.warn({ actionUserId: normalizedId, type: action.type }, 'Blocked cancel — userId is not an actual sender');
        continue;
      }
      const target = findCancelTarget(normalizedId, false);
      if (target === 'unclear') {
        reportCancelNotFound(normalizedId);
        continue;
      }
      if (target === null) {
        delete weekly.userIdMap[normalizedId];
        delete registeredMsgIds[normalizedId];
        reportCancelNotFound(normalizedId);
        continue;
      }
      forgetRegistration(normalizedId, target);
      const slotIdx = template.slots.indexOf(target);
      if (slotIdx === -1) {
        template.waitingList.splice(template.waitingList.indexOf(target), 1);
        continue;
      }
      template.slots[slotIdx] = null;
      const promoted = promoteFromWaitingList(template, slotIdx);
      if (promoted?.userId) promotedPlayers.push({ name: promoted.name, userId: promoted.userId });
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
