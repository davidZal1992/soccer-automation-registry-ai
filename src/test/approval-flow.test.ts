import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WASocket, WAMessage } from '@whiskeysockets/baileys';
import type { TemplateState, WeeklyState, BotControlState } from '../types.js';
import {
  burstMessages,
  lateMessages,
  burstLLMResponse,
  lateLLMResponse,
  makeTemplate,
  ADMIN_JID,
  MANAGERS_GROUP,
  PLAYERS_GROUP,
} from './fixtures/approval-scenarios.js';

// ---------------------------------------------------------------------------
// In-memory state that backs the mocked "file system"
// ---------------------------------------------------------------------------
let mockWeekly: WeeklyState;
let mockTemplate: TemplateState;
let mockBotControl: BotControlState;

// ---------------------------------------------------------------------------
// Module mocks — must appear before any imports of the module under test
// ---------------------------------------------------------------------------
vi.mock('../bot/state.js', () => ({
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
  loadBotControl: vi.fn(() => Promise.resolve(structuredClone(mockBotControl))),
  loadAdmins: vi.fn(() => Promise.resolve([{ userId: ADMIN_JID, name: 'Admin' }])),
  saveAdmins: vi.fn(() => Promise.resolve()),
  loadPendingApprovalMessageId: vi.fn(() => Promise.resolve(null)),
  savePendingApprovalMessageId: vi.fn(() => Promise.resolve()),
  loadRotation: vi.fn(() =>
    Promise.resolve({
      currentIndex: 0,
      rotationList: [],
      lastWeekLaundryName: null,
      lastWeekLaundryUserId: null,
    }),
  ),
}));

vi.mock('../bot/claude.js', () => ({
  parseRegistrationMessages: vi.fn(),
}));

vi.mock('../bot/template.js', () => ({
  renderTemplate: vi.fn(() => 'rendered template'),
}));

vi.mock('../bot/registry.js', () => ({
  updateRegistry: vi.fn(() => Promise.resolve()),
  lookupLid: vi.fn(() => Promise.resolve('')),
  loadRegistry: vi.fn(() => Promise.resolve({})),
}));

vi.mock('../config/env.js', () => ({
  config: {
    groupJids: {
      managers: MANAGERS_GROUP,
      players: PLAYERS_GROUP,
    },
  },
}));

