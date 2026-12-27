// Message texts for the team-generation flow.

import type { TbTeamsResponse } from './client.js';
import type { LinkSuggestion, Resolution, Unresolved } from './resolve.js';

export const APPROVE_EMOJI = '👍';

export const RETRY_HINT = 'תייגו את הבוט ובקשו קבוצות שוב';
export const TEAMS_PROMPT = `${APPROVE_EMOJI} לאישור ושליחה לקבוצה · לחלוקה מחדש תייגו את הבוט (למשל "תעשה שוב")`;

/** Strip variation selectors and skin tones so "👍🏽" / "👍️" count as 👍. */
export function normalizeEmoji(emoji: string | null | undefined): string {
  return (emoji ?? '').replace(/[\u{FE0E}\u{FE0F}\u{1F3FB}-\u{1F3FF}]/gu, '').trim();
}

const isGoalkeeper = (position: string) => position === 'שוער' || position === 'Goalkeeper';

export interface TeamLine {
  name: string;
  goalkeeper: boolean;
  rating: number;
}

export interface DisplayTeam {
  number: number;
  average: number;
  players: TeamLine[]; // as returned (rating order)
}

/** Teams with the names as they appear on this week's list (falls back to the TeamsBuilder name). */
export function toDisplayTeams(response: TbTeamsResponse, listNameById: Map<number, string>): DisplayTeam[] {
  return response.teams.map((team, i) => ({
    number: i + 1,
    average: team.averageRating,
    players: team.players.map(p => ({
      name: listNameById.get(p.id) ?? p.name,
      goalkeeper: isGoalkeeper(p.position),
      rating: p.rating,
    })),
  }));
}

/** 4 → "4", 3.5 → "3.5" */
export function formatRating(rating: number): string {
  return Number.isInteger(rating) ? String(rating) : rating.toFixed(1);
}

// The glove goes at the END of the line: in a right-to-left WhatsApp message that is the left side.
function teamLines(team: DisplayTeam, ordered: TeamLine[], withRatings: boolean): string[] {
  const lines = ordered.map(p => {
    const label = withRatings ? `${p.name} (${formatRating(p.rating)})` : p.name;
    return p.goalkeeper ? `${label} 🧤` : label;
  });
  if (!team.players.some(p => p.goalkeeper)) lines.push('(אין שוער)');
  return lines;
}

/** For the admins: each player's rating, team averages and the spread between teams. */
export function formatTeamsForAdmins(teams: DisplayTeam[], attempt: number, notes: string[] = []): string {
  const lines: string[] = [`⚽ קבוצות — חלוקה #${attempt}`, ''];
  for (const team of teams) {
    const ordered = [...team.players.filter(p => p.goalkeeper), ...team.players.filter(p => !p.goalkeeper)];
    lines.push(`*קבוצה ${team.number}* — ממוצע ${team.average.toFixed(2)}`, ...teamLines(team, ordered, true), '');
  }
  const avgs = teams.map(t => t.average);
  lines.push(`פער בין הקבוצות: ${(Math.max(...avgs) - Math.min(...avgs)).toFixed(2)}`);
  for (const n of notes) lines.push(n);
  lines.push('', TEAMS_PROMPT);
  return lines.join('\n');
}

/** For the players group: the same teams with ratings and averages, without the admin-only lines. */
export function formatTeamsForPlayers(teams: DisplayTeam[]): string {
  const lines: string[] = ['⚽ הקבוצות להערב', ''];
  for (const team of teams) {
    const ordered = [...team.players.filter(p => p.goalkeeper), ...team.players.filter(p => !p.goalkeeper)];
    lines.push(`*קבוצה ${team.number}* — ממוצע ${team.average.toFixed(2)}`, ...teamLines(team, ordered, true), '');
  }
  return lines.join('\n').trimEnd();
}

const REASON_TEXT: Record<Unresolved['reason'], string> = {
  not_found: 'לא קיים ב-TeamsBuilder',
  ambiguous_name: 'כמה שחקנים בשם הזה',
  whatsapp_not_linked: 'מספר וואטסאפ לא מקושר',
  name_linked_to_other_whatsapp: 'השם מקושר למספר אחר',
};

function where(u: Unresolved): string {
  return u.list === 'slots' ? `מקום ${u.index + 1}` : 'המתנה';
}

/** Players on the list without a TeamsBuilder id: the admins must fix them before teams are made. */
export function formatMissingPlayers(missing: Unresolved[], duplicates: Resolution['duplicates']): string {
  const lines: string[] = ['⚠️ אי אפשר להפיק קבוצות — יש שחקנים שלא מזוהים ב-TeamsBuilder:'];
  for (const u of missing) {
    const cands = u.reason === 'ambiguous_name' || u.reason === 'name_linked_to_other_whatsapp'
      ? ` (${u.candidates.map(c => `${c.name} #${c.id}`).join(', ')})`
      : '';
    lines.push(`• ${u.slot.name} — ${where(u)}, ${REASON_TEXT[u.reason]}${cands}`);
  }
  for (const d of duplicates) {
    lines.push(`• ${d.names.join(' + ')} — אותו שחקן ב-TeamsBuilder (#${d.playerId}) מופיע פעמיים`);
  }
  lines.push('', `תקנו (הוספה ב-TeamsBuilder / תיקון שם ברשימה) ואז ${RETRY_HINT}.`);
  return lines.join('\n');
}

/** Unknown WhatsApp ids whose name matches exactly one unlinked player: ask before linking. */
export function formatLinkSuggestions(suggestions: LinkSuggestion[]): string {
  const lines = ['🔗 שחקנים שנרשמו ממספר וואטסאפ שעוד לא מקושר — לקשר?'];
  for (const s of suggestions) {
    const seenAs = s.otherNames.length > 0 ? ` · בוואטסאפ: ${s.otherNames.slice(0, 3).join(' / ')}` : '';
    lines.push(`• ${s.slotName} ← ${s.playerName} (#${s.playerId})${seenAs}`);
  }
  lines.push('אם מישהו נרשם על ידי חבר — אל תאשרו, זה המספר של החבר.');
  lines.push('', `${APPROVE_EMOJI} על ההודעה הזו לאישור כל הקישורים והפקת קבוצות.`);
  return lines.join('\n');
}
