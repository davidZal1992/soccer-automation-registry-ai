// The real client and roster cache, on a real (temporary) data folder.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { TeamsBuilderClient } from './client.js';
import { loadPlayerCache, refreshPlayerCache, savePlayerCache } from './playerCache.js';

const answering = (body: string) => new TeamsBuilderClient({
  baseUrl: 'http://tb', serviceKey: 'k', fetchImpl: (async () => new Response(body, { status: 200 })) as typeof fetch,
});
const player = { id: 1, name: 'רון כהן', position: 'קשר', rating: 3, aliases: [], needsReview: false };

let cwd: string;
beforeEach(() => { cwd = process.cwd(); process.chdir(mkdtempSync(join(tmpdir(), 'bot-'))); });
afterEach(() => process.chdir(cwd));

describe('TeamsBuilder answers 200 with something unusable', () => {
  it.each(['<html>starting…</html>', '', '{"status":"ok"}'])('%j: retryable error, the saved roster is kept', async body => {
    await savePlayerCache({ fetchedAt: 'x', players: [player] });
    await expect(refreshPlayerCache(answering(body), { attempts: 1 })).rejects.toMatchObject({ retryable: true });
    expect((await loadPlayerCache()).players).toHaveLength(1);
    await expect(answering(body).generateTeams([1], 3)).rejects.toMatchObject({ retryable: true });
  });

  it('missing aliases become an empty list, from the server and from an older saved file', async () => {
    const [fromServer] = await answering(JSON.stringify([{ ...player, aliases: null }])).listPlayers();
    expect(fromServer.aliases).toEqual([]);
    await savePlayerCache({ fetchedAt: 'x', players: [{ ...player, aliases: null as unknown as string[] }] });
    expect((await loadPlayerCache()).players[0].aliases).toEqual([]);
  });
});
