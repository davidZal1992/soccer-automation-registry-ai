// Plan the one-time link of the bot's player-registry.json (display name -> WhatsApp id)
// to TeamsBuilder players. Only exact-normalized, unique, conflict-free matches are
// auto-linked; everything else is listed for an admin to review. Never guess identities.

import { normalizeHebrewName } from '../bot/nameMatch.js';
import { normalizeJid } from '../utils/helpers.js';
import type { TbPlayer } from './client.js';

export type Registry = Record<string, string>; // display name -> WhatsApp id
export interface KnownAdmin { name: string; userId: string } // admins.json: names typed by hand, so reliable

export interface LinkProposal {
  whatsappId: string;
  playerId: number;
  playerName: string;
  matchedNames: string[]; // registry display names that matched this player
  fromAdminList: boolean; // otherwise only a WhatsApp display name, which its owner can set to anything
}

export interface ReviewItem {
  whatsappId?: string;
  playerId?: number;
  reason:
    | 'ambiguous_name' // a display name matches several TeamsBuilder players
    | 'id_matches_several_players' // one WhatsApp id's names point at different players
    | 'player_matches_several_ids' // one player is claimed by several WhatsApp ids
    | 'player_linked_to_other_id' // player already has a different WhatsApp id
    | 'id_linked_to_other_player'; // WhatsApp id already belongs to another player
  names: string[];
  candidates: { id: number; name: string }[];
}

export interface BackfillPlan {
  link: LinkProposal[];
  alreadyLinked: LinkProposal[];
  review: ReviewItem[];
  unmatchedNames: { name: string; whatsappId: string }[];
  playersWithoutWhatsapp: { id: number; name: string }[];
}

function namesOf(p: TbPlayer): string[] {
  return [p.name, ...(p.aliases ?? [])];
}

export function planBackfill(registry: Registry, players: TbPlayer[], admins: KnownAdmin[] = []): BackfillPlan {
  // normalized name/alias -> players carrying it
  const index = new Map<string, TbPlayer[]>();
  for (const p of players) {
    for (const n of new Set(namesOf(p).map(normalizeHebrewName).filter(Boolean))) {
      const list = index.get(n) ?? [];
      list.push(p);
      index.set(n, list);
    }
  }
  const byId = new Map(players.map(p => [p.id, p]));
  const linkedTo = new Map(players.filter(p => p.whatsappId).map(p => [p.whatsappId!, p]));

  const plan: BackfillPlan = { link: [], alreadyLinked: [], review: [], unmatchedNames: [], playersWithoutWhatsapp: [] };

  // WhatsApp id -> player id -> display names that matched it
  const hits = new Map<string, Map<number, string[]>>();
  const sources: [string, string][] = [
    ...Object.entries(registry),
    ...admins.filter(a => registry[a.name] !== a.userId).map((a): [string, string] => [a.name, a.userId]),
  ];
  for (const [displayName, rawId] of sources) {
    if (!rawId) continue;
    const whatsappId = normalizeJid(rawId);
    const candidates = index.get(normalizeHebrewName(displayName)) ?? [];
    if (candidates.length === 0) {
      plan.unmatchedNames.push({ name: displayName, whatsappId });
    } else if (candidates.length > 1) {
      plan.review.push({
        whatsappId,
        reason: 'ambiguous_name',
        names: [displayName],
        candidates: candidates.map(c => ({ id: c.id, name: c.name })),
      });
    } else {
      const perId = hits.get(whatsappId) ?? new Map<number, string[]>();
      perId.set(candidates[0].id, [...(perId.get(candidates[0].id) ?? []), displayName]);
      hits.set(whatsappId, perId);
    }
  }

  // Ids whose names all point at one player
  const proposals: LinkProposal[] = [];
  for (const [whatsappId, perPlayer] of hits) {
    if (perPlayer.size > 1) {
      plan.review.push({
        whatsappId,
        reason: 'id_matches_several_players',
        names: [...perPlayer.values()].flat(),
        candidates: [...perPlayer.keys()].map(id => ({ id, name: byId.get(id)!.name })),
      });
      continue;
    }
    const [[playerId, matchedNames]] = [...perPlayer];
    const fromAdminList = admins.some(a => normalizeJid(a.userId) === whatsappId && matchedNames.includes(a.name));
    proposals.push({ whatsappId, playerId, playerName: byId.get(playerId)!.name, matchedNames, fromAdminList });
  }

  // Players claimed by several ids
  const claims = new Map<number, LinkProposal[]>();
  for (const p of proposals) claims.set(p.playerId, [...(claims.get(p.playerId) ?? []), p]);

  for (const [playerId, list] of claims) {
    const player = byId.get(playerId)!;
    if (list.length > 1) {
      plan.review.push({
        playerId,
        reason: 'player_matches_several_ids',
        names: list.flatMap(l => l.matchedNames.map(n => `${n} (${l.whatsappId})`)),
        candidates: [{ id: playerId, name: player.name }],
      });
      continue;
    }
    const proposal = list[0];
    const owner = linkedTo.get(proposal.whatsappId);
    if (player.whatsappId === proposal.whatsappId) {
      plan.alreadyLinked.push(proposal);
    } else if (player.whatsappId) {
      plan.review.push({
        whatsappId: proposal.whatsappId,
        playerId,
        reason: 'player_linked_to_other_id',
        names: proposal.matchedNames,
        candidates: [{ id: playerId, name: player.name }],
      });
    } else if (owner && owner.id !== playerId) {
      plan.review.push({
        whatsappId: proposal.whatsappId,
        playerId,
        reason: 'id_linked_to_other_player',
        names: proposal.matchedNames,
        candidates: [{ id: owner.id, name: owner.name }, { id: playerId, name: player.name }],
      });
    } else {
      plan.link.push(proposal);
    }
  }

  const linkedPlayerIds = new Set([...plan.link, ...plan.alreadyLinked].map(l => l.playerId));
  plan.playersWithoutWhatsapp = players
    .filter(p => !p.whatsappId && !linkedPlayerIds.has(p.id))
    .map(p => ({ id: p.id, name: p.name }));

  return plan;
}

export function formatPlanReport(plan: BackfillPlan): string {
  const lines: string[] = [];
  lines.push(`# Identity backfill plan`, '');
  lines.push(`- auto-link: ${plan.link.length}`);
  lines.push(`- already linked: ${plan.alreadyLinked.length}`);
  lines.push(`- needs review: ${plan.review.length}`);
  lines.push(`- registry names with no TeamsBuilder match: ${plan.unmatchedNames.length}`);
  lines.push(`- TeamsBuilder players still without WhatsApp: ${plan.playersWithoutWhatsapp.length}`, '');
  lines.push('## Auto-link (exact normalized, unique)');
  for (const l of plan.link) lines.push(`- ${l.playerName} (#${l.playerId}) ← ${l.whatsappId}  [${l.matchedNames.join(' / ')}] ${l.fromAdminList ? '(admin list)' : '(WhatsApp name — check)'}`);
  lines.push('', '## Needs review');
  for (const r of plan.review) {
    lines.push(`- ${r.reason}: names [${r.names.join(' / ')}] id ${r.whatsappId ?? '-'} → ${r.candidates.map(c => `${c.name} (#${c.id})`).join(', ')}`);
  }
  lines.push('', '## Registry names with no match');
  for (const u of plan.unmatchedNames) lines.push(`- ${u.name} (${u.whatsappId})`);
  lines.push('', '## TeamsBuilder players without WhatsApp id');
  for (const p of plan.playersWithoutWhatsapp) lines.push(`- ${p.name} (#${p.id})`);
  return lines.join('\n') + '\n';
}
