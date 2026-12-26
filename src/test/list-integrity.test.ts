// Real handler, registration, admin and state modules on a temporary data folder; only WhatsApp and the model are fake.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ParsedAction, PlayerSlot } from '../types.js';

vi.mock('../config/env.js', () => ({
  config: { logLevel: 'silent', anthropicApiKey: 'x', initialAdminJid: '', groupJids: { managers: 'managers@g.us', players: 'players@g.us' } },
}));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class {} }));
vi.mock('../bot/claude.js', async orig => ({ ...(await orig<typeof import('../bot/claude.js')>()), parseRegistrationMessages: vi.fn() }));

import { parseRegistrationMessages } from '../bot/claude.js';
import { collectRegistrationMessage, processCollectedMessages } from '../bot/registration.js';
import { overrideTemplateFromText } from '../bot/admin.js';
import { renderTemplate } from '../bot/template.js';
import {
  createDefaultTemplate, loadPendingApprovalMessageId, loadTemplate, loadWeekly, resetForNewWeek,
  saveAdmins, saveBotControl, savePendingApprovalMessageId, saveTemplate,
} from '../bot/state.js';
import { savePlayerCache } from '../teams/playerCache.js';
import { saveFlowState } from '../teams/flowStore.js';
import { handleMessagesUpsert } from '../handlers/message.js';

const MANAGERS = 'managers@g.us';
const PLAYERS = 'players@g.us';
const ADMIN = 'admin@lid';
const AVI = 'avi@lid';

let cwd: string;
let sent: { jid: string; text: string; id: string }[];
const sock = {
  user: { id: '999@s.whatsapp.net' },
  sendMessage: async (jid: string, content: { text: string }) => {
    const id = `sent-${sent.length}`;
    sent.push({ jid, text: content.text, id });
    return { key: { id } };
  },
} as any;

const slot = (name: string, userId = ''): PlayerSlot => ({ name, userId, isLaundry: false, isEquipment: false, isReserve: false });
const names = async () => (await loadTemplate()).slots.filter(s => s !== null).map(s => s.name);
const setList = async (slots: PlayerSlot[], firstApprovalDone = true) => {
  const t = { ...createDefaultTemplate(), registrationOpen: true, firstApprovalDone };
  slots.forEach((s, i) => { t.slots[i] = s; });
  await saveTemplate(t);
};
const deliver = (chat: string, from: string, message: object) => handleMessagesUpsert(sock)({
  type: 'notify', messages: [{ pushName: 'X', key: { remoteJid: chat, participant: from, id: 'm', fromMe: false }, message }],
} as any);
const tagBot = (text: string) => deliver(MANAGERS, ADMIN, { extendedTextMessage: { text: `@999 ${text}`, contextInfo: { mentionedJid: ['999@s.whatsapp.net'] } } });
const thumbsUp = (id: string) => deliver(MANAGERS, ADMIN, { reactionMessage: { key: { id }, text: '👍' } });
const playerWrites = async (from: string, text: string, action: Pick<ParsedAction, 'type'> & { name?: string }) => {
  await collectRegistrationMessage('m', from, text);
  vi.mocked(parseRegistrationMessages).mockResolvedValueOnce([{ name: '', userId: from, ...action }]);
  await processCollectedMessages(sock);
};

beforeEach(async () => {
  cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'bot-')));
  sent = [];
  await saveBotControl({ sleeping: false });
  await saveAdmins([{ userId: ADMIN, name: 'מנהל ראשי' }]);
});
afterEach(() => process.chdir(cwd));

describe.each(['', AVI])('Avi is on the list (id "%s") and registered his friend Dani', ownId => {
  beforeEach(async () => {
    await savePlayerCache({ fetchedAt: 'x', players: [
      { id: 1, name: 'אבי לוי', whatsappId: AVI, position: '', rating: 3, aliases: [], needsReview: false },
      { id: 2, name: 'דני כהן', whatsappId: null, position: '', rating: 3, aliases: [], needsReview: false },
    ] });
    await setList([slot('אבי לוי', ownId)]);
    await playerWrites(AVI, 'תרשום את דני כהן', { type: 'register', name: 'דני כהן' });
  });

  it('naming Dani removes Dani', async () => {
    await playerWrites(AVI, 'תבטל את דני כהן', { type: 'cancel' });
    expect(await names()).toEqual(['אבי לוי']);
  });

  it('"תוריד אותי" removes Avi, who can still cancel Dani later', async () => {
    await playerWrites(AVI, 'תוריד אותי', { type: 'cancel' });
    expect(await names()).toEqual(['דני כהן']);
    await playerWrites(AVI, 'מבטל', { type: 'cancel' });
    expect(await names()).toEqual([]);
    expect((await loadWeekly()).userIdMap).toEqual({});
  });

  it.each(['מבטל', 'אבי לוי ודני כהן לא באים'])('"%s" could mean either: nobody is removed, the admins are told', async text => {
    sent = [];
    await playerWrites(AVI, text, { type: 'cancel' });
    expect(await names()).toEqual(['אבי לוי', 'דני כהן']);
    expect(sent.map(m => m.jid)).toEqual([MANAGERS]);
    expect(sent[0].text).toContain(text);
  });
});

