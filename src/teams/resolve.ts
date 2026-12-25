// Map list slots to TeamsBuilder player ids.
//
//  - A slot with a WhatsApp id resolves through that id's link in TeamsBuilder, unless the name on the list is
//    clearly another person (a player registered a friend) — then by the friend's exact name. If the id is
//    not linked but the name matches exactly one unlinked player, that is a *suggestion* for the
//    admins to confirm — never an automatic link (a wrong guess put איתן דרור on Bar Lavi's account).
//  - A slot without a WhatsApp id (pasted override list, admin manual add) resolves by an exact
//    normalized name/alias match to exactly one player.

import { couldBeSamePerson, normalizeHebrewName } from '../bot/nameMatch.js';
import { normalizeJid } from '../utils/helpers.js';
import type { PlayerSlot, TemplateState } from '../types.js';
import type { TbPlayer } from './client.js';

export interface SlotRef {
  list: 'slots' | 'waiting';
  index: number; // 0-based
  slot: PlayerSlot;
}

export interface LinkSuggestion {
  slotName: string;
  whatsappId: string;
  otherNames: string[]; // other names seen on this WhatsApp id, so the admins can tell whose it is
  playerId: number;
  playerName: string;
}

export interface Unresolved extends SlotRef {
  // why the slot has no id, for the admins' message
  reason: 'not_found' | 'ambiguous_name' | 'whatsapp_not_linked' | 'name_linked_to_other_whatsapp';
  candidates: { id: number; name: string }[];
}

export interface Resolution {
  unresolved: Unresolved[];
  suggestions: LinkSuggestion[];
  duplicates: { playerId: number; names: string[] }[];
}

export function slotRefs(template: TemplateState): SlotRef[] {
  const refs: SlotRef[] = [];
  template.slots.forEach((slot, index) => slot && refs.push({ list: 'slots', index, slot }));
  template.waitingList.forEach((slot, index) => refs.push({ list: 'waiting', index, slot }));
  return refs;
}

export function buildNameIndex(players: TbPlayer[]): Map<string, TbPlayer[]> {
  const index = new Map<string, TbPlayer[]>();
  for (const p of players) {
    const keys = new Set([p.name, ...(p.aliases ?? [])].map(normalizeHebrewName).filter(Boolean));
    for (const k of keys) index.set(k, [...(index.get(k) ?? []), p]);
  }
  return index;
}

/** WhatsApp id -> every name the bot knows for it (admin list, directory). Only ever used for suggestions. */
export type KnownNames = Map<string, string[]>;

/** Sets slot.playerId wherever it can be resolved (clears it where it no longer can). Mutates template. */
export function annotateTemplate(template: TemplateState, players: TbPlayer[], knownNames: KnownNames = new Map()): Resolution {
  const byWhatsapp = new Map(players.filter(p => p.whatsappId).map(p => [normalizeJid(p.whatsappId!), p]));
  const byName = buildNameIndex(players);
  const resolution: Resolution = { unresolved: [], suggestions: [], duplicates: [] };

  for (const ref of slotRefs(template)) {
    const { slot } = ref;
    let nameHits = byName.get(normalizeHebrewName(slot.name)) ?? [];
    if (nameHits.length === 0 && slot.userId) {
      // List name unknown to TeamsBuilder: try the other names of the same WhatsApp id (still needs an admin's 👍)
      const others = knownNames.get(normalizeJid(slot.userId)) ?? [];
      nameHits = [...new Set(others.flatMap(n => byName.get(normalizeHebrewName(n)) ?? []))];
    }
    const candidates = nameHits.map(p => ({ id: p.id, name: p.name }));

    if (slot.userId) {
      const linked = byWhatsapp.get(normalizeJid(slot.userId));
      const named = byName.get(normalizeHebrewName(slot.name)) ?? [];
      const isLinkedPlayer = linked && (named.includes(linked)
        || (named.length === 0 && [linked.name, ...(linked.aliases ?? [])].some(n => couldBeSamePerson(n, slot.name))));
      if (linked && isLinkedPlayer) {
        slot.playerId = linked.id;
        continue;
      }
      if (linked) {
        // The WhatsApp id belongs to someone else — a player who registered a friend. Go by the friend's name only.
        if (named.length === 1) {
          slot.playerId = named[0].id;
        } else {
          delete slot.playerId;
          resolution.unresolved.push({
            ...ref, reason: named.length > 1 ? 'ambiguous_name' : 'not_found', candidates: named.map(p => ({ id: p.id, name: p.name })),
          });
        }
        continue;
      }
      delete slot.playerId;
      if (nameHits.length === 1 && !nameHits[0].whatsappId) {
        resolution.suggestions.push({
          slotName: slot.name,
          whatsappId: normalizeJid(slot.userId),
          otherNames: (knownNames.get(normalizeJid(slot.userId)) ?? []).filter(n => normalizeHebrewName(n) !== normalizeHebrewName(slot.name)),
          playerId: nameHits[0].id,
          playerName: nameHits[0].name,
        });
        resolution.unresolved.push({ ...ref, reason: 'whatsapp_not_linked', candidates });
      } else if (nameHits.length === 1) {
        resolution.unresolved.push({ ...ref, reason: 'name_linked_to_other_whatsapp', candidates });
      } else {
        resolution.unresolved.push({ ...ref, reason: nameHits.length > 1 ? 'ambiguous_name' : 'not_found', candidates });
      }
      continue;
    }

    if (nameHits.length === 1) {
      slot.playerId = nameHits[0].id;
    } else {
      delete slot.playerId;
      resolution.unresolved.push({ ...ref, reason: nameHits.length > 1 ? 'ambiguous_name' : 'not_found', candidates });
    }
  }

  const namesById = new Map<number, string[]>();
  for (const { slot } of slotRefs(template)) {
    if (slot.playerId !== undefined) namesById.set(slot.playerId, [...(namesById.get(slot.playerId) ?? []), slot.name]);
  }
  for (const [playerId, names] of namesById) {
    if (names.length > 1) resolution.duplicates.push({ playerId, names });
  }
  return resolution;
}