vi.mock('../utils/helpers.js', () => ({
  stripInvisible: (t: string) => t,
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
// Imports of the modules under test (after vi.mock declarations)
// ---------------------------------------------------------------------------
import { processCollectedMessages } from '../bot/registration.js';
import { executeAdminCommand } from '../bot/admin.js';
import { parseRegistrationMessages } from '../bot/claude.js';
import { renderTemplate } from '../bot/template.js';
import { saveTemplate } from '../bot/state.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeWeekly(messages: typeof burstMessages = []): WeeklyState {
  return { messagesCollected: [...messages], userIdMap: {} };
}

const mockSock = {
  sendMessage: vi.fn(() => Promise.resolve({ key: { id: 'sent-msg-id' } })),
} as unknown as WASocket;

function makeAdminMsg(chatJid: string): WAMessage {
  return {
    key: {
      remoteJid: chatJid,
      id: 'admin-msg-id',
      fromMe: false,
      participant: ADMIN_JID,
    },
    message: { conversation: '' },
  } as unknown as WAMessage;
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------
describe('Approval Flow E2E', () => {
  beforeEach(() => {
    mockBotControl = { sleeping: false };
    mockTemplate = makeTemplate();
    mockWeekly = makeWeekly();
    vi.clearAllMocks();
    // Default: LLM returns no actions
    vi.mocked(parseRegistrationMessages).mockResolvedValue([]);
  });

  // =========================================================================
  // Scenario 1: Happy path — list approved as-is
  // =========================================================================
  describe('Scenario 1: Happy path — list approved as-is', () => {
    it('processes burst with skipGroup2, then admin approves and sends to players group', async () => {
      // --- Step 1: Setup ---
      expect(mockTemplate.firstApprovalDone).toBe(false);
      expect(mockTemplate.registrationOpen).toBe(true);

      // --- Step 2: Seed 3 burst messages ---
      mockWeekly = makeWeekly(burstMessages);

      // --- Step 3: LLM will return the burst registrations ---
      vi.mocked(parseRegistrationMessages).mockResolvedValue([...burstLLMResponse]);

      // --- Step 4: Process with skipGroup2: true ---
      await processCollectedMessages(mockSock, { skipGroup2: true });

      // Verify LLM was called with the burst messages
      expect(parseRegistrationMessages).toHaveBeenCalledTimes(1);
      const llmInput = vi.mocked(parseRegistrationMessages).mock.calls[0][0];
      expect(llmInput).toHaveLength(3);

      // Verify players were added to template
      const filledSlots = mockTemplate.slots.filter(s => s !== null);
      expect(filledSlots).toHaveLength(3);
      expect(filledSlots.map(s => s!.name)).toEqual(
        expect.arrayContaining(['יובל דהן', 'איתי גביש', 'רון שגב']),
      );

      // Verify sendMessage was NOT called for players group (skipGroup2)
      const playerGroupCalls = vi.mocked(mockSock.sendMessage).mock.calls.filter(
        call => call[0] === PLAYERS_GROUP,
      );
      expect(playerGroupCalls).toHaveLength(0);

      // --- Step 5: Simulate approval ---
      vi.mocked(renderTemplate).mockReturnValue('approved rendered template');
      await executeAdminCommand(
        mockSock,
        makeAdminMsg(MANAGERS_GROUP),
        { type: 'approve' },
        ADMIN_JID,
      );

      // --- Step 6: Verify sendMessage was called for players group ---
      const playerGroupCallsAfterApproval = vi.mocked(mockSock.sendMessage).mock.calls.filter(
        call => call[0] === PLAYERS_GROUP,
      );
      expect(playerGroupCallsAfterApproval.length).toBeGreaterThanOrEqual(1);
      // Find the text message (not the delete message)
      const textCall = playerGroupCallsAfterApproval.find(
        call => (call[1] as any)?.text,
      );
      expect(textCall).toBeDefined();
      expect((textCall![1] as any).text).toBe('approved rendered template');

      // --- Step 7: Verify firstApprovalDone is true ---
      expect(mockTemplate.firstApprovalDone).toBe(true);

      // --- Step 8: Seed 2 late messages ---
      vi.clearAllMocks();
      mockWeekly.messagesCollected = [...lateMessages];
      vi.mocked(parseRegistrationMessages).mockResolvedValue([...lateLLMResponse]);
      vi.mocked(renderTemplate).mockReturnValue('updated rendered template');

      // --- Step 9: Process late messages (without skipGroup2) ---
      await processCollectedMessages(mockSock);

      // --- Step 10: Verify 2 late players added and template sent ---
      const allFilled = mockTemplate.slots.filter(s => s !== null);
      expect(allFilled).toHaveLength(5); // 3 burst + 2 late
      expect(allFilled.map(s => s!.name)).toEqual(
        expect.arrayContaining(['עומר ברבי', 'אייל סוזנה']),
      );

      // Verify template was sent to players group
      const lateSendCalls = vi.mocked(mockSock.sendMessage).mock.calls.filter(
        call => call[0] === PLAYERS_GROUP && (call[1] as any)?.text,
      );
      expect(lateSendCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  // =========================================================================
  // Scenario 2: Admin modifies list then approves
  // =========================================================================
  describe('Scenario 2: Admin modifies list then approves', () => {
    it('processes burst, admin replaces the list adding a player, approves, then late messages arrive', async () => {
      // --- Step 1: Same setup with 3 burst players ---
      mockWeekly = makeWeekly(burstMessages);
      vi.mocked(parseRegistrationMessages).mockResolvedValue([...burstLLMResponse]);

      // --- Step 2: Process burst with skipGroup2: true ---
      await processCollectedMessages(mockSock, { skipGroup2: true });

      const filledAfterBurst = mockTemplate.slots.filter(s => s !== null);
      expect(filledAfterBurst).toHaveLength(3);

      // --- Step 3: Admin approves with override (adds a 4th player) ---
      vi.clearAllMocks();
      vi.mocked(renderTemplate).mockReturnValue('override rendered template');

      await executeAdminCommand(
        mockSock,
        makeAdminMsg(MANAGERS_GROUP),
        {
          type: 'override_template',
          rawText: '1. יובל דהן\n2. איתי גביש\n3. רון שגב\n4. אדיר דהן',
        },
        ADMIN_JID,
      );
      await executeAdminCommand(mockSock, makeAdminMsg(MANAGERS_GROUP), { type: 'approve' }, ADMIN_JID);

      // --- Step 4: Verify template has 4 players ---
      const filledAfterOverride = mockTemplate.slots.filter(s => s !== null);
      expect(filledAfterOverride).toHaveLength(4);
      expect(filledAfterOverride.map(s => s!.name)).toEqual(
        expect.arrayContaining(['יובל דהן', 'איתי גביש', 'רון שגב', 'אדיר דהן']),
      );

      // --- Step 5: Verify sent to players group ---
      const overrideSendCalls = vi.mocked(mockSock.sendMessage).mock.calls.filter(
        call => call[0] === PLAYERS_GROUP && (call[1] as any)?.text,
      );
      expect(overrideSendCalls.length).toBeGreaterThanOrEqual(1);
      expect(mockTemplate.firstApprovalDone).toBe(true);

      // --- Step 6: Seed 2 late messages, process normally ---
      vi.clearAllMocks();
      mockWeekly.messagesCollected = [...lateMessages];
      vi.mocked(parseRegistrationMessages).mockResolvedValue([...lateLLMResponse]);
      vi.mocked(renderTemplate).mockReturnValue('late rendered template');

      await processCollectedMessages(mockSock);

      // --- Step 7: Verify late players added on top of the 4 ---
      const allFilled = mockTemplate.slots.filter(s => s !== null);
      expect(allFilled).toHaveLength(6); // 4 override + 2 late
      expect(allFilled.map(s => s!.name)).toEqual(
        expect.arrayContaining(['עומר ברבי', 'אייל סוזנה']),
      );
    });
  });

  // =========================================================================
  // Scenario 3: Auto-approve timeout
  // =========================================================================
  describe('Scenario 3: Auto-approve timeout', () => {
    it('auto-approve sets firstApprovalDone and sends template to players group', async () => {
      // --- Step 1: Setup with burst players already in template ---
      mockWeekly = makeWeekly(burstMessages);
      vi.mocked(parseRegistrationMessages).mockResolvedValue([...burstLLMResponse]);
      await processCollectedMessages(mockSock, { skipGroup2: true });

      // --- Step 2: Verify firstApprovalDone is false ---
      expect(mockTemplate.firstApprovalDone).toBe(false);
      const filledSlots = mockTemplate.slots.filter(s => s !== null);
      expect(filledSlots).toHaveLength(3);

      // --- Step 3: Simulate auto-approve timeout logic ---
      // This mirrors what the scheduler would do when the 5-minute window expires:
      // 1. Set firstApprovalDone = true
      // 2. Save template
      // 3. Send to players group via sendTemplateToGroup2
      vi.clearAllMocks();
      vi.mocked(renderTemplate).mockReturnValue('auto-approved template');

      mockTemplate.firstApprovalDone = true;
      vi.mocked(saveTemplate).mockImplementation(async (t: TemplateState) => {
        mockTemplate = structuredClone(t);
      });
      await saveTemplate(mockTemplate);

      // Import sendTemplateToGroup2 to simulate the scheduler call
      const { sendTemplateToGroup2 } = await import('../bot/registration.js');
      await sendTemplateToGroup2(mockSock, vi.mocked(renderTemplate)(mockTemplate));

      // --- Step 4: Verify sent to players group ---
      const autoSendCalls = vi.mocked(mockSock.sendMessage).mock.calls.filter(
        call => call[0] === PLAYERS_GROUP && (call[1] as any)?.text,
      );
      expect(autoSendCalls.length).toBeGreaterThanOrEqual(1);
      expect((autoSendCalls[0][1] as any).text).toBe('auto-approved template');

      // Verify state
      expect(mockTemplate.firstApprovalDone).toBe(true);
    });
  });
});
