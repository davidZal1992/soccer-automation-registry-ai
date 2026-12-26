import { describe, it, expect } from 'vitest';
import { planBackfill } from './backfill.js';
import type { TbPlayer } from './client.js';

let nextId = 1;
const p = (name: string, extra: Partial<TbPlayer> = {}): TbPlayer => ({
  id: nextId++, name, position: 'קשר', rating: 3, aliases: [], needsReview: false, whatsappId: null, ...extra,
});

describe('planBackfill', () => {
  it('auto-links exact normalized unique matches, including spelling variants and aliases', () => {
    const adam = p('אדם שוושן');
    const bar = p('בר לביא', { aliases: ['Bar S'] });
    const plan = planBackfill({ 'אדם שושן': '1@lid', 'Bar S': '2@lid' }, [adam, bar]);
    expect(plan.link.map(l => [l.playerId, l.whatsappId])).toEqual([[adam.id, '1@lid'], [bar.id, '2@lid']]);
    expect(plan.review).toEqual([]);
  });

  it('does not partial-match: a first name alone goes nowhere', () => {
    const plan = planBackfill({ 'אדם': '1@lid' }, [p('אדם שוושן')]);
    expect(plan.link).toEqual([]);
    expect(plan.unmatchedNames).toEqual([{ name: 'אדם', whatsappId: '1@lid' }]);
  });

  it('several display names of one id that agree are one link', () => {
    const nitai = p('איתן דרור');
    const plan = planBackfill({ 'איתן דרור': '9@lid', 'איתן  דרור!': '9@lid', 'Eitan': '9@lid' }, [nitai]);
    expect(plan.link).toHaveLength(1);
    expect(plan.link[0].matchedNames).toHaveLength(2);
  });

  it('sends an id whose names point at different players to review (the Bar Lavi / Eitan case)', () => {
    const bar = p('בר לביא');
    const nitai = p('איתן דרור');
    const plan = planBackfill({ 'בר לביא': '5@lid', 'איתן דרור': '5@lid' }, [bar, nitai]);
    expect(plan.link).toEqual([]);
    expect(plan.review).toMatchObject([{ reason: 'id_matches_several_players', whatsappId: '5@lid' }]);
  });

  it('sends a player claimed by two ids to review', () => {
    const plan = planBackfill({ 'דוד כהן': '1@lid', 'דוד  כהן': '2@lid' }, [p('דוד כהן')]);
    expect(plan.link).toEqual([]);
    expect(plan.review[0].reason).toBe('player_matches_several_ids');
  });

  it('sends a name shared by two TeamsBuilder players to review', () => {
    const plan = planBackfill({ 'יוסי לוי': '1@lid' }, [p('יוסי לוי'), p('יוסי לוי')]);
    expect(plan.link).toEqual([]);
    expect(plan.review[0].reason).toBe('ambiguous_name');
  });

  it('respects existing links', () => {
    const linked = p('בר לביא', { whatsappId: '5@lid' });
    const other = p('גרי כוכבי', { whatsappId: '7@lid' });
    const free = p('טל ארבל');
    const plan = planBackfill({ 'בר לביא': '5@lid', 'גרי כוכבי': '8@lid', 'טל ארבל': '7@lid' }, [linked, other, free]);
    expect(plan.alreadyLinked.map(l => l.playerId)).toEqual([linked.id]);
    expect(plan.review.map(r => r.reason).sort()).toEqual(['id_linked_to_other_player', 'player_linked_to_other_id']);
    expect(plan.link).toEqual([]);
  });

  it('lists players left without a WhatsApp id', () => {
    const a = p('אדם שוושן');
    const b = p('שחקן בלי וואטסאפ');
    const plan = planBackfill({ 'אדם שוושן': '1@lid' }, [a, b]);
    expect(plan.playersWithoutWhatsapp).toEqual([{ id: b.id, name: b.name }]);
  });

  it('uses the admin list when the display name is different', () => {
    const gary = p('גרי כוכבי');
    const plan = planBackfill({ 'Gary C': '6@lid' }, [gary], [{ name: 'גרי כוכבי', userId: '6@lid' }]);
    expect(plan.link).toMatchObject([{ playerId: gary.id, whatsappId: '6@lid' }]);
  });

  it('admin list and directory pointing at different players goes to review', () => {
    const plan = planBackfill({ 'בר לביא': '5@lid' }, [p('בר לביא'), p('גרי כוכבי')], [{ name: 'גרי כוכבי', userId: '5@lid' }]);
    expect(plan.link).toEqual([]);
    expect(plan.review[0].reason).toBe('id_matches_several_players');
  });

  it('marks which links rest only on a WhatsApp display name', () => {
    const plan = planBackfill({ 'בר לביא': '5@lid' }, [p('בר לביא'), p('גרי כוכבי')], [{ name: 'גרי כוכבי', userId: '6@lid' }]);
    expect(Object.fromEntries(plan.link.map(l => [l.playerName, l.fromAdminList]))).toEqual({ 'בר לביא': false, 'גרי כוכבי': true });
  });
});
