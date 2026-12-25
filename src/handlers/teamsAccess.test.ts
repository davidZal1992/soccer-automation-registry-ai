// Who can make teams, through the REAL message handler and admin agent. The mocked model always
// answers "make_teams", so only our own code — not the model's judgement — can stop a request.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ADMIN = 'admin@lid';
const PLAYER = 'player@lid';
const MANAGERS = 'managers@g.us';
const PLAYERS = 'players@g.us';
const TEST = 'test@g.us';
const BOT = '999@s.whatsapp.net';

const { create, generateTeams, handleTeamsReaction } = vi.hoisted(() => ({
  create: vi.fn(), generateTeams: vi.fn(async () => {}), handleTeamsReaction: vi.fn(async () => true),
}));

vi.mock('../config/env.js', () => ({
  config: { logLevel: 'silent', groupJids: { managers: 'managers@g.us', players: 'players@g.us', test: 'test@g.us' } },
}));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create }; } }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../bot/state.js', () => ({
  isAdmin: vi.fn(async (jid: string) => jid === 'admin@lid'),
  loadAdmins: vi.fn(async () => [{ userId: 'admin@lid', name: 'מנהל' }]),
  loadTemplate: vi.fn(async () => ({
    weekOf: '2026-12-26', warmupTime: '20:30', startTime: '20:45', commitmentTime: '22:45',
    slots: new Array(24).fill(null), waitingList: [], registrationOpen: true, firstApprovalDone: true,
  })),
  loadBotControl: vi.fn(async () => ({ sleeping: false })),
  saveBotControl: vi.fn(),
  loadPendingApprovalMessageId: vi.fn(async () => null),
  savePendingApprovalMessageId: vi.fn(),
}));
vi.mock('../bot/admin.js', () => ({
  executeAdminCommand: vi.fn(), overrideTemplateFromText: vi.fn(), announcePromotions: vi.fn(async () => []),
}));
vi.mock('../bot/registry.js', () => ({ learnName: vi.fn(async () => {}), cleanDisplayName: (n: string) => n, loadRegistry: vi.fn(async () => ({})) }));
vi.mock('../bot/registration.js', () => ({
  collectRegistrationMessage: vi.fn(), removeCollectedMessage: vi.fn(),
  editCollectedMessage: vi.fn(), clearCollectedMessages: vi.fn(),
}));
vi.mock('../teams/flow.js', () => ({ generateTeams, handleTeamsReaction, describeTeamsState: vi.fn(async () => 'Teams: none') }));
vi.mock('../teams/deps.js', () => ({ teamsFlowDeps: vi.fn(() => ({})) }));
vi.mock('../teams/playerCache.js', () => ({ teamsBuilderClientFromEnv: vi.fn(() => ({})), loadPlayerCache: vi.fn(async () => ({ players: [] })) }));

import { handleMessagesUpsert } from './message.js';

const sock = { user: { id: BOT }, sendMessage: vi.fn(async () => ({ key: { id: 'x' } })) } as any;
const key = (chat: string, from: string) => ({ remoteJid: chat, participant: from, id: 'm1', fromMe: false });

const send = (chat: string, from: string, tagBot = true) => handleMessagesUpsert(sock)({
  type: 'notify',
  messages: [{
    key: key(chat, from),
    message: { extendedTextMessage: { text: '@999 תעשה קבוצות', contextInfo: { mentionedJid: tagBot ? [BOT] : [] } } },
  }],
} as any);

const thumbsUp = (chat: string, from: string) => handleMessagesUpsert(sock)({
  type: 'notify',
  messages: [{ key: key(chat, from), message: { reactionMessage: { key: { id: 'teams-msg' }, text: '👍' } } }],
} as any);

beforeEach(() => {
  vi.clearAllMocks();
  create.mockReset();
  create
    .mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'make_teams', input: {} }] })
    .mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
});

describe('who can ask the bot for teams', () => {
  it('admin tagging the bot in the admins group: allowed', async () => {
    await send(MANAGERS, ADMIN);
    expect(generateTeams).toHaveBeenCalledTimes(1);
    expect(generateTeams).toHaveBeenCalledWith(expect.anything(), ADMIN);
  });

  it.each([
    ['player in the main group', PLAYERS, PLAYER],
    ['admin in the main group', PLAYERS, ADMIN],
    ['non-admin in the admins group', MANAGERS, PLAYER],
    ['private chat with the bot, even from an admin', ADMIN, ADMIN],
  ])('%s: ignored — no teams, no reply, the model is not even called', async (_who, chat, from) => {
    await send(chat, from);
    expect(generateTeams).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('admin in the test group: the teams tool is not offered and is refused if called', async () => {
    await send(TEST, ADMIN);
    expect(create.mock.calls[0][0].tools.map((t: any) => t.name)).not.toContain('make_teams');
    expect(generateTeams).not.toHaveBeenCalled();
  });

  it('admin in the admins group without tagging the bot: ignored', async () => {
    await send(MANAGERS, ADMIN, false);
    expect(generateTeams).not.toHaveBeenCalled();
  });

  it('👍 in the main group never reaches the teams flow, even from an admin', async () => {
    await thumbsUp(PLAYERS, ADMIN);
    await thumbsUp(PLAYERS, PLAYER);
    expect(handleTeamsReaction).not.toHaveBeenCalled();
    await thumbsUp(MANAGERS, ADMIN);
    expect(handleTeamsReaction).toHaveBeenCalledTimes(1);
  });
});
