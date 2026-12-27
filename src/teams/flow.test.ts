import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TemplateState, PlayerSlot } from '../types.js';
import type { TbPlayer, TbTeamsResponse, TeamsBuilderClient } from './client.js';
import { TeamsBuilderError } from './client.js';
import type { TeamsFlowState } from './flowStore.js';

const ADMIN = 'admin@lid';
const MANAGERS = 'managers@g.us';
const PLAYERS = 'players@g.us';

let mockTemplate: TemplateState;
let mockFlow: TeamsFlowState | null;
let mockAdmins: { name: string; userId: string }[] = [];
let mockRegistry: Record<string, string> = {};

vi.mock('../config/env.js', () => ({ config: { logLevel: 'silent', groupJids: {} } }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../bot/state.js', () => ({
  isAdmin: vi.fn((jid: string) => Promise.resolve(jid === ADMIN)),
  loadAdmins: vi.fn(() => Promise.resolve(mockAdmins)),
  loadTemplate: vi.fn(() => Promise.resolve(structuredClone(mockTemplate))),
  saveTemplate: vi.fn((t: TemplateState) => { mockTemplate = structuredClone(t); return Promise.resolve(); }),
}));
vi.mock('../bot/registry.js', () => ({ loadRegistry: vi.fn(() => Promise.resolve(mockRegistry)) }));
vi.mock('./flowStore.js', async (orig) => {
  const real = await orig<typeof import('./flowStore.js')>();
  return {
    emptyFlowState: real.emptyFlowState,
    loadFlowState: vi.fn(() => Promise.resolve(structuredClone(mockFlow ?? real.emptyFlowState()))),
    saveFlowState: vi.fn((s: TeamsFlowState) => { mockFlow = structuredClone(s); return Promise.resolve(); }),
  };
});
vi.mock('./playerCache.js', () => ({
  // real retry policy, no disk
  refreshPlayerCache: vi.fn(async (client: TeamsBuilderClient, retry?: object) => {
    const { withRetry } = await import('./client.js');
    return { fetchedAt: 'now', players: await withRetry(() => client.listPlayers(), retry) };
  }),
}));

import {
  handleTeamsReaction, generateTeams, approveTeams, confirmLinks, describeTeamsState, _resetTeamsFlowLock, type TeamsFlowDeps,
} from './flow.js';

// --- fixtures -------------------------------------------------------------------------------

const slot = (name: string, userId = ''): PlayerSlot => ({ name, userId, isLaundry: false, isEquipment: false, isReserve: false });

const LETTERS = 'אבגדהוזחטיכלמנסעפצקרשת'; // no final forms — those normalize to these

function roster(): TbPlayer[] {
  return Array.from({ length: 24 }, (_, i) => ({
    id: 100 + i,
    name: `שחקן ${LETTERS[i % 22]}${LETTERS[Math.floor(i / 22)]} כהן`, // unique after normalization
    position: i < 3 ? 'שוער' : 'קשר',
    rating: 1 + (i % 5),
    whatsappId: i < 20 ? `${i}@lid` : null, // last 4 have no WhatsApp link
    aliases: [],
    needsReview: false,
  }));
}

function fullList(players: TbPlayer[]): TemplateState {
  // first 20 self-registered (WhatsApp id), last 4 from a pasted override (no id)
  const slots = players.map((p, i) => slot(p.name, i < 20 ? `${i}@lid` : ''));
  return {
    weekOf: '2026-12-19', warmupTime: '20:30', startTime: '20:45', commitmentTime: '22:45',
    slots, waitingList: [], registrationOpen: false, firstApprovalDone: true,
  };
}

function fakeClient(players: TbPlayer[]) {
  const generateTeams = vi.fn(async (ids: number[], n: number): Promise<TbTeamsResponse> => {
    const size = ids.length / n;
    return {
      teams: Array.from({ length: n }, (_, t) => {
        const members = ids.slice(t * size, (t + 1) * size).map(id => players.find(p => p.id === id)!);
        return { teamId: t + 1, players: members, averageRating: 3 + t / 100 };
      }),
    };
  });
  return {
    listPlayers: vi.fn(async () => structuredClone(players)),
    generateTeams,
    link: vi.fn(async (playerId: number, whatsappId: string, alias?: string) => {
      const p = players.find(x => x.id === playerId)!;
      p.whatsappId = whatsappId;
      if (alias && alias !== p.name) p.aliases.push(alias); // as the server does
      return p;
    }),
  };
}

