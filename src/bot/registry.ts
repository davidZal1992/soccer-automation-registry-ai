import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';
import { normalizeHebrewName } from './nameMatch.js';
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

/**
 * Remember a sender's WhatsApp display name -> id, as a hint only. Anyone can set their display name to another
 * player's name, so it never takes a name (or a spelling variant of it) held by another id or a known person.
 * Only a known person — admin or linked player — can take their own name back.
 */
export async function learnName(
  name: string | undefined, lid: string, knownPeople: Array<{ name: string; userId: string }> = [],
): Promise<void> {
  const clean = cleanDisplayName(name);
  if (!clean || !lid) return;
  const key = normalizeHebrewName(clean); // the loosest form any reader of the directory compares by
  const owners = knownPeople.filter(p => normalizeHebrewName(p.name) === key);
  if (owners.some(p => normalizeJid(p.userId) !== lid)) return;
  const registry = await loadRegistry();
  const takenByOthers = Object.keys(registry).filter(n => normalizeHebrewName(n) === key && normalizeJid(registry[n]) !== lid);
  if (takenByOthers.length > 0 && owners.length === 0) return;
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
    const key = normalizeHebrewName(clean);
    if (clean && !Object.keys(registry).some(n => normalizeHebrewName(n) === key)) {
      registry[clean] = p.id;
      changed = true;
    }
  }
  if (changed) {
    await saveRegistry(registry);
  }
}
