// Team generation in the admins group:
//   teams are made ONLY when an admin tags the bot and asks in free text ("תעשה קבוצות", via the admin
//   agent's make_teams tool) → teams posted to admins → admin 👍 sends them to the players group.
//   A new split is again free text ("תעשה שוב"). The ONLY emoji actions are 👍 approvals. Nothing is automatic.
// Only admins' reactions count, and only on the messages this flow posted.

import { isAdmin, loadAdmins, loadTemplate, saveTemplate } from '../bot/state.js';
import { loadRegistry } from '../bot/registry.js';
import { normalizeJid } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';
import { TeamsBuilderError, withRetry, type TeamsBuilderClient } from './client.js';
import { refreshPlayerCache } from './playerCache.js';
import { annotateTemplate, type KnownNames } from './resolve.js';
import { emptyFlowState, loadFlowState, saveFlowState, type TeamsFlowState } from './flowStore.js';
import {
  APPROVE_EMOJI, RETRY_HINT,
  formatLinkSuggestions, formatMissingPlayers, formatTeamsForAdmins, formatTeamsForPlayers,
  normalizeEmoji, toDisplayTeams,
} from './format.js';
import type { TemplateState } from '../types.js';

export const TEAMS = 3;
export const PLAYERS_PER_TEAM = 8;

interface Sender {
  sendMessage(jid: string, content: { text: string }): Promise<{ key?: { id?: string | null } } | undefined>;
}

export interface TeamsFlowDeps {
  sock: Sender;
  client: TeamsBuilderClient | null;
  managersJid: string;
  playersJid: string;
  retry?: Parameters<typeof withRetry>[1];
}

let busy = false;

async function say(deps: TeamsFlowDeps, text: string): Promise<string | null> {
  const sent = await deps.sock.sendMessage(deps.managersJid, { text });
  return sent?.key?.id ?? null;
}

async function currentState(template: TemplateState): Promise<TeamsFlowState> {
  const state = await loadFlowState();
  return state.weekOf === template.weekOf ? state : emptyFlowState(template.weekOf);
}

/** Returns true when the reaction was on one of this flow's messages (consumed, even if ignored). */
export async function handleTeamsReaction(
  deps: TeamsFlowDeps,
  reaction: { targetId: string | null | undefined; emoji: string | null | undefined; senderJid: string },
): Promise<boolean> {
  if (!reaction.targetId) return false;
  const template = await loadTemplate();
  const state = await currentState(template);
  const target = reaction.targetId;
  const ours = target === state.linkMsg?.id || target === state.teamsMsg?.id;
  if (!ours) return false;

  const emoji = normalizeEmoji(reaction.emoji);
  if (!emoji) return true; // reaction removed
  if (!(await isAdmin(reaction.senderJid))) {
    logger.info({ senderJid: reaction.senderJid, emoji }, 'Teams flow: ignored reaction from non-admin');
    return true;
  }

  if (target === state.linkMsg?.id && emoji === APPROVE_EMOJI) {
    await confirmLinks(deps, reaction.senderJid);
  } else if (target === state.teamsMsg?.id && emoji === APPROVE_EMOJI) {
    // Approval is by 👍 only — there is deliberately no text command that sends teams to the players.
    await approveTeams(deps, reaction.senderJid);
  }
  return true;
}

/** A split was posted, not sent yet, and waits for an admin's 👍. */
export async function isSplitWaiting(): Promise<boolean> {
  const { teamsMsg } = await currentState(await loadTemplate());
  return teamsMsg !== null && !teamsMsg.sent;
}

/** One line for the admin agent: is a split waiting for 👍? (lets it read "תעשה שוב" as a new split) */
export async function describeTeamsState(): Promise<string> {
  const template = await loadTemplate();
  const state = await currentState(template);
  if (!state.teamsMsg) return 'Teams: no team split has been made yet this week.';
  const sent = state.teamsMsg.sent ? 'already sent to the players group' : 'waiting for an admin 👍';
  return `Teams: split #${state.teamsMsg.attempt} was posted in this chat and is ${sent}.`;
}