let sent: { jid: string; text: string; id: string }[];
let nextMsg: number;
let failNextPlayersSend = false;
const sock = {
  sendMessage: vi.fn(async (jid: string, content: { text: string }) => {
    if (jid === PLAYERS && failNextPlayersSend) {
      failNextPlayersSend = false;
      throw new Error('socket closed');
    }
    const id = `msg-${nextMsg++}`;
    sent.push({ jid, text: content.text, id });
    return { key: { id } };
  }),
};

let players: TbPlayer[];
let client: ReturnType<typeof fakeClient>;
const deps = (): TeamsFlowDeps => ({
  sock, client: client as unknown as TeamsBuilderClient, managersJid: MANAGERS, playersJid: PLAYERS,
  retry: { attempts: 3, baseDelayMs: 0, sleep: async () => {} },
});

const lastTo = (jid: string) => [...sent].reverse().find(m => m.jid === jid)!;
const react = (targetId: string, emoji: string, senderJid = ADMIN) => handleTeamsReaction(deps(), { targetId, emoji, senderJid });

/** An admin asks the bot for teams in free text (admin agent → make_teams → generateTeams). */
async function closeAndGenerate(): Promise<string> {
  await generateTeams(deps(), ADMIN);
  return mockFlow!.teamsMsg!.id;
}

beforeEach(() => {
  players = roster();
  mockTemplate = fullList(players);
  mockFlow = null;
  mockAdmins = [];
  mockRegistry = {};
  client = fakeClient(players);
  sent = [];
  nextMsg = 1;
  failNextPlayersSend = false;
  sock.sendMessage.mockClear();
  _resetTeamsFlowLock();
});

// --- tests ------------------------------------------------------------------------------------

describe('generate teams', () => {
  it('generates 3×8 from all 24 ids, including override players resolved by name', async () => {
    const teamsId = await closeAndGenerate();
    expect(client.generateTeams).toHaveBeenCalledWith(players.map(p => p.id), 3);
    const msg = lastTo(MANAGERS);
    expect(msg.id).toBe(teamsId);
    expect(msg.text).toContain('קבוצה 1* — ממוצע 3.00');
    // goalkeeper: rating next to the name, glove at the end of the line (left side in RTL)
    expect(msg.text).toContain(`${players[0].name} (${players[0].rating}) 🧤`);
    expect(msg.text).not.toMatch(/^🧤/m);
    expect(msg.text).toContain(`${players[5].name} (${players[5].rating})`);
    expect(msg.text).toContain('👍 לאישור ושליחה לקבוצה · לחלוקה מחדש תייגו את הבוט (למשל "תעשה שוב")');
    expect(msg.text).not.toContain('🔄');
    expect(sent.some(m => m.jid === PLAYERS)).toBe(false); // nothing to players before approval
  });

  it('player not in TeamsBuilder (e.g. added by override) → replies with the missing players, no teams', async () => {
    mockTemplate.slots[21] = slot('אורח חדש'); // pasted override, unknown name
    await closeAndGenerate().catch(() => {});
    const msg = lastTo(MANAGERS).text;
    expect(msg).toContain('אי אפשר להפיק קבוצות');
    expect(msg).toContain('• אורח חדש — מקום 22, לא קיים ב-TeamsBuilder');
    expect(client.generateTeams).not.toHaveBeenCalled();
    expect(mockFlow!.teamsMsg).toBeNull();
  });

  it('the same player twice on the list is reported, not generated', async () => {
    mockTemplate.slots[23] = slot(players[0].name); // override copy of a self-registered player
    await closeAndGenerate().catch(() => {});
    expect(lastTo(MANAGERS).text).toContain('מופיע פעמיים');
    expect(client.generateTeams).not.toHaveBeenCalled();
  });

  it('unknown WhatsApp id with a familiar name → asks the admins; 👍 links and then generates', async () => {
    players[5].whatsappId = null;
    mockTemplate.slots[5] = slot(players[5].name, 'new-number@lid');
    await closeAndGenerate().catch(() => {});
    const ask = lastTo(MANAGERS);
    expect(ask.text).toContain(`${players[5].name} ← ${players[5].name} (#${players[5].id})`);
    expect(client.link).not.toHaveBeenCalled();
    expect(client.generateTeams).not.toHaveBeenCalled();

    await react(ask.id, '👍');
    expect(client.link).toHaveBeenCalledWith(players[5].id, 'new-number@lid', players[5].name);
    expect(client.generateTeams).toHaveBeenCalledTimes(1);
    expect(lastTo(MANAGERS).text).toContain('חלוקה #1');
  });

  it.each(['admin list', 'directory'])('list name unknown, but the %s has another name for that WhatsApp id → offers the link', async (source) => {
    const real = players[5];
    real.whatsappId = null;
    mockTemplate.slots[5] = slot('כינוי אחר', 'jr@lid');
    if (source === 'admin list') mockAdmins = [{ name: real.name, userId: 'jr@lid' }];
    else mockRegistry = { [real.name]: 'jr@lid' };
    await generateTeams(deps(), ADMIN);
    expect(client.link).not.toHaveBeenCalled(); // never on its own
    expect(lastTo(MANAGERS).text).toContain(`כינוי אחר ← ${real.name} (#${real.id})`);
    await react(lastTo(MANAGERS).id, '👍');
    expect(client.link).toHaveBeenCalledWith(real.id, 'jr@lid', 'כינוי אחר');
    expect(client.generateTeams).toHaveBeenCalledTimes(1);
  });

  it('list not full → says how many are on it', async () => {
    mockTemplate.slots[10] = null;
    await closeAndGenerate().catch(() => {});
    expect(lastTo(MANAGERS).text).toContain('ברשימה 23 שחקנים');
  });

  it('TeamsBuilder asleep/down → retries, then asks to try again', async () => {
    client.listPlayers.mockRejectedValue(new TeamsBuilderError('unreachable', null));
    await closeAndGenerate().catch(() => {});
    expect(client.listPlayers).toHaveBeenCalledTimes(3);
    expect(lastTo(MANAGERS).text).toBe('לא הצלחתי להפיק קבוצות — תייגו את הבוט ובקשו קבוצות שוב');
  });

  it('cold start: succeeds after transient failures', async () => {
    client.generateTeams
      .mockRejectedValueOnce(new TeamsBuilderError('HTTP 503', 503))
      .mockRejectedValueOnce(new TeamsBuilderError('unreachable', null));
    await closeAndGenerate();
    expect(client.generateTeams).toHaveBeenCalledTimes(3);
    expect(lastTo(MANAGERS).text).toContain('חלוקה #1');
  });
});

