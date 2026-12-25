import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileCacheStore } from './fileCacheStore.js';

const file = async () => join(await mkdtemp(join(tmpdir(), 'cache-')), 'c.json');
afterEach(() => { vi.useRealTimers(); });

describe('FileCacheStore', () => {
  it('still has the entries after a restart', async () => {
    const p = await file();
    const a = new FileCacheStore(p, 1000_000);
    await Promise.all([a.set('x', { n: 1 }), a.set('y', 'k')]);
    await a.del('y');
    const b = new FileCacheStore(p, 1000_000);
    expect(await b.get('x')).toEqual({ n: 1 });
    expect(await b.get('y')).toBeUndefined();
  });

  it('drops entries after their lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = new FileCacheStore(await file(), 1000);
    await s.set('x', 1);
    vi.setSystemTime(Date.now() + 1001);
    expect(await s.get('x')).toBeUndefined();
  });

  it('works when the file does not exist yet', async () => {
    const p = await file();
    expect(await new FileCacheStore(p, 1000).get('x')).toBeUndefined();
    expect(await readdir(join(p, '..'))).toEqual([]);
  });
});