/** Is the split still about exactly the players on the list? (order doesn't matter) */
function matchesList(playerIds: number[], template: TemplateState): boolean {
  const onList = template.slots.filter(s => s !== null).map(s => s.playerId);
  const split = new Set<number | undefined>(playerIds);
  return onList.length === playerIds.length && new Set(onList).size === onList.length && onList.every(id => split.has(id));
}

async function exclusive(deps: TeamsFlowDeps, fn: () => Promise<void>): Promise<void> {
  if (busy) {
    await say(deps, '⏳ כבר עובד על הקבוצות — רגע');
    return;
  }
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
}

/**
 * Last line of defence: every action that makes, links or sends teams re-checks the admin list itself,
 * so a routing mistake elsewhere can never let a player trigger it. Denied requests are silent.
 */
async function adminOnly(jid: string, action: string): Promise<boolean> {
  if (await isAdmin(jid)) return true;
  logger.warn({ jid, action }, 'Teams flow: blocked — not an admin');
  return false;
}

export async function generateTeams(deps: TeamsFlowDeps, requestedBy: string): Promise<void> {
  if (!(await adminOnly(requestedBy, 'generate'))) return;
  await exclusive(deps, () => generateLocked(deps, requestedBy));
}

async function loadKnownNames(): Promise<KnownNames> {
  const known: KnownNames = new Map();
  const add = (name: string, id: string) => known.set(normalizeJid(id), [...(known.get(normalizeJid(id)) ?? []), name]);
  for (const a of await loadAdmins()) add(a.name, a.userId);
  for (const [name, id] of Object.entries(await loadRegistry())) add(name, id);
  return known;
}

async function generateLocked(deps: TeamsFlowDeps, requestedBy: string): Promise<void> {
  const client = deps.client;
  if (!client) {
    await say(deps, 'הפקת קבוצות לא מוגדרת בבוט (חסר חיבור ל-TeamsBuilder)');
    return;
  }
  logger.info({ requestedBy }, 'Teams flow: generating');
  await say(deps, '⏳ מפיק קבוצות…');

  let players;
  try {
    players = (await refreshPlayerCache(client, deps.retry)).players;
  } catch (e) {
    logger.error({ errMessage: (e as Error).message }, 'Teams flow: TeamsBuilder unavailable');
    await say(deps, `לא הצלחתי להפיק קבוצות — ${RETRY_HINT}`);
    return;
  }

  const template = await loadTemplate();
  const resolution = annotateTemplate(template, players, await loadKnownNames());
  await saveTemplate(template);

  const state = await currentState(template);
  const listSlots = template.slots.filter(s => s !== null);
  const needed = TEAMS * PLAYERS_PER_TEAM;
  if (listSlots.length !== needed) {
    await say(deps, `⚠️ ברשימה ${listSlots.length} שחקנים — צריך בדיוק ${needed} כדי לחלק ל-${TEAMS} קבוצות של ${PLAYERS_PER_TEAM}.`);
    return;
  }

  // Only the 24 on the list matter here; waiting-list problems don't block teams.
  const missing = resolution.unresolved.filter(u => u.list === 'slots');
  const duplicates = resolution.duplicates.filter(d => template.slots.filter(s => s?.playerId === d.playerId).length > 1);
  if (missing.length > 0 || duplicates.length > 0) {
    await say(deps, formatMissingPlayers(missing, duplicates));
    const suggestions = resolution.suggestions.filter(s => missing.some(m => m.slot.name === s.slotName));
    if (suggestions.length > 0) {
      const id = await say(deps, formatLinkSuggestions(suggestions));
      state.linkMsg = id ? { id, links: suggestions } : null;
    }
    await saveFlowState(state);
    return;
  }

  const playerIds = listSlots.map(s => s!.playerId!) as number[];
  let response;
  try {
    response = await withRetry(() => client.generateTeams(playerIds, TEAMS), deps.retry);
  } catch (e) {
    const detail = e instanceof TeamsBuilderError && !e.retryable ? ` (${e.message})` : '';
    logger.error({ errMessage: (e as Error).message }, 'Teams flow: generation failed');
    await say(deps, `לא הצלחתי להפיק קבוצות${detail} — ${RETRY_HINT}`);
    return;
  }

  const nameById = new Map(listSlots.map(s => [s!.playerId!, s!.name]));
  const teams = toDisplayTeams(response, nameById);
  const attempt = state.attempts + 1;
  const notes: string[] = [];
  if (template.registrationOpen) notes.push('⚠️ ההרשמה עדיין פתוחה — הרשימה עוד יכולה להשתנות');
  if (state.sentCount > 0) notes.push('⚠️ כבר נשלחו קבוצות לקבוצה — אישור ישלח עדכון');
  const needsReview = players.filter(p => p.needsReview && playerIds.includes(p.id)).map(p => nameById.get(p.id) ?? p.name);
  if (needsReview.length > 0) notes.push(`ℹ️ דירוג ברירת מחדל (לא נבדק): ${needsReview.join(', ')}`);

  const id = await say(deps, formatTeamsForAdmins(teams, attempt, notes));
  state.attempts = attempt;
  state.linkMsg = null;
  state.teamsMsg = id ? { id, attempt, playerIds, playersText: formatTeamsForPlayers(teams), sent: false } : null;
  await saveFlowState(state);
  logger.info({ attempt }, 'Teams flow: teams posted to admins');
}