describe('👍 / 🔄', () => {
  it('👍 sends the teams with ratings and averages to the players group, exactly once', async () => {
    const teamsId = await closeAndGenerate();
    await react(teamsId, '👍🏽');
    await react(teamsId, '👍');
    const toPlayers = sent.filter(m => m.jid === PLAYERS);
    expect(toPlayers).toHaveLength(1);
    expect(toPlayers[0].text).toContain('*קבוצה 1* — ממוצע 3.00');
    expect(toPlayers[0].text).toContain(`${players[0].name} (${players[0].rating}) 🧤`);
    expect(toPlayers[0].text).toContain(`${players[5].name} (${players[5].rating})`);
    expect(toPlayers[0].text).not.toMatch(/פער|👍|חלוקה #/); // admin-only lines stay in the admins group
    expect(toPlayers[0].text).toMatch(/ 🧤$/m);
    expect(lastTo(MANAGERS).text).toBe('החלוקה הזו כבר נשלחה לקבוצה ✅');
  });

  it('two 👍 at the same moment still send once', async () => {
    const teamsId = await closeAndGenerate();
    await Promise.all([react(teamsId, '👍'), react(teamsId, '👍')]);
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(1);
  });

  it('a new split (admin asked by text) replaces the old one; the old message no longer approves', async () => {
    const first = await closeAndGenerate();
    await generateTeams(deps(), ADMIN); // what the admin agent's make_teams tool calls
    const second = mockFlow!.teamsMsg!.id;
    expect(second).not.toBe(first);
    expect(lastTo(MANAGERS).text).toContain('חלוקה #2');
    expect(await react(first, '👍')).toBe(false);
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(0);
    await react(second, '👍');
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(1);
  });

  it('🔄 is not an action any more — it neither regenerates nor sends', async () => {
    const teamsId = await closeAndGenerate();
    expect(await react(teamsId, '🔄')).toBe(true); // our message, consumed, ignored
    expect(client.generateTeams).toHaveBeenCalledTimes(1);
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(0);
  });

  it('a failed send can be retried', async () => {
    const teamsId = await closeAndGenerate();
    failNextPlayersSend = true;
    await react(teamsId, '👍');
    expect(lastTo(MANAGERS).text).toContain('השליחה לקבוצה נכשלה');
    await react(teamsId, '👍');
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(1);
  });

  it('regenerating after a send warns that approving sends an update', async () => {
    const teamsId = await closeAndGenerate();
    await react(teamsId, '👍');
    await generateTeams(deps(), ADMIN);
    expect(lastTo(MANAGERS).text).toContain('כבר נשלחו קבוצות לקבוצה');
  });

  it('ignores 👍 on any other message', async () => {
    await closeAndGenerate();
    expect(await react('some-other-message', '👍')).toBe(false);
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(0);
  });

  it('non-admin 👍 does nothing', async () => {
    const teamsId = await closeAndGenerate();
    await react(teamsId, '👍', 'rando@lid');
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(0);
  });
});

describe('👍 after the list changed', () => {
  it('refuses to send an outdated split', async () => {
    const teamsId = await closeAndGenerate();
    mockTemplate.slots[7] = { ...slot('מחליף חדש'), playerId: 999 };
    await react(teamsId, '👍');
    expect(sent.some(m => m.jid === PLAYERS)).toBe(false);
    expect(lastTo(MANAGERS).text).toContain('הרשימה השתנתה');
    expect(mockFlow!.teamsMsg!.sent).toBe(false);
  });

  it('a failed new split does not leave the old one approvable', async () => {
    const teamsId = await closeAndGenerate();
    mockTemplate.slots[7] = null;
    await generateTeams(deps(), ADMIN);
    await react(teamsId, '👍');
    expect(sent.some(m => m.jid === PLAYERS)).toBe(false);
  });

  it('a mere change of order is still the same split', async () => {
    const teamsId = await closeAndGenerate();
    mockTemplate.slots.reverse();
    await react(teamsId, '👍');
    expect(sent.filter(m => m.jid === PLAYERS)).toHaveLength(1);
  });
});

describe('👍 on the link request', () => {
  const askForLink = async (): Promise<string> => {
    players[5].whatsappId = null;
    mockTemplate.slots[5] = slot(players[5].name, 'new-number@lid');
    await generateTeams(deps(), ADMIN);
    return mockFlow!.linkMsg!.id;
  };

  it('while the bot is busy: the request survives and a later 👍 works', async () => {
    const ask = await askForLink();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    client.listPlayers.mockImplementationOnce(async () => { await gate; throw new TeamsBuilderError('bad request', 400); });
    const running = generateTeams(deps(), ADMIN);
    await react(ask, '👍');
    expect(client.link).not.toHaveBeenCalled();
    expect(mockFlow!.linkMsg?.id).toBe(ask);
    release();
    await running;
    await react(ask, '👍');
    expect(client.link).toHaveBeenCalledTimes(1);
    expect(mockFlow!.teamsMsg).not.toBeNull();
  });

  it('two at once link and generate once', async () => {
    const ask = await askForLink();
    await Promise.all([react(ask, '👍'), react(ask, '👍')]);
    expect(client.link).toHaveBeenCalledTimes(1);
    expect(client.generateTeams).toHaveBeenCalledTimes(1);
  });
});

describe('state for the admin agent', () => {
  it('describes whether a split is waiting for 👍', async () => {
    expect(await describeTeamsState()).toContain('no team split');
    const teamsId = await closeAndGenerate();
    expect(await describeTeamsState()).toContain('split #1 was posted in this chat and is waiting for an admin 👍');
    await react(teamsId, '👍');
    expect(await describeTeamsState()).toContain('already sent');
  });

  it('a new week starts clean', async () => {
    const teamsId = await closeAndGenerate();
    mockTemplate.weekOf = '2026-12-26';
    expect(await react(teamsId, '👍')).toBe(false);
  });
});

describe('admins only — enforced inside the flow itself', () => {
  it('a non-admin cannot generate, even when called directly', async () => {
    await generateTeams(deps(), 'rando@lid');
    expect(sent).toEqual([]);
    expect(client.listPlayers).not.toHaveBeenCalled();
    expect(client.generateTeams).not.toHaveBeenCalled();
  });

  it('a non-admin cannot approve, even when called directly', async () => {
    await closeAndGenerate();
    const before = sent.length;
    await approveTeams(deps(), 'rando@lid');
    expect(sent).toHaveLength(before);
    expect(mockFlow!.teamsMsg!.sent).toBe(false);
  });

  it('a non-admin cannot confirm a WhatsApp link', async () => {
    players[5].whatsappId = null;
    mockTemplate.slots[5] = slot(players[5].name, 'new-number@lid');
    await generateTeams(deps(), ADMIN);
    expect(mockFlow!.linkMsg).not.toBeNull();
    await confirmLinks(deps(), 'rando@lid');
    await react(mockFlow!.linkMsg!.id, '👍', 'rando@lid');
    expect(client.link).not.toHaveBeenCalled();
  });
});
