import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WASocket } from '@whiskeysockets/baileys';
import type { TemplateState, WeeklyState } from '../types.js';

// ---------------------------------------------------------------------------
// In-memory state that backs the mocked "file system"
// ---------------------------------------------------------------------------
let mockWeekly: WeeklyState;
let mockTemplate: TemplateState;
let mockRegistry: Record<string, string> = {};
let mockAdmins: { userId: string; name: string }[] = [];

// ---------------------------------------------------------------------------
// Module mocks — must appear before any imports of the module under test
// ---------------------------------------------------------------------------
vi.mock('./state.js', () => ({
  loadWeekly: vi.fn(() => Promise.resolve(structuredClone(mockWeekly))),
  saveWeekly: vi.fn((w: WeeklyState) => {
    mockWeekly = structuredClone(w);
    return Promise.resolve();
  }),
  loadTemplate: vi.fn(() => Promise.resolve(structuredClone(mockTemplate))),
  saveTemplate: vi.fn((t: TemplateState) => {
    mockTemplate = structuredClone(t);
    return Promise.resolve();
  }),
  loadBotControl: vi.fn(() => Promise.resolve({ sleeping: false })),
  loadAdmins: vi.fn(() => Promise.resolve(mockAdmins)),
}));

vi.mock('./claude.js', () => ({
  parseRegistrationMessages: vi.fn(),
}));

let mockRoster: any[] = [];
vi.mock('../teams/playerCache.js', () => ({ loadPlayerCache: vi.fn(async () => ({ fetchedAt: null, players: mockRoster })) }));
vi.mock('./registry.js', () => ({
  updateRegistry: vi.fn((name: string, lid: string) => { mockRegistry[name] = lid; return Promise.resolve(); }),
  loadRegistry: vi.fn(() => Promise.resolve(mockRegistry)),
}));

// Simulate addPlayerToTemplate filling the first null slot
vi.mock('./admin.js', () => ({
  addPlayerToTemplate: vi.fn((template: TemplateState, player: any) => {
    const idx = template.slots.findIndex(s => s === null);
    if (idx !== -1) {
      template.slots[idx] = player;
    } else {
      template.waitingList.push(player);
    }
  }),
  removePlayerFromTemplate: vi.fn(() => ({ promoted: null })),
  promoteFromWaitingList: vi.fn(() => null),
}));

vi.mock('./template.js', () => ({
  renderTemplate: vi.fn(() => 'rendered template'),
}));

vi.mock('../config/env.js', () => ({
  config: {
    groupJids: {
      managers: '111@g.us',
      players: '222@g.us',
    },
  },
}));

vi.mock('../utils/helpers.js', () => ({
  normalizeJid: vi.fn((jid: string) => jid),
}));

vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Imports of the module under test (after vi.mock declarations)
// ---------------------------------------------------------------------------
import {
  collectRegistrationMessage,
  editCollectedMessage,
  removeCollectedMessage,
  processCollectedMessages,
} from './registration.js';
import { parseRegistrationMessages } from './claude.js';
import { removePlayerFromTemplate } from './admin.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeWeekly(): WeeklyState {
  return { messagesCollected: [], userIdMap: {} };
}

function makeTemplate(): TemplateState {
  return {
    weekOf: '2026-02-28',
    warmupTime: '21:00',
    startTime: '21:30',
    commitmentTime: '20:00',
    slots: Array(24).fill(null),
    waitingList: [],
    registrationOpen: true,
    firstApprovalDone: true,
  };
}

const mockSock = {
  sendMessage: vi.fn(() => Promise.resolve({ key: { id: 'sent-msg-id' } })),
} as unknown as WASocket;

const USER_JID = 'user1@s.whatsapp.net';

