import { describe, it, expect, vi } from 'vitest';
vi.mock('../config/env.js', () => ({ config: { logLevel: 'silent', groupJids: {} } }));
import { annotateTemplate } from './resolve.js';
import type { TbPlayer } from './client.js';
import type { PlayerSlot, TemplateState } from '../types.js';

const tb = (id: number, name: string, extra: Partial<TbPlayer> = {}): TbPlayer => ({
  id, name, position: 'קשר', rating: 3, aliases: [], needsReview: false, whatsappId: null, ...extra,
});
const slot = (name: string, userId = '', extra: Partial<PlayerSlot> = {}): PlayerSlot => ({
  name, userId, isLaundry: false, isEquipment: false, isReserve: false, ...extra,
});
const template = (slots: (PlayerSlot | null)[], waitingList: PlayerSlot[] = []): TemplateState => ({
  weekOf: '2026-12-19', warmupTime: '20:30', startTime: '20:45', commitmentTime: '22:45',
  slots: [...slots, ...new Array(24 - slots.length).fill(null)], waitingList,
  registrationOpen: false, firstApprovalDone: true,
});

describe('annotateTemplate', () => {
  it('resolves a registered player by WhatsApp id even when the list name differs', () => {
    const t = template([slot('בר', '111:5@lid')]);
    const r = annotateTemplate(t, [tb(1, 'בר לביא', { whatsappId: '111@lid' })]);
    expect(t.slots[0]!.playerId).toBe(1);
    expect(r.unresolved).toEqual([]);
  });

  it('resolves override/manual players (no WhatsApp id) by exact normalized name or alias', () => {
    const t = template([slot('אדם שושן'), slot('Eitan')]);
    annotateTemplate(t, [tb(1, 'אדם שוושן', { whatsappId: '1@lid' }), tb(2, 'איתן דרור', { aliases: ['Eitan'] })]);
    expect(t.slots[0]!.playerId).toBe(1);
    expect(t.slots[1]!.playerId).toBe(2);
  });

  it('never auto-links an unknown WhatsApp id by name — it becomes a suggestion', () => {
    const t = template([slot('איתן דרור', '999@lid')]);
    const r = annotateTemplate(t, [tb(2, 'איתן דרור')]);
    expect(t.slots[0]!.playerId).toBeUndefined();
    expect(r.suggestions).toEqual([{ slotName: 'איתן דרור', whatsappId: '999@lid', otherNames: [], playerId: 2, playerName: 'איתן דרור' }]);
    expect(r.unresolved[0].reason).toBe('whatsapp_not_linked');
  });

  it('does not suggest a player already linked to a different WhatsApp id (the Bar/Eitan trap)', () => {
    const t = template([slot('בר לביא', '555@lid')]);
    const r = annotateTemplate(t, [tb(1, 'בר לביא', { whatsappId: '111@lid' })]);
    expect(t.slots[0]!.playerId).toBeUndefined();
    expect(r.suggestions).toEqual([]);
    expect(r.unresolved[0].reason).toBe('name_linked_to_other_whatsapp');
  });

  it('reports missing and ambiguous players', () => {
    const t = template([slot('שחקן חדש'), slot('יוסי לוי')]);
    const r = annotateTemplate(t, [tb(1, 'יוסי לוי'), tb(2, 'יוסי לוי')]);
    expect(r.unresolved.map(u => [u.slot.name, u.reason])).toEqual([['שחקן חדש', 'not_found'], ['יוסי לוי', 'ambiguous_name']]);
    expect(t.slots[1]!.playerId).toBeUndefined();
  });

  it('does not partial-match a first name', () => {
    const t = template([slot('אדם')]);
    const r = annotateTemplate(t, [tb(1, 'אדם שוושן')]);
    expect(r.unresolved[0].reason).toBe('not_found');
  });

  it('clears a stale id when the player no longer resolves', () => {
    const t = template([slot('שחקן', '', { playerId: 77 })]);
    annotateTemplate(t, [tb(1, 'מישהו אחר')]);
    expect(t.slots[0]!.playerId).toBeUndefined();
  });

  it('flags the same player twice on the list (self-registered + override spelling)', () => {
    const t = template([slot('בר', '111@lid'), slot('בר לביא')]);
    const r = annotateTemplate(t, [tb(1, 'בר לביא', { whatsappId: '111@lid' })]);
    expect(r.duplicates).toEqual([{ playerId: 1, names: ['בר', 'בר לביא'] }]);
  });

  it('covers the waiting list too', () => {
    const t = template([], [slot('אדם שוושן')]);
    annotateTemplate(t, [tb(1, 'אדם שוושן')]);
    expect(t.waitingList[0].playerId).toBe(1);
  });

  describe('a player registers a friend, so the entry carries the sender WhatsApp id', () => {
    const ron = tb(1, 'רון כהן', { whatsappId: 'ron@lid' });

    it('friend in the DB: gets the friend id, not the sender id', () => {
      const t = template([slot('משה לוי', 'ron@lid')]);
      const r = annotateTemplate(t, [ron, tb(2, 'משה לוי')]);
      expect(t.slots[0]!.playerId).toBe(2);
      expect(r.suggestions).toEqual([]); // and the sender's WhatsApp is never offered for the friend
    });

    it('same family name is still a different person', () => {
      const t = template([slot('משה כהן', 'ron@lid')]);
      annotateTemplate(t, [ron, tb(2, 'משה כהן')]);
      expect(t.slots[0]!.playerId).toBe(2);
    });

    it('friend not in the DB: reported missing instead of using the sender', () => {
      const t = template([slot('משה כהן', 'ron@lid')]);
      const r = annotateTemplate(t, [ron]);
      expect(t.slots[0]!.playerId).toBeUndefined();
      expect(r.unresolved[0].reason).toBe('not_found');
    });

    it('a small spelling difference is still the sender himself', () => {
      const t = template([slot('דודו ברענון', 'd@lid')]);
      annotateTemplate(t, [tb(3, 'דודו ברנון', { whatsappId: 'd@lid' })]);
      expect(t.slots[0]!.playerId).toBe(3);
    });
  });
});
