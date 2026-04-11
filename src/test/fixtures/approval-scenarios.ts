import type { CollectedMessage, TemplateState, PlayerSlot } from '../../types.js';

// Simulated Group 2 registration messages (the 12:00 burst)
export const burstMessages: CollectedMessage[] = [
  { msgId: 'burst-1', senderJid: '111@lid', text: 'יובל דהן', timestamp: 1000 },
  { msgId: 'burst-2', senderJid: '222@lid', text: 'איתי גביש', timestamp: 1001 },
  { msgId: 'burst-3', senderJid: '333@lid', text: 'רון שגב', timestamp: 1002 },
];

// Simulated Group 2 messages that arrive AFTER 12:05 (during admin review)
export const lateMessages: CollectedMessage[] = [
  { msgId: 'late-1', senderJid: '444@lid', text: 'עומר ברבי', timestamp: 2000 },
  { msgId: 'late-2', senderJid: '555@lid', text: 'אייל סוזנה', timestamp: 2001 },
];

// Simulated decrypt failure — message with no text but has pushName
export const decryptFailureMessage = {
  msgId: 'decrypt-fail-1',
  senderJid: '666@lid',
  text: '',
  pushName: 'ינון גביש',
  timestamp: 1003,
};

// Admin JIDs
export const ADMIN_JID = '162650512191597@lid';
export const BOT_JID = '274358920548519@lid';
export const MANAGERS_GROUP = '111@g.us';
export const PLAYERS_GROUP = '222@g.us';

// LLM mock responses for the burst messages
export const burstLLMResponse = [
  { type: 'register' as const, name: 'יובל דהן', userId: '111@lid' },
  { type: 'register' as const, name: 'איתי גביש', userId: '222@lid' },
  { type: 'register' as const, name: 'רון שגב', userId: '333@lid' },
];

// LLM mock responses for late messages
export const lateLLMResponse = [
  { type: 'register' as const, name: 'עומר ברבי', userId: '444@lid' },
  { type: 'register' as const, name: 'אייל סוזנה', userId: '555@lid' },
];

export function makeTemplate(overrides?: Partial<TemplateState>): TemplateState {
  return {
    weekOf: '2026-04-11',
    warmupTime: '20:30',
    startTime: '20:45',
    commitmentTime: '22:45',
    slots: Array(24).fill(null),
    waitingList: [],
    registrationOpen: true,
    firstApprovalDone: false,
    ...overrides,
  };
}

export function makePlayer(name: string, userId: string, flags?: Partial<PlayerSlot>): PlayerSlot {
  return {
    name,
    userId,
    isLaundry: false,
    isEquipment: false,
    isReserve: false,
    ...flags,
  };
}