// ---------------------------------------------------------------------------
// collectRegistrationMessage
// ---------------------------------------------------------------------------
describe('collectRegistrationMessage', () => {
  beforeEach(() => {
    mockWeekly = makeWeekly();
    mockTemplate = makeTemplate();
    vi.clearAllMocks();
  });

  it('stores a message in the buffer', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');

    expect(mockWeekly.messagesCollected).toHaveLength(1);
    expect(mockWeekly.messagesCollected[0]).toMatchObject({
      msgId: 'msg1',
      senderJid: USER_JID,
      text: 'איתי',
    });
  });

  it('records a timestamp', async () => {
    const before = Date.now();
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');
    const after = Date.now();

    expect(mockWeekly.messagesCollected[0].timestamp).toBeGreaterThanOrEqual(before);
    expect(mockWeekly.messagesCollected[0].timestamp).toBeLessThanOrEqual(after);
  });

  it('accumulates multiple messages', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');
    await collectRegistrationMessage('msg2', 'user2@s.whatsapp.net', 'יוסי כהן');

    expect(mockWeekly.messagesCollected).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// editCollectedMessage
// ---------------------------------------------------------------------------
describe('editCollectedMessage', () => {
  beforeEach(() => {
    mockWeekly = {
      messagesCollected: [
        { msgId: 'msg1', senderJid: USER_JID, text: 'איתי', timestamp: 1000 },
      ],
      userIdMap: {},
    };
    mockTemplate = makeTemplate();
    vi.clearAllMocks();
  });

  it('updates text for the matching msgId', async () => {
    await editCollectedMessage('msg1', 'איתי גביש');
    expect(mockWeekly.messagesCollected[0].text).toBe('איתי גביש');
  });

  it('does nothing for an unknown msgId', async () => {
    await editCollectedMessage('unknown-id', 'שם אחר');
    expect(mockWeekly.messagesCollected[0].text).toBe('איתי'); // unchanged
  });

  it('preserves all other fields on the message', async () => {
    await editCollectedMessage('msg1', 'איתי גביש');
    const m = mockWeekly.messagesCollected[0];
    expect(m.msgId).toBe('msg1');
    expect(m.senderJid).toBe(USER_JID);
    expect(m.timestamp).toBe(1000);
  });
});

// ---------------------------------------------------------------------------
// removeCollectedMessage
// ---------------------------------------------------------------------------
describe('removeCollectedMessage', () => {
  beforeEach(() => {
    mockWeekly = {
      messagesCollected: [
        { msgId: 'msg1', senderJid: USER_JID, text: 'איתי גביש', timestamp: 1000 },
        { msgId: 'msg2', senderJid: 'user2@s.whatsapp.net', text: 'יוסי כהן', timestamp: 2000 },
      ],
      userIdMap: {},
    };
    vi.clearAllMocks();
  });

  it('removes the message with the given msgId', async () => {
    await removeCollectedMessage('msg1');
    expect(mockWeekly.messagesCollected).toHaveLength(1);
    expect(mockWeekly.messagesCollected[0].msgId).toBe('msg2');
  });

  it('does nothing for an unknown msgId', async () => {
    await removeCollectedMessage('unknown-id');
    expect(mockWeekly.messagesCollected).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// processCollectedMessages — the edit-then-register flow
// ---------------------------------------------------------------------------
describe('processCollectedMessages', () => {
  beforeEach(() => {
    mockWeekly = makeWeekly();
    mockTemplate = makeTemplate();
    vi.clearAllMocks();
    // Default: LLM returns no actions (overridden per-test as needed)
    vi.mocked(parseRegistrationMessages).mockResolvedValue([]);
  });

  // -------------------------------------------------------------------------
  // Core scenario: the bug that was reported
  // -------------------------------------------------------------------------
  it('registers player after single-word message is edited to full name', async () => {
    // Player wrote "איתי" (one word — LLM would reject it), then edited to "איתי גביש"
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');
    await editCollectedMessage('msg1', 'איתי גביש');

    // LLM sees the edited text and extracts a valid registration
    vi.mocked(parseRegistrationMessages).mockResolvedValue([
      { type: 'register', name: 'איתי גביש', userId: USER_JID },
    ]);

    await processCollectedMessages(mockSock);

    // Player should be in the weekly map
    expect(mockWeekly.userIdMap[USER_JID]).toBe('איתי גביש');
    // Player should occupy a slot in the template
    const slot = mockTemplate.slots.find(s => s?.name === 'איתי גביש');
    expect(slot).toBeTruthy();
  });

  it('sends the edited text to the LLM, not the original single-word text', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');
    await editCollectedMessage('msg1', 'איתי גביש');

    await processCollectedMessages(mockSock);

    const calledMessages = vi.mocked(parseRegistrationMessages).mock.calls[0]?.[0];
    expect(calledMessages).toBeDefined();
    expect(calledMessages[0].text).toBe('איתי גביש'); // edited, not original
  });

  // -------------------------------------------------------------------------
  // Registration validation (name must have ≥ 2 words)
  // -------------------------------------------------------------------------
  it('does NOT register when LLM returns a single-word name', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([
      { type: 'register', name: 'איתי', userId: USER_JID }, // one word
    ]);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.userIdMap[USER_JID]).toBeUndefined();
    expect(mockTemplate.slots.every(s => s === null)).toBe(true);
  });

  it('registers player when LLM returns a valid two-word name', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי גביש');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([
      { type: 'register', name: 'איתי גביש', userId: USER_JID },
    ]);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.userIdMap[USER_JID]).toBe('איתי גביש');
  });

  // -------------------------------------------------------------------------
  // Idempotency: already-registered player is not double-registered
  // -------------------------------------------------------------------------
  it('does NOT re-register a player already in userIdMap', async () => {
    mockWeekly.userIdMap[USER_JID] = 'איתי גביש'; // already registered

    await collectRegistrationMessage('msg2', USER_JID, 'בפנים שוב');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([
      { type: 'register', name: 'איתי גביש', userId: USER_JID },
    ]);

    await processCollectedMessages(mockSock);

    // addPlayerToTemplate must NOT have been called
    const { addPlayerToTemplate } = await import('./admin.js');
    expect(vi.mocked(addPlayerToTemplate)).not.toHaveBeenCalled();
    // Template slots all still null (nothing was added)
    expect(mockTemplate.slots.every(s => s === null)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Buffer management
  // -------------------------------------------------------------------------
  it('clears the message buffer regardless of LLM result', async () => {
    await collectRegistrationMessage('msg1', USER_JID, 'איתי גביש');
    // LLM returns nothing — early return in processMessages
    vi.mocked(parseRegistrationMessages).mockResolvedValue([]);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.messagesCollected).toHaveLength(0);
  });

  it('does nothing (no LLM call) when the buffer is empty', async () => {
    // messagesCollected is [] from makeWeekly()
    await processCollectedMessages(mockSock);

    expect(parseRegistrationMessages).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Multiple players in one batch
  // -------------------------------------------------------------------------
  it('registers multiple players from a single batch', async () => {
    const USER2_JID = 'user2@s.whatsapp.net';
    await collectRegistrationMessage('msg1', USER_JID, 'איתי גביש');
    await collectRegistrationMessage('msg2', USER2_JID, 'יוסי כהן');

    vi.mocked(parseRegistrationMessages).mockResolvedValue([
      { type: 'register', name: 'איתי גביש', userId: USER_JID },
      { type: 'register', name: 'יוסי כהן', userId: USER2_JID },
    ]);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.userIdMap[USER_JID]).toBe('איתי גביש');
    expect(mockWeekly.userIdMap[USER2_JID]).toBe('יוסי כהן');
    const filled = mockTemplate.slots.filter(s => s !== null);
    expect(filled).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 2026-11-21 incident fixes
// ---------------------------------------------------------------------------
describe('processCollectedMessages — 2026-11-21 fixes', () => {
  const P = (name: string, userId: string) => ({ name, userId, isLaundry: false, isEquipment: false, isReserve: false });

  beforeEach(() => {
    mockWeekly = makeWeekly();
    mockTemplate = makeTemplate();
    mockRegistry = {};
    mockAdmins = [];
    vi.clearAllMocks();
  });

  it('keeps the messages for retry when Claude fails (they used to be lost)', async () => {
    await collectRegistrationMessage('m1', USER_JID, 'מבטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue(null);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.messagesCollected).toHaveLength(1);
    expect(mockWeekly.messagesCollected[0]).toMatchObject({ text: 'מבטל', attempts: 1 });
    expect(mockSock.sendMessage).not.toHaveBeenCalled();
  });

  it('gives up after 3 failed attempts and tells the admins', async () => {
    mockWeekly.messagesCollected = [{ msgId: 'm1', senderJid: USER_JID, text: 'מבטל', timestamp: 1, attempts: 2 }];
    vi.mocked(parseRegistrationMessages).mockResolvedValue(null);

    await processCollectedMessages(mockSock);

    expect(mockWeekly.messagesCollected).toHaveLength(0);
    expect(mockSock.sendMessage).toHaveBeenCalledWith('111@g.us', expect.objectContaining({ text: expect.stringContaining('מבטל') }));
  });

  it('does not repost the list when nothing changed', async () => {
    mockTemplate.slots[0] = P('יהודה ברקת', USER_JID);
    mockWeekly.userIdMap[USER_JID] = 'יהודה ברקת';
    await collectRegistrationMessage('m1', USER_JID, 'יהודה ברקת');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'register', name: 'יהודה ברקת', userId: USER_JID }]);

    await processCollectedMessages(mockSock);

    expect(mockSock.sendMessage).not.toHaveBeenCalled();
  });

  it('"וקסמן ביטל" does not cancel the sender — it is reported to the admins', async () => {
    const SHMUEL = 'shmuel@lid';
    mockTemplate.slots[0] = P('שמואל נחמני', SHMUEL);
    mockWeekly.userIdMap[SHMUEL] = 'שמואל נחמני';
    mockRegistry['אלמוג וקסמן'] = 'almog@lid';
    await collectRegistrationMessage('m1', SHMUEL, 'וקסמן ביטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'cancel', name: '', userId: SHMUEL }]);

    await processCollectedMessages(mockSock);

    expect(mockTemplate.slots[0]?.name).toBe('שמואל נחמני');
    expect(mockSock.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockSock.sendMessage).toHaveBeenCalledWith('111@g.us', expect.objectContaining({ text: expect.stringContaining('וקסמן ביטל') }));
  });

  it('a plain "מבטל" still cancels the sender', async () => {
    const DINO = 'dino@lid';
    mockTemplate.slots[0] = P('עדן שקד', DINO);
    mockWeekly.userIdMap[DINO] = 'עדן שקד';
    mockRegistry['עדן שקד'] = DINO;
    mockRegistry['עדן ארזי'] = 'other@lid';
    await collectRegistrationMessage('m1', DINO, 'מבטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'cancel', name: '', userId: DINO }]);

    await processCollectedMessages(mockSock);

    // removePlayerFromTemplate is mocked in this file — assert it was asked to remove the sender
    expect(removePlayerFromTemplate).toHaveBeenCalledWith(expect.anything(), DINO);
    expect(mockWeekly.userIdMap[DINO]).toBeUndefined();
  });

  it('registering someone else does not store the sender id under that name', async () => {
    const BAR = 'bar@lid';
    const NITAY = 'nitay@lid';
    mockAdmins = [{ userId: BAR, name: 'בר לביא' }];
    mockRegistry['איתן דרור'] = NITAY;
    await collectRegistrationMessage('m1', BAR, 'איתן דרור המתנה');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'register', name: 'איתן דרור', userId: BAR }]);

    await processCollectedMessages(mockSock);

    expect(mockRegistry['איתן דרור']).toBe(NITAY);
    expect(mockTemplate.slots[0]).toMatchObject({ name: 'איתן דרור', userId: NITAY });
    // ...and the sender can still cancel the name they registered
    await collectRegistrationMessage('m2', BAR, 'מבטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'cancel', name: '', userId: BAR }]);
    await processCollectedMessages(mockSock);
    expect(mockTemplate.slots[0]).toBeNull();
  });

  it('a first-timer with an English display name registers themselves', async () => {
    mockRegistry['Tal Rimon'] = USER_JID;
    await collectRegistrationMessage('m1', USER_JID, 'טל רימון');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'register', name: 'טל רימון', userId: USER_JID }]);

    await processCollectedMessages(mockSock);

    expect(mockRegistry['טל רימון']).toBe(USER_JID);
    expect(mockTemplate.slots[0]).toMatchObject({ name: 'טל רימון', userId: USER_JID });
  });

  it('an unclear message ("מחקתי בטעות") removes nobody and is reported to the admins', async () => {
    const SHAREL = 'sharel@lid';
    mockTemplate.waitingList = [P('שראל שרעבי', SHAREL)];
    mockWeekly.userIdMap[SHAREL] = 'שראל שרעבי';
    await collectRegistrationMessage('m1', SHAREL, 'מחקתי בטעות');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'unclear', name: '', userId: SHAREL }]);

    await processCollectedMessages(mockSock);

    expect(mockTemplate.waitingList.map(w => w.name)).toEqual(['שראל שרעבי']);
    expect(mockSock.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockSock.sendMessage).toHaveBeenCalledWith('111@g.us', expect.objectContaining({ text: expect.stringContaining('מחקתי בטעות') }));
  });

  it('unclear chatter from someone not on the list is not reported', async () => {
    await collectRegistrationMessage('m1', 'rand@lid', 'חחח');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'unclear', name: '', userId: 'rand@lid' }]);
    await processCollectedMessages(mockSock);
    expect(mockSock.sendMessage).not.toHaveBeenCalled();
  });
  it('a stale weekly name cannot cancel another player who carries that name', async () => {
    // Sender's weekly entry says "דוד כהן", but the "דוד כהן" now on the list is a different person
    // (the sender's own entry was removed by an admin and the other one registered later).
    const SENDER = 'sender@lid';
    const OTHER = 'other@lid';
    mockTemplate.slots[0] = P('דוד כהן', OTHER);
    mockWeekly.userIdMap[SENDER] = 'דוד כהן';
    await collectRegistrationMessage('m1', SENDER, 'מבטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'cancel', name: '', userId: SENDER }]);

    await processCollectedMessages(mockSock);

    expect(mockTemplate.slots[0]).toMatchObject({ name: 'דוד כהן', userId: OTHER });
  });

  it('the name fallback still cancels an override entry (no WhatsApp id)', async () => {
    const SENDER = 'sender@lid';
    mockTemplate.slots[0] = P('דוד כהן', '');
    mockWeekly.userIdMap[SENDER] = 'דוד כהן';
    await collectRegistrationMessage('m1', SENDER, 'מבטל');
    vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'cancel', name: '', userId: SENDER }]);

    await processCollectedMessages(mockSock);

    expect(mockTemplate.slots[0]).toBeNull();
  });

  it('a linked player registering a relative: the entry and directory do not get the sender id', async () => {
    mockRoster = [{ id: 1, name: 'רון כהן', aliases: [], whatsappId: 'ron@lid' }];
    try {
      await collectRegistrationMessage('m1', 'ron@lid', 'משה כהן');
      vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type: 'register', name: 'משה כהן', userId: 'ron@lid' }]);
      await processCollectedMessages(mockSock);
      expect(mockTemplate.slots[0]).toMatchObject({ name: 'משה כהן', userId: '', registeredBy: 'ron@lid' });
      expect(mockRegistry['משה כהן']).toBeUndefined();
    } finally {
      mockRoster = [];
    }
  });

  describe('a player someone else added writes "מבטל"', () => {
    const MOSHE = 'moshe@lid';
    const cancel = async (type: 'cancel' | 'cancel_waiting' = 'cancel') => {
      await collectRegistrationMessage('m1', MOSHE, 'מבטל');
      vi.mocked(parseRegistrationMessages).mockResolvedValue([{ type, name: '', userId: MOSHE }]);
      await processCollectedMessages(mockSock);
    };
    const adminsTold = () => vi.mocked(mockSock.sendMessage).mock.calls.some(c => c[0] === '111@g.us' && (c[1] as any).text.includes('מבטל'));
    beforeEach(() => { mockRoster = []; });

    it('linked in TeamsBuilder: recognised and removed', async () => {
      mockRoster = [{ id: 7, name: 'משה כהן', aliases: [], whatsappId: MOSHE }];
      mockTemplate.slots[0] = { ...P('משה כהן', ''), playerId: 7, registeredBy: 'ron@lid' };
      await cancel();
      expect(removePlayerFromTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ slots: expect.arrayContaining([expect.objectContaining({ name: 'משה כהן', userId: MOSHE })]) }), MOSHE);
      expect(adminsTold()).toBe(false);
      mockRoster = [];
    });

    it('linked and on the waiting list: "מבטל המתנה" removes them', async () => {
      mockRoster = [{ id: 7, name: 'משה כהן', aliases: [], whatsappId: MOSHE }];
      mockTemplate.waitingList = [{ ...P('משה כהן', ''), playerId: 7 }];
      await cancel('cancel_waiting');
      expect(mockTemplate.waitingList).toEqual([]);
      mockRoster = [];
    });

    it('unknown WhatsApp id: nobody is removed and the admins are told', async () => {
      mockTemplate.slots[0] = P('משה כהן', '');
      await cancel();
      expect(mockTemplate.slots[0]?.name).toBe('משה כהן');
      expect(removePlayerFromTemplate).not.toHaveBeenCalled();
      expect(adminsTold()).toBe(true);
    });

    it('a matching WhatsApp display name alone cannot cancel someone', async () => {
      mockRegistry['משה כהן'] = MOSHE;
      mockTemplate.slots[0] = P('משה כהן', '');
      await cancel();
      expect(mockTemplate.slots[0]?.name).toBe('משה כהן');
      expect(adminsTold()).toBe(true);
      delete mockRegistry['משה כהן'];
    });
  });
});
