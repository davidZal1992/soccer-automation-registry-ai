import type { WASocket, WAMessage } from '@whiskeysockets/baileys';
import type { AdminCommand, PlayerSlot, TemplateState } from '../types.js';
import { loadTemplate, saveTemplate, loadAdmins, saveAdmins, loadRotation } from './state.js';
import { renderTemplate } from './template.js';
import { lookupLid, loadRegistry } from './registry.js';
import { namesMatch, nameMatchesPartially } from './nameMatch.js';
import { normalizeJid, stripInvisible } from '../utils/helpers.js';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

// Loose name key: ignore geresh/quotes/punctuation and extra spaces, so "ג׳רי כוכבי" matches "גרי כוכבי".
export function nameKey(name: string): string {
  return name.replace(/[׳'`"״.,\-]/g, '').replace(/\s+/g, ' ').trim();
}

// Resolve a typed name to a known person: admins first, then the group-participant registry.
// Exact (loose) match wins; otherwise a unique prefix match (e.g. first name only).
async function resolvePlayer(typed: string): Promise<{ name: string; userId: string } | null> {
  const key = nameKey(typed);
  const admins = await loadAdmins();
  const registry = await loadRegistry();
  const candidates: Array<{ name: string; userId: string }> = [
    ...admins.map(a => ({ name: a.name, userId: normalizeJid(a.userId) })),
    ...Object.entries(registry).map(([name, userId]) => ({ name, userId: normalizeJid(userId) })),
  ];
  const exact = candidates.find(c => nameKey(c.name) === key);
  if (exact) return exact;
  const prefix = candidates.filter(c => nameKey(c.name).startsWith(key + ' ') || key.startsWith(nameKey(c.name) + ' '));
  const unique = [...new Map(prefix.map(c => [c.userId, c])).values()];
  return unique.length === 1 ? unique[0] : null;
}

function isFullName(name: string): boolean {
  return name.split(/\s+/).length >= 2;
}

export interface RemovalTarget {
  slotIndex: number;
  waitingListIndex: number;
  /** Populated only when a partial name matched more than one player. */
  ambiguousNames: string[];
}

/**
 * Locate the player a remove_player command refers to (recovered from the Oracle server, 2026-08-17).
 * Name matching is normalized (see nameMatch.ts) because admins type Hebrew spelling variants.
 * Exact match wins; then an unambiguous partial match ("אדם" for "אדם שושן"); then the role.
 */
export function findPlayerForRemoval(
  template: TemplateState,
  command: { name?: string; role?: 'equipment' | 'laundry' | 'reserve' },
): RemovalTarget {
  const nameOf = (t: { slotIndex: number; waitingListIndex: number }): string =>
    t.slotIndex !== -1 ? template.slots[t.slotIndex]!.name : template.waitingList[t.waitingListIndex].name;

  if (command.name) {
    const exactSlot = template.slots.findIndex(s => s && namesMatch(s.name, command.name));
    if (exactSlot !== -1) return { slotIndex: exactSlot, waitingListIndex: -1, ambiguousNames: [] };

    const exactWait = template.waitingList.findIndex(w => namesMatch(w.name, command.name));
    if (exactWait !== -1) return { slotIndex: -1, waitingListIndex: exactWait, ambiguousNames: [] };

    const partial: Array<{ slotIndex: number; waitingListIndex: number }> = [];
    template.slots.forEach((s, i) => {
      if (s && nameMatchesPartially(s.name, command.name)) partial.push({ slotIndex: i, waitingListIndex: -1 });
    });
    template.waitingList.forEach((w, i) => {
      if (nameMatchesPartially(w.name, command.name)) partial.push({ slotIndex: -1, waitingListIndex: i });
    });

    if (partial.length === 1) return { ...partial[0], ambiguousNames: [] };
    if (partial.length > 1) {
      // Never guess between two people — make the admin disambiguate.
      return { slotIndex: -1, waitingListIndex: -1, ambiguousNames: partial.map(nameOf) };
    }
  }

  if (command.role) {
    const role = command.role;
    const hasRole = (p: PlayerSlot): boolean =>
      role === 'equipment' ? p.isEquipment : role === 'laundry' ? p.isLaundry : Boolean(p.isReserve);
    const roleSlot = template.slots.findIndex(s => s && hasRole(s));
    if (roleSlot !== -1) return { slotIndex: roleSlot, waitingListIndex: -1, ambiguousNames: [] };

    const roleWait = template.waitingList.findIndex(w => hasRole(w));
    if (roleWait !== -1) return { slotIndex: -1, waitingListIndex: roleWait, ambiguousNames: [] };
  }

  return { slotIndex: -1, waitingListIndex: -1, ambiguousNames: [] };
}

export function addPlayerToTemplate(
  template: TemplateState,
  player: PlayerSlot,
): void {
  // Check if already in slots by userId
  const existingSlot = template.slots.findIndex(
    s => s && s.userId && normalizeJid(s.userId) === normalizeJid(player.userId),
  );
  if (existingSlot !== -1) return;

  // Check if already in waiting list by userId
  if (template.waitingList.some(w => w.userId && normalizeJid(w.userId) === normalizeJid(player.userId))) return;

  // Check if name already exists from a manual override (userId is empty) — link the userId
  const manualSlot = template.slots.findIndex(
    s => s && !s.userId && s.name === player.name,
  );
  if (manualSlot !== -1) {
    template.slots[manualSlot]!.userId = player.userId;
    return;
  }
  const manualWait = template.waitingList.findIndex(
    w => !w.userId && w.name === player.name,
  );
  if (manualWait !== -1) {
    template.waitingList[manualWait].userId = player.userId;
    return;
  }

  // Find first empty slot
  const emptySlot = template.slots.findIndex(s => s === null);
  if (emptySlot !== -1) {
    // Slot 24 (index 23) is laundry duty if no one else has it
    if (emptySlot === 23 && !template.slots.some(s => s?.isLaundry)) {
      player.isLaundry = true;
    }
    template.slots[emptySlot] = player;
  } else {
    template.waitingList.push(player);
  }
}

export function removePlayerFromTemplate(
  template: TemplateState,
  userId: string,
): { removed: PlayerSlot | null; promoted: PlayerSlot | null } {
  const normalized = normalizeJid(userId);

  // Check slots
  const slotIndex = template.slots.findIndex(
    s => s && normalizeJid(s.userId) === normalized,
  );
  if (slotIndex !== -1) {
    const removed = template.slots[slotIndex]!;
    template.slots[slotIndex] = null;
    const promoted = promoteFromWaitingList(template, slotIndex);
    return { removed, promoted };
  }

  // Check waiting list
  const waitIndex = template.waitingList.findIndex(
    w => normalizeJid(w.userId) === normalized,
  );
  if (waitIndex !== -1) {
    return { removed: template.waitingList.splice(waitIndex, 1)[0], promoted: null };
  }

  return { removed: null, promoted: null };
}

export function promoteFromWaitingList(
  template: TemplateState,
  vacatedSlotIndex: number,
): PlayerSlot | null {
  if (template.waitingList.length === 0) return null;

  const promoted = template.waitingList.shift()!;
  // If the vacated slot was laundry (slot 24, index 23), promoted player inherits כביסה
  if (vacatedSlotIndex === 23) {
    promoted.isLaundry = true;
  }
  template.slots[vacatedSlotIndex] = promoted;
  return promoted;
}

// A pasted list / approval / reset republishes the whole list — no per-player tags for those.
const NO_ANNOUNCE_COMMANDS = new Set<AdminCommand['type']>(['override_template', 'approve', 'approve_with_override', 'reset_list']);

/**
 * Tag, in the players group, the people who moved from the waiting list into the game as the NET
 * result of an admin action. Called once per admin message (not per internal step), so a command that
 * moves people around in several steps can't tag the wrong person. Returns the names that were tagged.
 */
export async function announcePromotions(
  sock: WASocket,
  before: TemplateState,
  after: TemplateState,
): Promise<string[]> {
  if (!after.firstApprovalDone) return []; // the list isn't public yet
  const key = (p: PlayerSlot) => (p.userId ? normalizeJid(p.userId) : `name:${nameKey(p.name)}`);
  const wasWaiting = new Set(before.waitingList.map(key));
  const wasPlaying = new Set(before.slots.filter(Boolean).map(s => key(s!)));
  const promoted = after.slots
    .filter((s): s is PlayerSlot => !!s && wasWaiting.has(key(s)) && !wasPlaying.has(key(s)))
    .filter(s => s.userId);
  if (promoted.length === 0) return [];
  const mentions = promoted.map(p => p.userId);
  const tags = mentions.map(id => `@${id.replace(/@.*/, '')}`).join(' ');
  await sock.sendMessage(config.groupJids.players, {
    text: `${tags} ${promoted.length === 1 ? 'נכנסת' : 'נכנסתם'}`,
    mentions,
  });
  logger.info({ promoted: promoted.map(p => p.name) }, 'Announced promotions from admin action');
  return promoted.map(p => p.name);
}

export async function executeAdminCommand(
  sock: WASocket,
  msg: WAMessage,
  command: AdminCommand,
  senderJid: string,
  opts: { silent?: boolean } = {},
): Promise<void> {
  const chatJid = msg.key.remoteJid!;
  const template = await loadTemplate();
  const before = structuredClone(template);

  switch (command.type) {
    case 'register_self': {
      const admins = await loadAdmins();
      const admin = admins.find(a => a.userId === normalizeJid(senderJid));
      if (!admin) return;
      addPlayerToTemplate(template, {
        name: admin.name,
        userId: normalizeJid(senderJid),
        isLaundry: false,
        isEquipment: false,
        isReserve: false,
      });
      break;
    }

    case 'add_player': {
      const resolved = await resolvePlayer(command.name);
      const name = resolved?.name ?? command.name;
      const userId = resolved?.userId ?? '';
      const already = [...template.slots, ...template.waitingList].some(
        p => p && ((userId && p.userId && normalizeJid(p.userId) === userId) || nameKey(p.name) === nameKey(name)),
      );
      if (already) {
        await sock.sendMessage(chatJid, { text: `${name} כבר ברשימה` });
        return;
      }
      if (!resolved && !isFullName(command.name)) {
        await sock.sendMessage(chatJid, { text: `לא מצאתי שחקן בשם "${command.name}" — צריך שם מלא (שם פרטי + משפחה)` });
        return;
      }
      addPlayerToTemplate(template, { name, userId, isLaundry: false, isEquipment: false, isReserve: false });
      break;
    }

    case 'remove_self': {
      removePlayerFromTemplate(template, senderJid); // promotions are announced once, after the command
      break;
    }

    case 'set_equipment': {
      if (!isFullName(command.name)) {
        await sock.sendMessage(chatJid, { text: 'צריך שם מלא (שם פרטי + משפחה) לציוד' });
        return;
      }
      // Guard: admin cannot assign another admin as equipment duty
      {
        const admins = await loadAdmins();
        const targetAdmin = admins.find(a => a.name === command.name);
        if (targetAdmin && normalizeJid(targetAdmin.userId) !== normalizeJid(senderJid)) {
          return;
        }
      }
      // Remove equipment flag from previous holder
      for (const s of template.slots) {
        if (s?.isEquipment) s.isEquipment = false;
      }
      for (const w of template.waitingList) {
        if (w.isEquipment) w.isEquipment = false;
      }
      // Find player by name in slots or waiting list
      const eqSlotIdx = template.slots.findIndex(
        s => s && s.name === command.name,
      );
      if (eqSlotIdx !== -1) {
        template.slots[eqSlotIdx]!.isEquipment = true;
      } else {
        const eqWaitIdx = template.waitingList.findIndex(w => w.name === command.name);
        if (eqWaitIdx !== -1) {
          template.waitingList[eqWaitIdx].isEquipment = true;
        } else {
          // Player not registered yet — add them with equipment flag
          const eqLid = await lookupLid(command.name) || '';
          addPlayerToTemplate(template, {
            name: command.name,
            userId: eqLid,
            isLaundry: false,
            isEquipment: true,
            isReserve: false,
          });
        }
      }
      break;
    }

    case 'set_laundry': {
      if (!isFullName(command.name)) {
        await sock.sendMessage(chatJid, { text: 'צריך שם מלא (שם פרטי + משפחה) לכביסה' });
        return;
      }
      // Guard: admin cannot assign another admin as laundry duty
      {
        const admins = await loadAdmins();
        const targetAdmin = admins.find(a => a.name === command.name);
        if (targetAdmin && normalizeJid(targetAdmin.userId) !== normalizeJid(senderJid)) {
          return;
        }
      }
      // Find player by name and move to slot 24
      let found = false;
      for (let i = 0; i < template.slots.length; i++) {
        if (template.slots[i]?.name === command.name) {
          // Move to slot 24 (index 23)
          const player = template.slots[i]!;
          template.slots[i] = null;
          player.isLaundry = true;
          // If slot 23 is occupied, swap
          if (template.slots[23] && template.slots[23].name !== command.name) {
            const displaced = template.slots[23];
            displaced.isLaundry = false;
            template.slots[23] = player;
            // Put displaced in the vacated slot
            template.slots[i] = displaced;
          } else {
            template.slots[23] = player;
          }
          found = true;
          break;
        }
      }
      if (!found) {
        // Check waiting list
        const waitIdx = template.waitingList.findIndex(w => w.name === command.name);
        if (waitIdx !== -1) {
          const player = template.waitingList.splice(waitIdx, 1)[0];
          player.isLaundry = true;
          if (template.slots[23]) {
            const displaced = template.slots[23];
            displaced.isLaundry = false;
            template.slots[23] = player;
            // displaced goes back to an empty slot or waiting list
            const emptySlot = template.slots.findIndex(s => s === null);
            if (emptySlot !== -1) {
              template.slots[emptySlot] = displaced;
            } else {
              template.waitingList.push(displaced);
            }
          } else {
            template.slots[23] = player;
          }
          found = true;
        }
      }
      if (!found) {
        // Player not registered yet — add them directly to slot 24 with laundry flag
        const laundryLid = await lookupLid(command.name) || '';
        const newPlayer: PlayerSlot = {
          name: command.name,
          userId: laundryLid,
          isLaundry: true,
          isEquipment: false,
          isReserve: false,
        };
        if (template.slots[23]) {
          const displaced = template.slots[23];
          displaced.isLaundry = false;
          template.slots[23] = newPlayer;
          const emptySlot = template.slots.findIndex(s => s === null);
          if (emptySlot !== -1) {
            template.slots[emptySlot] = displaced;
          } else {
            template.waitingList.push(displaced);
          }
        } else {
          template.slots[23] = newPlayer;
        }
        found = true;
      }
      break;
    }

    case 'remove_player': {
      const { slotIndex: rpSlotIdx, waitingListIndex: rpWaitIdx, ambiguousNames } = findPlayerForRemoval(template, command);

      if (ambiguousNames.length > 0) {
        logger.info({ name: command.name, ambiguousNames }, 'remove_player is ambiguous');
        await sock.sendMessage(chatJid, {
          text: `יש כמה שחקנים שמתאימים ל"${command.name}": ${ambiguousNames.join(', ')}\nתכתוב שם מלא`,
        });
        return;
      }

      if (rpSlotIdx !== -1) {
        const removedPlayer = template.slots[rpSlotIdx]!;
        template.slots[rpSlotIdx] = null;
        promoteFromWaitingList(template, rpSlotIdx); // announced once, after the command — see announcePromotions
        logger.info({ name: removedPlayer.name, role: command.role }, 'Removed player');
      } else if (rpWaitIdx !== -1) {
        const removedPlayer = template.waitingList.splice(rpWaitIdx, 1)[0];
        logger.info({ name: removedPlayer.name, role: command.role }, 'Removed player from waiting list');
      } else {
        const label = command.name || (command.role === 'equipment' ? 'ציוד' : command.role === 'reserve' ? 'מילואים' : 'כביסה');
        logger.warn(
          { name: command.name, role: command.role, slotNames: template.slots.filter(Boolean).map(s => s!.name) },
          'remove_player found no match',
        );
        await sock.sendMessage(chatJid, { text: `${label} לא נמצא ברשימה` });
        return;
      }
      break;
    }

    case 'replace_player': {
      // "תוציא את X ותכניס במקומו את Y": Y takes X's exact slot — no automatic promotion of waiting-list #1.
      const out = findPlayerForRemoval(template, { name: command.outName });
      if (out.ambiguousNames.length > 0) {
        await sock.sendMessage(chatJid, { text: `יש כמה שחקנים שמתאימים ל"${command.outName}": ${out.ambiguousNames.join(', ')}\nתכתוב שם מלא` });
        return;
      }
      if (out.slotIndex === -1) {
        await sock.sendMessage(chatJid, { text: `${command.outName} לא נמצא ברשימה` });
        return;
      }
      const outPlayer = template.slots[out.slotIndex]!;
      if (namesMatch(outPlayer.name, command.inName)) return;
      if (template.slots.some(s => s && namesMatch(s.name, command.inName))) {
        await sock.sendMessage(chatJid, { text: `${command.inName} כבר ברשימה` });
        return;
      }
      const waitIdx = template.waitingList.findIndex(w => namesMatch(w.name, command.inName));
      let incoming: PlayerSlot;
      if (waitIdx !== -1) {
        incoming = template.waitingList.splice(waitIdx, 1)[0];
      } else {
        const resolved = await resolvePlayer(command.inName);
        if (!resolved && !isFullName(command.inName)) {
          await sock.sendMessage(chatJid, { text: `לא מצאתי שחקן בשם "${command.inName}" — צריך שם מלא (שם פרטי + משפחה)` });
          return;
        }
        incoming = { name: resolved?.name ?? command.inName, userId: resolved?.userId ?? '', isLaundry: false, isEquipment: false, isReserve: false };
      }
      // The duty belongs to the slot (equipment / laundry), so the newcomer inherits it.
      incoming.isEquipment = outPlayer.isEquipment;
      incoming.isLaundry = outPlayer.isLaundry;
      incoming.isReserve = outPlayer.isReserve;
      template.slots[out.slotIndex] = incoming;
      logger.info({ out: outPlayer.name, in: incoming.name }, 'Replaced player');
      break;
    }

    case 'set_reserve': {
      if (!isFullName(command.name)) {
        await sock.sendMessage(chatJid, { text: 'צריך שם מלא (שם פרטי + משפחה) למילואים' });
        return;
      }
      // Find player by name in slots or waiting list
      const resSlotIdx = template.slots.findIndex(
        s => s && s.name === command.name,
      );
      if (resSlotIdx !== -1) {
        template.slots[resSlotIdx]!.isReserve = true;
      } else {
        const resWaitIdx = template.waitingList.findIndex(w => w.name === command.name);
        if (resWaitIdx !== -1) {
          template.waitingList[resWaitIdx].isReserve = true;
        } else {
          // Player not registered yet — add them to first empty slot with reserve flag
          const resLid = await lookupLid(command.name) || '';
          addPlayerToTemplate(template, {
            name: command.name,
            userId: resLid,
            isLaundry: false,
            isEquipment: false,
            isReserve: true,
          });
        }
      }
      break;
    }

    case 'set_warmup_time': {
      template.warmupTime = command.time;
      break;
    }

    case 'set_start_time': {
      template.startTime = command.time;
      break;
    }

    case 'set_commitment_time': {
      template.commitmentTime = command.time;
      break;
    }

    case 'show_template': {
      const rendered = renderTemplate(template);
      await sock.sendMessage(chatJid, { text: rendered });
      logger.info({ command: command.type, sender: senderJid }, 'Admin command executed');
      return; // No save needed
    }

    case 'add_admin': {
      const admins = await loadAdmins();
      const normalizedJid = normalizeJid(command.jid);
      if (admins.some(a => a.userId === normalizedJid)) {
        await sock.sendMessage(chatJid, { text: `${command.name} כבר אדמין` });
        return;
      }
      admins.push({ userId: normalizedJid, name: command.name });
      await saveAdmins(admins);
      await sock.sendMessage(chatJid, { text: `${command.name} נוסף כאדמין ✅` });
      logger.info({ command: command.type, sender: senderJid, newAdmin: normalizedJid }, 'Admin command executed');
      return; // No template save needed
    }

    case 'remove_admin': {
      const admins = await loadAdmins();
      const normalizedJid = normalizeJid(command.jid);
      const idx = admins.findIndex(a => a.userId === normalizedJid);
      if (idx === -1) {
        await sock.sendMessage(chatJid, { text: 'המשתמש הזה לא אדמין' });
        return;
      }
      if (admins.length <= 1) {
        await sock.sendMessage(chatJid, { text: 'אי אפשר להוריד את האדמין האחרון' });
        return;
      }
      const removedAdmin = admins.splice(idx, 1)[0];
      await saveAdmins(admins);
      await sock.sendMessage(chatJid, { text: `${removedAdmin.name} הוסר מהאדמינים ✅` });
      logger.info({ command: command.type, sender: senderJid, removedAdmin: normalizedJid }, 'Admin command executed');
      return; // No template save needed
    }

    case 'override_template': {
      const parsed = await parseOverrideTemplate(command.rawText, template);
      if (!parsed) {
        await sock.sendMessage(chatJid, { text: 'לא הצלחתי לפענח את הרשימה. שלח רשימה ממוספרת (1. שם, 2. שם...)' });
        return;
      }
      template.slots = parsed.slots;
      template.waitingList = parsed.waitingList;
      break;
    }

    case 'approve': {
      template.firstApprovalDone = true;
      await saveTemplate(template);
      const approvedRendered = renderTemplate(template);
      await sock.sendMessage(config.groupJids.players, { text: approvedRendered });
      await sock.sendMessage(chatJid, { text: 'רשימה אושרה ונשלחה לקבוצה ✅' });
      logger.info({ command: command.type, sender: senderJid }, 'Admin approved template');
      return;
    }

    case 'approve_with_override': {
      const approvedParsed = await parseOverrideTemplate(command.rawText, template);
      if (approvedParsed) {
        template.slots = approvedParsed.slots;
        template.waitingList = approvedParsed.waitingList;
      }
      template.firstApprovalDone = true;
      await saveTemplate(template);
      const overrideRendered = renderTemplate(template);
      await sock.sendMessage(config.groupJids.players, { text: overrideRendered });
      await sock.sendMessage(chatJid, { text: 'רשימה עודכנה, אושרה ונשלחה לקבוצה ✅' });
      logger.info({ command: command.type, sender: senderJid }, 'Admin approved template with override');
      return;
    }

    case 'reset_list': {
      // Clear all names but preserve times and weekOf
      template.slots = new Array(24).fill(null);
      template.waitingList = [];
      // Re-apply equipment person from rotation
      const rotation = await loadRotation();
      if (rotation.lastWeekLaundryName) {
        const lid = rotation.lastWeekLaundryUserId || await lookupLid(rotation.lastWeekLaundryName) || '';
        template.slots[0] = {
          name: rotation.lastWeekLaundryName,
          userId: lid,
          isLaundry: false,
          isEquipment: true,
          isReserve: false,
        };
      }
      break;
    }
  }

  await saveTemplate(template);
  if (!opts.silent && !NO_ANNOUNCE_COMMANDS.has(command.type)) {
    await announcePromotions(sock, before, template);
  }
  if (command.type === 'set_warmup_time') {
    // Dynamic import avoids an import cycle (scheduler -> registration -> admin).
    const { rescheduleGameDayTimers } = await import('./scheduler.js');
    await rescheduleGameDayTimers();
  }
  if (!opts.silent) {
    const rendered = renderTemplate(template);
    await sock.sendMessage(chatJid, { text: rendered });
  }
  logger.info({ command: command.type, sender: senderJid }, 'Admin command executed');
}

async function parseOverrideTemplate(
  rawText: string,
  currentTemplate: TemplateState,
): Promise<{ slots: (PlayerSlot | null)[]; waitingList: PlayerSlot[] } | null> {
  // Build name → userId map from existing template to preserve linked userIds
  const nameToUserId = new Map<string, string>();
  for (const s of currentTemplate.slots) {
    if (s && s.userId) nameToUserId.set(stripInvisible(s.name), s.userId);
  }
  for (const w of currentTemplate.waitingList) {
    if (w.userId) nameToUserId.set(stripInvisible(w.name), w.userId);
  }

  const lines = stripInvisible(rawText).split('\n');
  const slots: (PlayerSlot | null)[] = new Array(24).fill(null);
  const waitingList: PlayerSlot[] = [];
  let foundAny = false;
  let inWaitingList = false;

  const JUNK_PATTERNS = ['מי שלא כותב שם מלא', 'כל אחד יכול לרשום', 'כביסה מספר'];

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip footer/rule lines
    if (JUNK_PATTERNS.some(p => trimmed.includes(p))) continue;
    if (/^\*[^*]+\*$/.test(trimmed)) continue; // Lines like *bold rule text*

    // Detect waiting list section
    if (trimmed.includes('רשימת המתנה') || trimmed.includes('המתנה') || trimmed.includes('ממתינ')) {
      inWaitingList = true;
      continue;
    }

    // Match numbered lines: "1. דוד כהן" or "1. דוד כהן (ציוד)" etc.
    const match = trimmed.match(/^(\d{1,2})\.\s*(.+)$/);
    if (!match) {
      // In waiting list section, unnumbered names
      if (inWaitingList && trimmed && !trimmed.startsWith('---')) {
        const cleanName = trimmed.replace(/\(.*?\)/g, '').replace(/\*/g, '').trim();
        if (cleanName && cleanName.split(/\s+/).length >= 2) {
          const resolvedWaitUserId = nameToUserId.get(cleanName) || await lookupLid(cleanName) || '';
          waitingList.push({ name: cleanName, userId: resolvedWaitUserId, isLaundry: false, isEquipment: false, isReserve: false });
          foundAny = true;
        }
      }
      continue;
    }

    const num = parseInt(match[1], 10);
    const content = match[2].trim();

    // Skip empty slots
    if (content === '___' || content === '_' || content === '') continue;

    // Parse name and tags
    const isEquipment = /ציוד/.test(content);
    const isLaundry = /כביסה/.test(content);
    const isReserve = /מילואים/.test(content);
    const name = content.replace(/\(.*?\)/g, '').replace(/\*/g, '').trim();

    if (!name || name.split(/\s+/).length < 2) continue;

    const slotIndex = num - 1;
    if (slotIndex >= 0 && slotIndex < 24 && !inWaitingList) {
      const resolvedUserId = nameToUserId.get(name) || await lookupLid(name) || '';
      slots[slotIndex] = { name, userId: resolvedUserId, isLaundry, isEquipment, isReserve };
      foundAny = true;
    } else if (inWaitingList) {
      const resolvedWaitUserId2 = nameToUserId.get(name) || await lookupLid(name) || '';
      waitingList.push({ name, userId: resolvedWaitUserId2, isLaundry: false, isEquipment: false, isReserve: false });
      foundAny = true;
    }
  }

  if (!foundAny) return null;
  return { slots, waitingList };
}

export async function overrideTemplateFromText(
  rawText: string,
): Promise<boolean> {
  const template = await loadTemplate();
  const parsed = await parseOverrideTemplate(rawText, template);
  if (!parsed) return false;

  template.slots = parsed.slots;
  template.waitingList = parsed.waitingList;
  await saveTemplate(template);
  logger.info('Template overridden manually');
  return true;
}
