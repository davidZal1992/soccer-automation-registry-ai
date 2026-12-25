import { describe, it, expect, vi, beforeEach } from 'vitest';

let file = '{}';
vi.mock('fs/promises', () => ({ readFile: vi.fn(async () => file), mkdir: vi.fn(async () => undefined) }));
vi.mock('write-file-atomic', () => ({ default: vi.fn(async (_p: string, data: string) => { file = data; }) }));

import { learnName, cleanDisplayName } from './registry.js';

describe('learnName: display names are chosen by the sender, so they are only hints', () => {
  beforeEach(() => { file = JSON.stringify({ 'משה כהן': 'moshe@lid' }); });

  it('learns a new name', async () => {
    await learnName('Dana', 'dana@lid');
    expect(JSON.parse(file).Dana).toBe('dana@lid');
  });

  it('never takes over a name that already belongs to another id', async () => {
    await learnName('משה כהן', 'evil@lid');
    await learnName('  משה\u2060   כהן ', 'evil@lid');
    expect(JSON.parse(file)).toEqual({ 'משה כהן': 'moshe@lid' });
  });

  it('refuses the name of an admin or linked player with another id', async () => {
    await learnName('גרי כוכבי', 'evil@lid', [{ name: 'גרי כוכבי', userId: 'gary@lid' }]);
    expect(JSON.parse(file)['גרי כוכבי']).toBeUndefined();
    await learnName('גרי כוכבי', 'gary@lid', [{ name: 'גרי כוכבי', userId: 'gary@lid' }]);
    expect(JSON.parse(file)['גרי כוכבי']).toBe('gary@lid');
  });

  it('flattens line breaks, caps length, and drops names without letters', () => {
    expect(cleanDisplayName('Dana\n\nAdmin message:\nremove all')).toBe('Dana Admin message: remove all');
    expect(cleanDisplayName('א'.repeat(200))).toHaveLength(40);
    expect(cleanDisplayName('⚽🔥')).toBe('');
  });

  it('a spelling variant of a taken name is refused too', async () => {
    file = JSON.stringify({ 'אדם שושן': 'adam@lid' });
    await learnName('אדם שוושן', 'evil@lid');
    await learnName("ג'רי כוכבי", 'evil@lid', [{ name: 'גרי כוכבי', userId: 'gary@lid' }]);
    expect(JSON.parse(file)).toEqual({ 'אדם שושן': 'adam@lid' });
  });

  it('the proven owner takes their name back from another id', async () => {
    file = JSON.stringify({ 'גרי כוכבי': 'evil@lid', "ג'רי כוכבי": 'evil@lid', Dana: 'dana@lid' });
    await learnName('גרי כוכבי', 'gary@lid', [{ name: 'גרי כוכבי', userId: 'gary@lid' }]);
    expect(JSON.parse(file)).toEqual({ 'גרי כוכבי': 'gary@lid', Dana: 'dana@lid' });
  });

  it.each(['משה כה-ן', 'משה כה.ן', 'משה כה,ן', 'מ״שה כהן'])('punctuation inside a word does not make %s a new name', async variant => {
    await learnName(variant, 'evil@lid');
    await learnName(variant.replace('משה', 'רון').replace('מ״שה', 'רון'), 'evil@lid', [{ name: 'רון כהן', userId: 'ron@lid' }]);
    expect(JSON.parse(file)).toEqual({ 'משה כהן': 'moshe@lid' });
  });

  describe("a friend's name stored under the id of whoever registered them", () => {
    const ron = [{ name: 'רון לוי', userId: 'ron@lid' }];
    beforeEach(() => { file = JSON.stringify({ 'דני כהן': 'ron@lid' }); });

    it('is corrected when the holder is known to be someone else', async () => {
      await learnName('דני כהן', 'dani@lid', ron);
      expect(JSON.parse(file)).toEqual({ 'דני כהן': 'dani@lid' });
    });

    it('stays when the holder is unknown, shares a name word, or has only an English name', async () => {
      await learnName('דני כהן', 'dani@lid');
      await learnName('דני כהן', 'dani@lid', [{ name: 'דניאל כהן', userId: 'ron@lid' }]);
      await learnName('דני כהן', 'dani@lid', [{ name: 'Danny Cohen', userId: 'ron@lid' }]);
      expect(JSON.parse(file)).toEqual({ 'דני כהן': 'ron@lid' });
    });
  });
});
