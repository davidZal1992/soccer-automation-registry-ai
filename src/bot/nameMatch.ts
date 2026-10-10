// Hebrew name matching for admin commands.
//
// Admins type names by ear, so the same player shows up as both כתיב חסר and
// כתיב מלא — "אדם סויסה" vs "אדם סוויסה". Exact equality drops those on the
// floor, so compare on a normalized form instead.

const FINAL_FORMS: Record<string, string> = {
  'ך': 'כ',
  'ם': 'מ',
  'ן': 'נ',
  'ף': 'פ',
  'ץ': 'צ',
};

export function normalizeHebrewName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[֑-ׇ]/g, '') // niqqud and cantillation marks
    .replace(/[׳״'"`]/g, '') // geresh, gershayim, stray quotes
    .replace(/[^\p{L}\s]/gu, ' ') // punctuation, emoji, and slot numbering ("24. ")
    .split('')
    .map(c => FINAL_FORMS[c] ?? c) // final letters compare equal to their base form
    .join('')
    .replace(/ו{2,}/g, 'ו') // full vs defective spelling
    .replace(/י{2,}/g, 'י')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function namesMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeHebrewName(a);
  const nb = normalizeHebrewName(b);
  return na.length > 0 && na === nb;
}

export function nameTokens(raw: string): string[] {
  const normalized = normalizeHebrewName(raw);
  return normalized ? normalized.split(' ') : [];
}

/**
 * Partial match: every word the admin typed appears somewhere in the candidate
 * name, so "אדם" and "סויסה" both match "אדם סויסה". Callers must treat this as
 * a match only when exactly one candidate hits — see findPlayerForRemoval.
 */
export function nameMatchesPartially(candidate: string | undefined, query: string | undefined): boolean {
  if (!candidate || !query) return false;
  const queryTokens = nameTokens(query);
  const candidateTokens = nameTokens(candidate);
  if (queryTokens.length === 0 || candidateTokens.length === 0) return false;
  return queryTokens.every(t => candidateTokens.includes(t));
}
