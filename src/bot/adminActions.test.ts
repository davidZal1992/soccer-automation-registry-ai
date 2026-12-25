import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TemplateState, PlayerSlot } from '../types.js';

let mockTemplate: TemplateState;

vi.mock('../config/env.js', () => ({
  config: { anthropicApiKey: 'k', logLevel: 'silent', groupJids: { managers: 'admins@g.us', players: 'main@g.us' } },
}));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: vi.fn() }; } }));
vi.mock('./state.js', () => ({
  loadTemplate: vi.fn(() => Promise.resolve(structuredClone(mockTemplate))),
  saveTemplate: vi.fn((t: TemplateState) => { mockTemplate = structuredClone(t); return Promise.resolve(); }),
  loadAdmins: vi.fn(() => Promise.resolve([])),
  saveAdmins: vi.fn(),
  loadRotation: vi.fn(() => Promise.resolve({})),
}));
vi.mock('./registry.js', () => ({ lookupLid: vi.fn(() => Promise.resolve(null)), loadRegistry: vi.fn(() => Promise.resolve({})) }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { executeAdminCommand } = await import('./admin.js');

const P = (name: string, userId: string): PlayerSlot => ({ name, userId, isLaundry: false, isEquipment: false, isReserve: false });
const sock = { sendMessage: vi.fn(() => Promise.resolve({ key: { id: 'x' } })) } as any;
const msg = { key: { remoteJid: 'admins@g.us' } } as any;

function fullList(): TemplateState {
  const slots = Array.from({ length: 24 }, (_, i) => P(`שחקן ${i + 1}`, `p${i + 1}@lid`));
  slots[11] = P('עדן ארזי', 'eden@lid');
  return {
    weekOf: '2026-11-21', warmupTime: '18:45', startTime: '19:00', commitmentTime: '21:00',
    slots, waitingList: [P('מוטי בן ארי', 'moti@lid'), P('דרי סלמון', 'dere@lid')],
    registrationOpen: true, firstApprovalDone: true,
  };
}

const mainGroupSends = () => sock.sendMessage.mock.calls.filter((c: any[]) => c[0] === 'main@g.us');

describe('admin actions (2026-11-21 fixes)', () => {
  beforeEach(() => { mockTemplate = fullList(); vi.clearAllMocks(); });

  it('"תבטל את עדן ארזי ותכניס במקומו את דרי סלמון" puts דרי in that slot and tags only him', async () => {
    await executeAdminCommand(sock, msg, { type: 'replace_player', outName: 'עדן ארזי', inName: 'דרי סלמון' }, 'admin@lid');

    expect(mockTemplate.slots[11]?.name).toBe('דרי סלמון');
    expect(mockTemplate.waitingList.map(w => w.name)).toEqual(['מוטי בן ארי']);
    const sends = mainGroupSends();
    expect(sends).toHaveLength(1);
    expect(sends[0][1].mentions).toEqual(['dere@lid']);
  });

  it('silent steps do not tag anyone in the main group (the agent announces once at the end)', async () => {
    await executeAdminCommand(sock, msg, { type: 'remove_player', name: 'עדן ארזי' }, 'admin@lid', { silent: true });
    expect(mockTemplate.slots[11]?.name).toBe('מוטי בן ארי');
    expect(mainGroupSends()).toHaveLength(0);
  });

  it('a non-silent remove tags the promoted player once', async () => {
    await executeAdminCommand(sock, msg, { type: 'remove_player', name: 'עדן ארזי' }, 'admin@lid');
    const sends = mainGroupSends();
    expect(sends).toHaveLength(1);
    expect(sends[0][1].mentions).toEqual(['moti@lid']);
  });

  it('a pasted list never tags anyone', async () => {
    const raw = mockTemplate.slots.map((s, i) => `${i + 1}. ${i === 11 ? 'מוטי בן ארי' : s!.name}`).join('\n');
    await executeAdminCommand(sock, msg, { type: 'override_template', rawText: raw }, 'admin@lid');
    expect(mainGroupSends()).toHaveLength(0);
  });

  it('a pasted list with invisible characters keeps clean names and their WhatsApp ids', async () => {
    const wj = String.fromCharCode(0x2060);
    await executeAdminCommand(sock, msg, { type: 'override_template', rawText: `1. ${wj}עדן ארזי\n2. ${wj}מוטי בן ארי` }, 'admin@lid');
    expect(mockTemplate.slots[0]).toMatchObject({ name: 'עדן ארזי', userId: 'eden@lid' });
    expect(mockTemplate.slots[1]).toMatchObject({ name: 'מוטי בן ארי', userId: 'moti@lid' });
  });
});