describe('pasted list', () => {
  it('keeps who registered a friend, so they can still cancel', async () => {
    mkdirSync('data', { recursive: true });
    writeFileSync('data/player-registry.json', JSON.stringify({ 'דני כהן': 'dani@lid', 'אבי לוי': AVI }));
    await setList([]);
    await playerWrites(AVI, 'תרשום את דני כהן', { type: 'register', name: 'דני כהן' });
    await overrideTemplateFromText('1. דני כהן\n2. משה לוי');
    expect((await loadTemplate()).slots[0]).toMatchObject({ userId: 'dani@lid', registeredBy: AVI });
    await playerWrites(AVI, 'מבטל', { type: 'cancel' });
    expect(await names()).toEqual(['משה לוי']);
  });

  it("does not give a friend the sender's id from an old directory entry", async () => {
    mkdirSync('data', { recursive: true });
    writeFileSync('data/player-registry.json', JSON.stringify({ 'דני כהן': AVI }));
    await setList([{ ...slot('דני כהן'), registeredBy: AVI }]);
    await overrideTemplateFromText('1. דני כהן');
    expect((await loadTemplate()).slots[0]).toMatchObject({ userId: '', registeredBy: AVI });
  });
});

describe('Friday approval', () => {
  beforeEach(async () => {
    await setList([slot('אבי לוי'), slot('משה לוי')], false);
    await savePendingApprovalMessageId('burst');
  });
  const pasteCorrected = async () => tagBot(`${renderTemplate(await loadTemplate()).replace('אבי לוי', 'גל לוי')}\nאני מאשר`);

  it('a corrected list becomes the message to 👍', async () => {
    await pasteCorrected();
    const corrected = sent.at(-1)!;
    expect(corrected.text).toContain('👍');
    expect((await loadTemplate()).waitingList).toEqual([]);
    expect((await loadTemplate()).firstApprovalDone).toBe(false);

    await thumbsUp('burst'); // the outdated list: told where to approve, nothing published
    expect(sent.some(m => m.jid === PLAYERS)).toBe(false);
    expect(sent.at(-1)!.text).toContain('הרשימה עודכנה');

    await thumbsUp(corrected.id);
    expect((await loadTemplate()).firstApprovalDone).toBe(true);
    expect(sent.filter(m => m.jid === PLAYERS).map(m => m.text)).toEqual([expect.stringContaining('גל לוי')]);
  });

  it("last week's message cannot publish the new week's list", async () => {
    await resetForNewWeek();
    expect(await loadPendingApprovalMessageId()).toBeNull();
    await thumbsUp('burst');
    expect(sent).toEqual([]);
  });

  it('a list posted when nothing is pending carries no 👍 line', async () => {
    await savePendingApprovalMessageId(null);
    await pasteCorrected();
    expect(sent.at(-1)!.text).not.toContain('👍');
  });

  it('"מאושר" while a split waits points to the teams message', async () => {
    await setList([slot('אבי לוי')]);
    const { weekOf } = await loadTemplate();
    await saveFlowState({ weekOf, linkMsg: null, sentCount: 0, attempts: 1, teamsMsg: { id: 't', attempt: 1, playerIds: [], playersText: 'x', sent: false } });
    await tagBot('מאושר');
    expect(sent.map(m => m.jid)).toEqual([MANAGERS]);
    expect(sent[0].text).toContain('הודעת הקבוצות');
  });
});

it('a broken roster file never costs a message', async () => {
  await setList([]);
  writeFileSync('data/teamsbuilder-players.json', JSON.stringify({ players: [{ id: 1, name: null, whatsappId: 5 }] }));
  await deliver(PLAYERS, AVI, { conversation: 'אבי לוי' });
  expect((await loadWeekly()).messagesCollected).toHaveLength(1);
});