export async function confirmLinks(deps: TeamsFlowDeps, approvedBy: string): Promise<void> {
  if (!(await adminOnly(approvedBy, 'link'))) return;
  const client = deps.client;
  if (!client) return;
  // Everything under one lock: a 👍 that arrives while the bot is busy must leave the request as it was.
  await exclusive(deps, async () => {
    const state = await currentState(await loadTemplate());
    const links = state.linkMsg?.links ?? [];
    if (links.length === 0) return;

    const failed: string[] = [];
    for (const l of links) {
      try {
        await withRetry(() => client.link(l.playerId, l.whatsappId, l.slotName), deps.retry);
      } catch (e) {
        failed.push(`${l.slotName}: ${(e as Error).message}`);
      }
    }
    logger.info({ approvedBy, linked: links.length - failed.length, failed: failed.length }, 'Teams flow: links confirmed');
    state.linkMsg = null;
    await saveFlowState(state);
    if (failed.length > 0) {
      await say(deps, `⚠️ חלק מהקישורים נכשלו:\n${failed.map(f => `• ${f}`).join('\n')}`);
    }
    await generateLocked(deps, approvedBy);
  });
}

export async function approveTeams(deps: TeamsFlowDeps, approvedBy: string): Promise<void> {
  if (!(await adminOnly(approvedBy, 'approve'))) return;
  await exclusive(deps, async () => {
    const template = await loadTemplate();
    const state = await currentState(template);
    const teams = state.teamsMsg;
    if (!teams) {
      await say(deps, 'אין קבוצות לאישור — תייגו את הבוט ובקשו קבוצות');
      return;
    }
    if (teams.sent) {
      await say(deps, 'החלוקה הזו כבר נשלחה לקבוצה ✅');
      return;
    }
    if (!matchesList(teams.playerIds ?? [], template)) {
      logger.info({ approvedBy, attempt: teams.attempt }, 'Teams flow: approval refused — the list changed');
      await say(deps, `⚠️ הרשימה השתנתה מאז חלוקה #${teams.attempt} — לא שלחתי. ${RETRY_HINT}.`);
      return;
    }
    // Mark first, so a second 👍 arriving while we send cannot send twice.
    teams.sent = true;
    await saveFlowState(state);
    try {
      await deps.sock.sendMessage(deps.playersJid, { text: teams.playersText });
    } catch (e) {
      teams.sent = false;
      await saveFlowState(state);
      logger.error({ errMessage: (e as Error).message }, 'Teams flow: sending to players failed');
      await say(deps, `⚠️ השליחה לקבוצה נכשלה — ${APPROVE_EMOJI} שוב לניסיון נוסף`);
      return;
    }
    state.sentCount += 1;
    await saveFlowState(state);
    logger.info({ approvedBy, attempt: teams.attempt }, 'Teams flow: teams sent to players group');
    await say(deps, `✅ הקבוצות (חלוקה #${teams.attempt}) נשלחו לקבוצה`);
  });
}

/** Test hook */
export function _resetTeamsFlowLock(): void {
  busy = false;
}
