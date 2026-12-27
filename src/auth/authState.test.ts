import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { useJsonAuthState } from './authState.js';

describe('useJsonAuthState message secrets', () => {
  const now = Math.floor(Date.now() / 1000);
  const record = (ageDays: number) => ({ secret: Buffer.alloc(32, 1), timestampS: now - ageDays * 86400 });

  it('keeps recent secrets across a restart and drops ones too old to be edited', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'auth-'));
    const { state } = await useJsonAuthState(dir);
    await state.keys.set({ 'message-secret': { old: record(40), fresh: record(1) } });
    const { state: again } = await useJsonAuthState(dir);
    const got = await again.keys.get('message-secret', ['old', 'fresh']);
    expect(Object.keys(got)).toEqual(['fresh']);
    expect(Buffer.from(got.fresh.secret).equals(Buffer.alloc(32, 1))).toBe(true);
  });

  it('never drops session keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'auth-'));
    const { state } = await useJsonAuthState(dir);
    await state.keys.set({ session: { a: Buffer.from('s') }, 'message-secret': { old: record(40) } });
    const { state: again } = await useJsonAuthState(dir);
    expect(Object.keys(await again.keys.get('session', ['a']))).toEqual(['a']);
  });
});
