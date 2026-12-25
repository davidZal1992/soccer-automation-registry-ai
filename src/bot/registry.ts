import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';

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

// Remember a sender's WhatsApp display name -> id. Writes only when something changed.
export async function learnName(name: string | undefined, lid: string): Promise<void> {
  const clean = name?.trim();
  if (!clean || !lid) return;
  const registry = await loadRegistry();
  if (registry[clean] === lid) return;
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
    if (p.notify) {
      registry[p.notify] = p.id;
      changed = true;
    }
  }
  if (changed) {
    await saveRegistry(registry);
  }
}
