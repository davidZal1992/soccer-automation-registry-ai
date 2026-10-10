import { describe, it, expect, vi } from 'vitest';
import type { TemplateState } from '../types.js';

vi.mock('../config/env.js', () => ({
  config: {
    anthropicApiKey: 'test-key',
    logLevel: 'silent',
    groupJids: { players: 'g1@g.us', registry: 'g2@g.us', test: 'g3@g.us' },
  },
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create: vi.fn(), parse: vi.fn() };
  },
}));

const { findPlayerForRemoval } = await import('./admin.js');
const { looksLikePastedTemplate } = await import('./claude.js');

function templateWith(slot0: Partial<TemplateState['slots'][number]> | null): TemplateState {
  return {
    weekOf: '2026-08-22',
    warmupTime: '20:45',
    startTime: '21:00',
    commitmentTime: '22:45',
    slots: [slot0 as TemplateState['slots'][number], ...Array(23).fill(null)],
    waitingList: [],
    registrationOpen: false,
    firstApprovalDone: false,
  } as TemplateState;
}

// Mirrors production state at the time of the bug report.
const equipmentGuy = {
  name: 'אדם סויסה',
  userId: '131550603645067@lid',
  isLaundry: false,
  isEquipment: true,
  isReserve: false,
};

describe('findPlayerForRemoval', () => {
  it('finds a player whose name was typed with a spelling variant', () => {
    const template = templateWith(equipmentGuy);
    const result = findPlayerForRemoval(template, { name: 'אדם סוויסה' });
    expect(result.slotIndex).toBe(0);
  });

  it('falls back to the role when the name misses (the reported failure)', () => {
    const template = templateWith(equipmentGuy);
    const result = findPlayerForRemoval(template, { name: 'שם שגוי לגמרי', role: 'equipment' });
    expect(result.slotIndex).toBe(0);
  });

  it('still matches by role alone', () => {
    const template = templateWith(equipmentGuy);
    expect(findPlayerForRemoval(template, { role: 'equipment' }).slotIndex).toBe(0);
  });

  it('does not match the wrong role', () => {
    const template = templateWith(equipmentGuy);
    const result = findPlayerForRemoval(template, { role: 'laundry' });
    expect(result.slotIndex).toBe(-1);
    expect(result.waitingListIndex).toBe(-1);
  });

  it('reports no match when the player is genuinely absent', () => {
    const template = templateWith(null);
    const result = findPlayerForRemoval(template, { name: 'אדם סויסה', role: 'equipment' });
    expect(result.slotIndex).toBe(-1);
    expect(result.waitingListIndex).toBe(-1);
  });

  it('resolves a first-name-only command when it is unambiguous', () => {
    const template = templateWith(equipmentGuy);
    expect(findPlayerForRemoval(template, { name: 'אדם' }).slotIndex).toBe(0);
  });

  it('resolves a surname-only command when it is unambiguous', () => {
    const template = templateWith(equipmentGuy);
    expect(findPlayerForRemoval(template, { name: 'סויסה' }).slotIndex).toBe(0);
  });

  it('refuses to guess when a partial name matches two players', () => {
    const template = templateWith(equipmentGuy);
    template.slots[1] = { ...equipmentGuy, name: 'אושר סויסה', userId: '174732171300934@lid', isEquipment: false };
    const result = findPlayerForRemoval(template, { name: 'סויסה' });
    expect(result.slotIndex).toBe(-1);
    expect(result.waitingListIndex).toBe(-1);
    expect(result.ambiguousNames).toEqual(['אדם סויסה', 'אושר סויסה']);
  });

  it('prefers an exact match over an ambiguous partial one', () => {
    const template = templateWith(equipmentGuy);
    template.slots[1] = { ...equipmentGuy, name: 'אושר סויסה', userId: '174732171300934@lid', isEquipment: false };
    const result = findPlayerForRemoval(template, { name: 'אושר סויסה' });
    expect(result.slotIndex).toBe(1);
    expect(result.ambiguousNames).toEqual([]);
  });

  it('finds a player in the waiting list by spelling variant', () => {
    const template = templateWith(null);
    template.waitingList = [{ ...equipmentGuy, isEquipment: false }];
    const result = findPlayerForRemoval(template, { name: 'אדם סוויסה' });
    expect(result.waitingListIndex).toBe(0);
  });
});

const PASTED_TEMPLATE = `כדורגל מוצ"ש 22/08

חימום: 20:45
התחלה: 21:00
התחייבות עד: 22:45

1.
2. ___
3. ___
4. ___
5. ___
6. ___
24. אדם סויסה (כביסה)___

*כביסה מספר 24*`;

describe('looksLikePastedTemplate', () => {
  it('recognizes a bare pasted template with no instruction phrase', () => {
    expect(looksLikePastedTemplate(PASTED_TEMPLATE)).toBe(true);
  });

  it('ignores ordinary admin commands', () => {
    expect(looksLikePastedTemplate('תסיר את אדם סויסה')).toBe(false);
    expect(looksLikePastedTemplate('הצג רשימה')).toBe(false);
    expect(looksLikePastedTemplate('חימום 20:30')).toBe(false);
  });
});
