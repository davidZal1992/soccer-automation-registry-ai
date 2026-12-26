// Hebrew name matching for admin commands.
//
// Admins type names by ear, so the same player shows up as both כתיב חסר and
// כתיב מלא — "אדם שושן" vs "אדם שוושן". Exact equality drops those on the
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
 * name, so "אדם" and "שושן" both match "אדם שושן". Callers must treat this as
 * a match only when exactly one candidate hits — see findPlayerForRemoval.
 */
export function nameMatchesPartially(candidate: string | undefined, query: string | undefined): boolean {
  if (!candidate || !query) return false;
  const queryTokens = nameTokens(query);
  const candidateTokens = nameTokens(candidate);
  if (queryTokens.length === 0 || candidateTokens.length === 0) return false;
  return queryTokens.every(t => candidateTokens.includes(t));
}

function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [ra, rb] = [a.slice(i), b.slice(i)];
  return ra.slice(1) === rb.slice(1) || ra.slice(1) === rb || ra === rb.slice(1);
}

/**
 * Could two names belong to one person? Every word of the shorter name must appear in the longer one,
 * allowing one letter of difference in longer words ("דודו ברענון" / "דודו ברנון", "בר" / "בר לביא").
 * A shared family name alone is not enough: "רון כהן" and "משה כהן" are different people.
 */
export function couldBeSamePerson(a: string, b: string): boolean {
  const [short, long] = [nameTokens(a), nameTokens(b)].sort((x, y) => x.length - y.length);
  return short.length > 0 && short.every(s => long.some(l => withinOneEdit(s, l)));
}

// Loose name key: ignore geresh/quotes/punctuation and extra spaces, so "ג׳רי כוכבי" matches "גרי כוכבי".
export function nameKey(name: string): string {
  return name.replace(/[׳'`"״.,\-]/g, '').replace(/\s+/g, ' ').trim();
}

/** Could any reader of the name directory treat these as one name? Readers compare by either key, so check both. */
export function sameDirectoryName(a: string, b: string): boolean {
  return normalizeHebrewName(a) === normalizeHebrewName(b)
    || nameKey(a) === nameKey(b)
    || normalizeHebrewName(nameKey(a)) === normalizeHebrewName(nameKey(b));
}
