import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';
import { couldBeSamePerson, nameTokens, sameDirectoryName } from './nameMatch.js';
import { stripInvisible, normalizeJid } from '../utils/helpers.js';

const DATA_DIR = './data';
const REGISTRY_FILE = 'player-registry.json';

type Registry = Record<string, string>;

async function ensureDataDir(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
}

export async function loadRegistry(): Promise<Registry> {
  await ensureDataDir();
  try {
    const data = await readFile(join(DATA_DIR, REGISTRY_FILE), 'utf-8');
    return JSON.parse(data) as Registry;
  } catch {
    return {};
  }
}

export async function saveRegistry(registry: Registry): Promise<void> {
  await ensureDataDir();
  await writeFile(join(DATA_DIR, REGISTRY_FILE), JSON.stringify(registry, null, 2), 'utf-8');
}

export async function updateRegistry(name: string, lid: string): Promise<void> {
  const registry = await loadRegistry();
  registry[name] = lid;
  await saveRegistry(registry);
}

/** Display names are free text chosen by the sender: one line, bounded, and must contain a letter. */
export function cleanDisplayName(name: string | undefined): string {
  const clean = stripInvisible((name ?? '').replace(/[\p{Cc}\s]+/gu, ' ')).replace(/ +/g, ' ').trim().slice(0, 40).trim();
  return /\p{L}/u.test(clean) ? clean : '';
}

type KnownPerson = { name: string; userId: string };

/**
 * Is this directory entry provably wrong? True when its id belongs to a known person (admin or linked player) whose
 * names share nothing with it — e.g. a friend's name stored under the id of whoever registered them.
 * Only full Hebrew names are judged: a short or English display name says nothing either way.
 */
function isMisfiled(name: string, id: string, knownPeople: KnownPerson[]): boolean {
  const isFullHebrew = (n: string) => /[א-ת]/.test(n) && nameTokens(n).length >= 2;
  const holderNames = knownPeople.filter(p => normalizeJid(p.userId) === normalizeJid(id)).map(p => p.name);
  if (!isFullHebrew(name) || !holderNames.some(isFullHebrew)) return false;
  const tokens = nameTokens(name);
  return holderNames.every(n => !couldBeSamePerson(n, name) && !nameTokens(n).some(t => tokens.includes(t)));
}

/**
 * Remember a sender's WhatsApp display name -> id, as a hint only. Anyone can set their display name to another
 * player's name, so it never takes a name (or a spelling variant of it) held by another id or a known person.
 * Only a known person — admin or linked player — can take their own name back; a misfiled entry holds nothing.
 */
export async function learnName(
  name: string | undefined, lid: string, knownPeople: KnownPerson[] = [],
): Promise<void> {
  const clean = cleanDisplayName(name);
  if (!clean || !lid) return;
  const owners = knownPeople.filter(p => sameDirectoryName(p.name, clean));
  if (owners.some(p => normalizeJid(p.userId) !== lid)) return;
  const registry = await loadRegistry();
  const takenByOthers = Object.keys(registry).filter(n => sameDirectoryName(n, clean) && normalizeJid(registry[n]) !== lid);
  if (owners.length === 0 && takenByOthers.some(n => !isMisfiled(n, registry[n], knownPeople))) return;
  if (takenByOthers.length === 0 && Object.hasOwn(registry, clean)) return;
  for (const n of takenByOthers) delete registry[n];
  registry[clean] = lid;
  await saveRegistry(registry);
}

export async function lookupLid(name: string): Promise<string | null> {
  const registry = await loadRegistry();
  return registry[name] ?? null;
}

export async function bulkUpdateFromParticipants(
  participants: Array<{ id: string; notify?: string }>
): Promise<void> {
  const registry = await loadRegistry();
  let changed = false;
  for (const p of participants) {
    const clean = cleanDisplayName(p.notify);
    if (clean && !Object.keys(registry).some(n => sameDirectoryName(n, clean))) {
      registry[clean] = p.id;
      changed = true;
    }
  }
  if (changed) {
    await saveRegistry(registry);
  }
}
