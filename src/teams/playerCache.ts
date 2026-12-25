// Local copy of the TeamsBuilder roster. Registration reads only this file, never the
// network, so a sleeping/broken TeamsBuilder can never block or slow registration.

import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';
import { TeamsBuilderClient, withRetry, type TbPlayer } from './client.js';

const DATA_DIR = './data';
const CACHE_FILE = 'teamsbuilder-players.json';

export interface PlayerCache {
  fetchedAt: string | null;
  players: TbPlayer[];
}

export async function loadPlayerCache(): Promise<PlayerCache> {
  try {
    const parsed = JSON.parse(await readFile(join(DATA_DIR, CACHE_FILE), 'utf-8')) as PlayerCache;
    return Array.isArray(parsed.players) ? parsed : { fetchedAt: null, players: [] };
  } catch {
    return { fetchedAt: null, players: [] };
  }
}

export async function savePlayerCache(cache: PlayerCache): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(join(DATA_DIR, CACHE_FILE), JSON.stringify(cache, null, 2), 'utf-8');
}

/** null when the bot is not configured to talk to TeamsBuilder (feature off). */
export function teamsBuilderClientFromEnv(): TeamsBuilderClient | null {
  const baseUrl = process.env.TEAMSBUILDER_URL;
  const serviceKey = process.env.TEAMSBUILDER_BOT_KEY;
  if (!baseUrl || !serviceKey) return null;
  return new TeamsBuilderClient({ baseUrl, serviceKey });
}

/** Fetch the roster and store it. Throws if TeamsBuilder cannot be reached. */
export async function refreshPlayerCache(
  client: TeamsBuilderClient,
  retry?: Parameters<typeof withRetry>[1],
): Promise<PlayerCache> {
  const players = await withRetry(() => client.listPlayers(), retry);
  const cache = { fetchedAt: new Date().toISOString(), players };
  await savePlayerCache(cache);
  return cache;
}
