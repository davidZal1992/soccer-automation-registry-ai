import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TemplateState, WeeklyState } from '../types.js';

let weekly: WeeklyState;
let template: TemplateState;
let sleeping = false;
const tick = () => new Promise(r => setTimeout(r, 1));

// File reads/writes take time on disk; the delays let overlapping handlers interleave as they do live.
vi.mock('../bot/state.js', () => ({
  loadWeekly: vi.fn(async () => { const w = structuredClone(weekly); await tick(); return w; }),
  saveWeekly: vi.fn(async (w: WeeklyState) => { const c = structuredClone(w); await tick(); weekly = c; }),
  loadTemplate: vi.fn(async () => structuredClone(template)),
  saveTemplate: vi.fn(async (t: TemplateState) => { template = structuredClone(t); }),
  loadBotControl: vi.fn(async () => ({ sleeping })),
  saveBotControl: vi.fn(),
  loadAdmins: vi.fn(async () => []),
  isAdmin: vi.fn(async () => false),
  loadPendingApprovalMessageId: vi.fn(async () => null),
  savePendingApprovalMessageId: vi.fn(),
}));
vi.mock('../bot/registry.js', () => ({
  learnName: vi.fn(async () => {}), updateRegistry: vi.fn(async () => {}),
  loadRegistry: vi.fn(async () => ({})), lookupLid: vi.fn(async () => null),
}));
vi.mock('../bot/claude.js', () => ({
  parseRegistrationMessages: vi.fn(), parseAdminCommandWithLLM: vi.fn(), looksLikePastedTemplate: vi.fn(() => false),
}));
vi.mock('../bot/adminAgent.js', () => ({ runAdminAgent: vi.fn(), handlePendingConfirmation: vi.fn(async () => false) }));
vi.mock('../config/env.js', () => ({ config: { groupJids: { managers: 'm@g.us', players: 'p@g.us' }, anthropicApiKey: 'x' } }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { handleMessagesUpsert, handleMessagesUpdate } from './message.js';

const sock = { user: { id: 'bot@s.whatsapp.net', lid: 'bot@lid' }, sendMessage: vi.fn(async () => ({ key: { id: 'x' } })) } as any;
const key = (id: string, participant: string, remoteJid = 'p@g.us') => ({ id, remoteJid, participant, fromMe: false });
const text = (id: string, who: string, t: string) => ({ key: key(id, who), message: { conversation: t }, messageTimestamp: 1 });
// Shape emitted by Baileys processMessage() for MESSAGE_EDIT, plain and encrypted.
const edit = (id: string, who: string, content: any, remoteJid?: string) =>
  [{ key: key(id, who, remoteJid), update: { message: { editedMessage: { message: content } }, messageTimestamp: 2 } }] as any;

beforeEach(() => {
  weekly = { userIdMap: {}, messagesCollected: [] };
  template = { weekOf: '2026-12-26', warmupTime: '18:45', startTime: '19:00', commitmentTime: '21:00',
    slots: new Array(24).fill(null), waitingList: [], registrationOpen: true, firstApprovalDone: true };
  sleeping = false;
});

describe('edited messages in the players group', () => {
  it('uses the edited text of a message that is still waiting, keeping its place', async () => {
    const upsert = handleMessagesUpsert(sock);
    await upsert({ type: 'notify', messages: [text('a', 'ron@lid', 'רון'), text('b', 'tal@lid', 'טל ברק')] as any });
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן דוד' }));
    expect(weekly.messagesCollected.map(m => m.text)).toEqual(['רון בן דוד', 'טל ברק']);
  });

  it('reads an edit sent as extended text', async () => {
    await handleMessagesUpsert(sock)({ type: 'notify', messages: [text('a', 'ron@lid', 'רון')] as any });
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { extendedTextMessage: { text: 'רון בן דוד' } }));
    expect(weekly.messagesCollected[0].text).toBe('רון בן דוד');
  });

  it('queues an edit that arrives after the original was already processed', async () => {
    await handleMessagesUpdate(sock)(edit('a', 'ron:12@lid', { conversation: 'רון בן דוד' }));
    expect(weekly.messagesCollected).toMatchObject([{ msgId: 'a', senderJid: 'ron@lid', text: 'רון בן דוד', edited: true }]);
  });

  it('keeps only the newest text when a processed message is edited twice', async () => {
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן' }));
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן דוד' }));
    expect(weekly.messagesCollected.map(m => m.text)).toEqual(['רון בן דוד']);
  });

  it('ignores late edits while registration is closed or the bot sleeps', async () => {
    template.registrationOpen = false;
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן דוד' }));
    template.registrationOpen = true; sleeping = true;
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן דוד' }));
    expect(weekly.messagesCollected).toEqual([]);
  });

  it('ignores an edit that is not from the author', async () => {
    await handleMessagesUpsert(sock)({ type: 'notify', messages: [text('a', 'ron@lid', 'רון בן דוד')] as any });
    await handleMessagesUpdate(sock)(edit('a', 'other@lid', { conversation: 'מבטל' }));
    expect(weekly.messagesCollected.filter(m => m.senderJid === 'ron@lid').map(m => m.text)).toEqual(['רון בן דוד']);
  });

  it('ignores an edited message that mentions the bot', async () => {
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { extendedTextMessage: { text: '@1 שלום', contextInfo: { mentionedJid: ['bot@lid'] } } }));
    expect(weekly.messagesCollected).toEqual([]);
  });

  it('ignores edits from other groups', async () => {
    await handleMessagesUpdate(sock)(edit('a', 'ron@lid', { conversation: 'רון בן דוד' }, 'm@g.us'));
    expect(weekly.messagesCollected).toEqual([]);
  });
});

describe('scheduled messages', () => {
  it('ignores the encrypted copy and registers the revealed one', async () => {
    const upsert = handleMessagesUpsert(sock);
    const k = key('s', 'gil@lid');
    await upsert({ type: 'notify', messages: [{ key: k, message: { conditionalRevealMessage: { revealKeyId: 'r' }, messageContextInfo: {} } }] as any });
    expect(weekly.messagesCollected).toEqual([]);
    expect(sock.sendMessage).not.toHaveBeenCalled();
    await upsert({ type: 'notify', messages: [{ key: k, message: { extendedTextMessage: { text: 'גיל אברהם' } } }] as any });
    expect(weekly.messagesCollected.map(m => m.text)).toEqual(['גיל אברהם']);
  });
});

describe('burst at opening time', () => {
  it('keeps every message when many arrive at once', async () => {
    const upsert = handleMessagesUpsert(sock);
    await Promise.all(Array.from({ length: 20 }, (_, i) => upsert({ type: 'notify', messages: [text(`m${i}`, `u${i}@lid`, `שחקן מספר${i}`)] as any })));
    expect(weekly.messagesCollected).toHaveLength(20);
  });
});
