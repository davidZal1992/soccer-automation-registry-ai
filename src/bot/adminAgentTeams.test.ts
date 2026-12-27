import { describe, it, expect, vi, beforeEach } from 'vitest';

const create = vi.fn();
const generateTeams = vi.fn(async () => {});
let teamsConfigured = true;

vi.mock('../config/env.js', () => ({ config: { logLevel: 'silent', groupJids: { managers: 'admins@g.us', players: 'main@g.us' } } }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create }; } }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./state.js', () => ({
  loadTemplate: vi.fn(async () => ({
    weekOf: '2026-12-19', warmupTime: '20:30', startTime: '20:45', commitmentTime: '22:45',
    slots: new Array(24).fill(null), waitingList: [], registrationOpen: false, firstApprovalDone: true,
  })),
  loadAdmins: vi.fn(async () => [{ userId: 'admin@lid', name: 'מנהל' }]),
}));
vi.mock('./registry.js', () => ({ loadRegistry: vi.fn(async () => ({})), cleanDisplayName: (n: string) => n }));
vi.mock('./admin.js', () => ({ executeAdminCommand: vi.fn(), announcePromotions: vi.fn(async () => []) }));
vi.mock('../teams/flow.js', () => ({
  generateTeams,
  describeTeamsState: vi.fn(async () => 'Teams: split #1 was posted in this chat and is waiting for an admin 👍.'),
}));
vi.mock('../teams/deps.js', () => ({ teamsFlowDeps: vi.fn(() => ({})) }));
vi.mock('../teams/playerCache.js', () => ({ teamsBuilderClientFromEnv: vi.fn(() => (teamsConfigured ? {} : null)) }));

const { runAdminAgent } = await import('./adminAgent.js');

const sock = { sendMessage: vi.fn(async () => ({ key: { id: 'x' } })) } as any;
const msg = { key: { remoteJid: 'admins@g.us' } } as any;

const toolCall = (name: string) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 't1', name, input: {} }],
});
const endTurn = (text: string) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

beforeEach(() => {
  vi.clearAllMocks();
  teamsConfigured = true;
});

describe('admin agent — team splits by free text', () => {
  it('"תעשה שוב" → make_teams → new split; no extra summary message', async () => {
    create.mockResolvedValueOnce(toolCall('make_teams')).mockResolvedValueOnce(endTurn('עשיתי חלוקה חדשה'));
    await runAdminAgent(sock, msg, 'תעשה שוב', 'admin@lid');
    expect(generateTeams).toHaveBeenCalledWith(expect.anything(), 'admin@lid');
    expect(sock.sendMessage).not.toHaveBeenCalled(); // the flow posts the teams itself
  });

  it('tells the model whether a split is waiting, and offers make_teams', async () => {
    create.mockResolvedValueOnce(endTurn('?'));
    await runAdminAgent(sock, msg, 'תעשה שוב', 'admin@lid');
    const req = create.mock.calls[0][0];
    expect(req.messages[0].content).toContain('Teams: split #1 was posted in this chat and is waiting for an admin 👍.');
    expect(req.tools.map((t: any) => t.name)).toContain('make_teams');
    expect(req.system).toContain('only done by an admin reacting 👍');
  });

  it('without TeamsBuilder configured the tool is not offered', async () => {
    teamsConfigured = false;
    create.mockResolvedValueOnce(endTurn('לא הבנתי'));
    await runAdminAgent(sock, msg, 'תעשה שוב', 'admin@lid');
    const req = create.mock.calls[0][0];
    expect(req.tools.map((t: any) => t.name)).not.toContain('make_teams');
    expect(req.messages[0].content).not.toContain('Teams:');
  });

  it('there is no tool that sends or approves teams', async () => {
    create.mockResolvedValueOnce(endTurn('x'));
    await runAdminAgent(sock, msg, 'שלח את הקבוצות', 'admin@lid');
    const names: string[] = create.mock.calls[0][0].tools.map((t: any) => t.name);
    expect(names.filter(n => /send|approve/.test(n))).toEqual([]);
  });
});
