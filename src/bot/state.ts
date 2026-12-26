import { readFile, mkdir } from 'fs/promises';
import writeFile from 'write-file-atomic';
import { join } from 'path';
import { config } from '../config/env.js';
import { getUpcomingSaturday } from '../utils/helpers.js';
import { lookupLid } from './registry.js';
import { loadPlayerCache } from '../teams/playerCache.js';
import { annotateTemplate } from '../teams/resolve.js';
import { logger } from '../utils/logger.js';
import type { TemplateState, AdminEntry, WeeklyState, BotControlState } from '../types.js';

export interface RotationState {
  currentIndex: number;
  rotationList: string[];
  lastWeekLaundryName: string | null;
  lastWeekLaundryUserId: string | null;
}

const DATA_DIR = './data';

async function ensureDataDir(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
}

async function loadState<T>(filename: string, defaultValue: T): Promise<T> {
  await ensureDataDir();
  try {
    const data = await readFile(join(DATA_DIR, filename), 'utf-8');
    return JSON.parse(data) as T;
  } catch {
    return defaultValue;
  }
}

async function saveState<T>(filename: string, state: T): Promise<void> {
  await ensureDataDir();
  await writeFile(join(DATA_DIR, filename), JSON.stringify(state, null, 2), 'utf-8');
}

// --- Template ---

export function createDefaultTemplate(): TemplateState {
  return {
    weekOf: getUpcomingSaturday(),
    warmupTime: '20:30',
    startTime: '20:45',
    commitmentTime: '22:45',
    slots: new Array(24).fill(null),
    waitingList: [],
    registrationOpen: false,
    firstApprovalDone: false,
  };
}

export async function loadTemplate(): Promise<TemplateState> {
  return loadState<TemplateState>('template.json', createDefaultTemplate());
}

export async function saveTemplate(state: TemplateState): Promise<void> {
  await attachPlayerIds(state);
  await saveState('template.json', state);
}

/**
 * Give every slot its TeamsBuilder id from the local roster copy (no network). Covers every way a
 * player enters the list — registration, admin add/replace, pasted override. Never throws: ids are
 * an add-on and must not break saving the list.
 */
export async function attachPlayerIds(state: TemplateState): Promise<void> {
  try {
    const cache = await loadPlayerCache();
    if (cache.players.length === 0) return;
    annotateTemplate(state, cache.players);
  } catch (err) {
    logger.warn({ errMessage: (err as Error)?.message }, 'Could not attach TeamsBuilder ids');
  }
}

// --- Admins ---

export async function loadAdmins(): Promise<AdminEntry[]> {
  const admins = await loadState<AdminEntry[]>('admins.json', []);
  // Seed initial admin on first run
  if (admins.length === 0 && config.initialAdminJid) {
    const initial: AdminEntry = {
      userId: config.initialAdminJid,
      name: config.initialAdminName || 'Admin',
    };
    admins.push(initial);
    await saveAdmins(admins);
  }
  return admins;
}

export async function saveAdmins(admins: AdminEntry[]): Promise<void> {
  await saveState('admins.json', admins);
}

export async function isAdmin(userId: string): Promise<boolean> {
  const admins = await loadAdmins();
  return admins.some(a => a.userId === userId);
}

// --- Weekly ---

export async function loadWeekly(): Promise<WeeklyState> {
  return loadState<WeeklyState>('weekly.json', {
    userIdMap: {},
    messagesCollected: [],
  });
}

export async function saveWeekly(state: WeeklyState): Promise<void> {
  await saveState('weekly.json', state);
}

// --- Bot Control ---

export async function loadBotControl(): Promise<BotControlState> {
  return loadState<BotControlState>('bot-control.json', { sleeping: true });
}

export async function saveBotControl(state: BotControlState): Promise<void> {
  await saveState('bot-control.json', state);
}

// --- Rotation ---

const DEFAULT_ROTATION: RotationState = {
  currentIndex: 0,
  rotationList: [],
  lastWeekLaundryName: null,
  lastWeekLaundryUserId: null,
};

export async function loadRotation(): Promise<RotationState> {
  return loadState<RotationState>('rotation.json', DEFAULT_ROTATION);
}

export async function saveRotation(state: RotationState): Promise<void> {
  await saveState('rotation.json', state);
}

// --- Reset ---

export async function resetForNewWeek(): Promise<void> {
  // Before clearing, save the laundry person and times from current week
  const oldTemplate = await loadTemplate();
  const laundryPlayer = oldTemplate.slots.find(s => s?.isLaundry);
  const rotation = await loadRotation();
  if (laundryPlayer) {
    rotation.lastWeekLaundryName = laundryPlayer.name;
    rotation.lastWeekLaundryUserId = laundryPlayer.userId || null;
    await saveRotation(rotation);
  }

  // Create new template, preserve times from previous week
  const newTemplate = createDefaultTemplate();
  newTemplate.warmupTime = oldTemplate.warmupTime;
  newTemplate.startTime = oldTemplate.startTime;
  newTemplate.commitmentTime = oldTemplate.commitmentTime;

  if (rotation.lastWeekLaundryName) {
    const lid = rotation.lastWeekLaundryUserId || await lookupLid(rotation.lastWeekLaundryName) || '';
    newTemplate.slots[0] = {
      name: rotation.lastWeekLaundryName,
      userId: lid,
      isLaundry: false,
      isEquipment: true,
      isReserve: false,
    };
  }

  await saveTemplate(newTemplate);
  await saveWeekly({ userIdMap: {}, messagesCollected: [] });
  await saveBotControl({ sleeping: false });
  await savePendingApprovalMessageId(null); // a 👍 on last week's message must not publish the new list
}


// Id of the latest list the bot posted to the managers group for approval (Friday burst, or a corrected list).
// An admin reacting 👍 to that message approves it; null means nothing is waiting. Replaced ids are kept so a
// 👍 on an outdated list can be answered instead of silently ignored.
interface PendingApproval { id: string | null; replacedIds?: string[] }

const loadPendingApproval = () => loadState<PendingApproval>('pending-approval.json', { id: null });

export async function savePendingApprovalMessageId(id: string | null): Promise<void> {
  const old = await loadPendingApproval();
  const replacedIds = id === null ? [] : [...(old.replacedIds ?? []), ...(old.id && old.id !== id ? [old.id] : [])];
  await saveState<PendingApproval>('pending-approval.json', { id, replacedIds });
}

export async function isReplacedApprovalMessage(id: string): Promise<boolean> {
  return ((await loadPendingApproval()).replacedIds ?? []).includes(id);
}

export async function loadPendingApprovalMessageId(): Promise<string | null> {
  return (await loadPendingApproval()).id;
}
