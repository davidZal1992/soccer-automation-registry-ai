export interface PlayerSlot {
  name: string;
  userId: string;
  isLaundry: boolean;
  isEquipment: boolean;
  isReserve: boolean;
  registeredBy?: string; // WhatsApp id of the sender who registered this entry (may differ from userId)
  playerId?: number; // TeamsBuilder player id — set by attachPlayerIds, never typed by hand
}

export interface TemplateState {
  weekOf: string; // ISO date of upcoming Saturday
  warmupTime: string; // "HH:MM"
  startTime: string; // "HH:MM"
  commitmentTime: string; // "HH:MM"
  slots: (PlayerSlot | null)[]; // 24 slots (index 0-23)
  waitingList: PlayerSlot[];
  registrationOpen: boolean;
  firstApprovalDone: boolean;
}

export interface AdminEntry {
  userId: string;
  name: string;
}

export interface BotControlState {
  sleeping: boolean;
}

export interface WeeklyState {
  userIdMap: Record<string, string>; // userId -> name
  messagesCollected: CollectedMessage[];
  // userId -> ids of the messages that registered them. Editing one of these later corrects the name on the list.
  registeredMsgIds?: Record<string, string[]>;
}

export interface CollectedMessage {
  msgId: string; // WAMessage key id for matching edits/deletes
  senderJid: string;
  text: string;
  timestamp: number;
  edited?: boolean; // the newest text of a message that was already processed (or skipped) with its old text
  attempts?: number; // failed parse attempts — the message is retried until MAX_PARSE_ATTEMPTS
}

export interface ParsedAction {
  // third_party: the sender reported someone ELSE (e.g. "וקסמן ביטל") — never applied, only reported to the admins
  // unclear: maybe about the sender's own participation but not explicit (e.g. "מחקתי בטעות") — never applied, reported to the admins
  type: 'register' | 'cancel' | 'cancel_waiting' | 'third_party' | 'unclear';
  name: string;
  userId: string;
}

export type AdminCommand =
  | { type: 'register_self' }
  | { type: 'remove_self' }
  | { type: 'add_player'; name: string }
  | { type: 'set_equipment'; name: string }
  | { type: 'set_laundry'; name: string }
  | { type: 'set_reserve'; name: string }
  | { type: 'set_warmup_time'; time: string }
  | { type: 'set_start_time'; time: string }
  | { type: 'set_commitment_time'; time: string }
  | { type: 'show_template' }
  | { type: 'add_admin'; name: string; jid: string }
  | { type: 'remove_admin'; jid: string }
  | { type: 'remove_player'; name?: string; role?: 'equipment' | 'laundry' | 'reserve' }
  | { type: 'replace_player'; outName: string; inName: string }
  | { type: 'override_template'; rawText: string }
  | { type: 'approve' }
  | { type: 'reset_list' };
