// Approving the weekly list: only an admin's 👍 on the approval message. Text never approves.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ADMIN = 'admin@lid';
const MANAGERS = 'managers@g.us';
const BOT = '999@s.whatsapp.net';
const { create, executeAdminCommand } = vi.hoisted(() => ({ create: vi.fn(), executeAdminCommand: vi.fn() }));

vi.mock('../config/env.js', () => ({
  config: { logLevel: 'silent', groupJids: { managers: 'managers@g.us', players: 'players@g.us', test: 'test@g.us' } },
}));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create }; } }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../bot/state.js', () => ({
  isAdmin: vi.fn(async (jid: string) => jid === 'admin@lid'),
  loadAdmins: vi.fn(async () => []),
  loadTemplate: vi.fn(async () => ({
    weekOf: '2026-12-26', warmupTime: '20:30', startTime: '20:45', commitmentTime: '22:45',
    slots: new Array(24).fill(null), waitingList: [], registrationOpen: true, firstApprovalDone: false,
  })),
  loadBotControl: vi.fn(async () => ({ sleeping: false })), saveBotControl: vi.fn(),
  loadPendingApprovalMessageId: vi.fn(async () => 'list-msg'), savePendingApprovalMessageId: vi.fn(),
}));
vi.mock('../bot/admin.js', () => ({ executeAdminCommand, overrideTemplateFromText: vi.fn(), announcePromotions: vi.fn(async () => []) }));
vi.mock('../bot/registry.js', () => ({ learnName: vi.fn(async () => {}), cleanDisplayName: (n: string) => n, loadRegistry: vi.fn(async () => ({})) }));
vi.mock('../bot/registration.js', () => ({
  collectRegistrationMessage: vi.fn(), removeCollectedMessage: vi.fn(), editCollectedMessage: vi.fn(), clearCollectedMessages: vi.fn(),
}));
vi.mock('../teams/flow.js', () => ({ generateTeams: vi.fn(), handleTeamsReaction: vi.fn(async () => false), describeTeamsState: vi.fn(async () => '') }));
vi.mock('../teams/deps.js', () => ({ teamsFlowDeps: vi.fn(() => ({})) }));
vi.mock('../teams/playerCache.js', () => ({ teamsBuilderClientFromEnv: vi.fn(() => null), loadPlayerCache: vi.fn(async () => ({ players: [] })) }));

import { handleMessagesUpsert } from './message.js';

const sock = { user: { id: BOT }, sendMessage: vi.fn(async (..._a: any[]) => ({ key: { id: 'x' } })) } as any;
const deliver = (from: string, message: any) => handleMessagesUpsert(sock)({
  type: 'notify', messages: [{ key: { remoteJid: MANAGERS, participant: from, id: 'm1', fromMe: false }, message }],
} as any);
const react = (emoji: string, from = ADMIN, id = 'list-msg') => deliver(from, { reactionMessage: { key: { id }, text: emoji } });
const write = (text: string) => deliver(ADMIN, { extendedTextMessage: { text: `@999 ${text}`, contextInfo: { mentionedJid: [BOT] } } });

beforeEach(() => {
  vi.clearAllMocks();
  create.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
});

describe('weekly list approval', () => {
  it.each(['👍', '👍🏽'])('admin %s on the approval message approves', async emoji => {
    await react(emoji);
    expect(executeAdminCommand).toHaveBeenCalledWith(sock, expect.anything(), { type: 'approve' }, ADMIN);
  });

  it('other emojis, other messages and non-admins do not approve', async () => {
    await react('👎');
    await react('❤️');
    await react('👍', ADMIN, 'another-msg');
    await react('👍', 'player@lid');
    expect(executeAdminCommand).not.toHaveBeenCalled();
  });

  it.each(['מאושר', 'אני מאשר', 'לא מאושר', 'אישור!'])('writing "%s" does not approve; the bot points to 👍', async text => {
    await write(text);
    expect(executeAdminCommand).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(sock.sendMessage.mock.calls.map((c: any[]) => c[0])).toEqual([MANAGERS]);
    expect(sock.sendMessage.mock.calls[0][1].text).toContain('👍');
  });

  it('a request that only mentions the word goes to the assistant', async () => {
    await write('תוסיף את דן לוי, כבר מאושר');
    expect(create).toHaveBeenCalled();
    expect(executeAdminCommand).not.toHaveBeenCalled();
  });
});
