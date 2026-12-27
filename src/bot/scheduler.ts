import cron from 'node-cron';
import type { WASocket } from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { savePendingApprovalMessageId } from './state.js';
import { loadTemplate, saveTemplate, resetForNewWeek, saveBotControl, loadBotControl, loadRotation, saveRotation, loadAdmins } from './state.js';
import { renderTemplate } from './template.js';
import { LIST_APPROVAL_PROMPT } from './listApproval.js';
import { processCollectedMessages, sendTemplateToGroup2 } from './registration.js';
import { logger } from '../utils/logger.js';
import { refreshPlayerCache, teamsBuilderClientFromEnv } from '../teams/playerCache.js';

/** Keep the local TeamsBuilder roster fresh. Never throws; registration never waits for this. */
async function refreshRosterQuietly(): Promise<void> {
  const client = teamsBuilderClientFromEnv();
  if (!client) return;
  try {
    const cache = await refreshPlayerCache(client, { attempts: 2, baseDelayMs: 30_000 });
    logger.info({ players: cache.players.length }, 'TeamsBuilder roster refreshed');
  } catch (err) {
    logger.warn({ errMessage: (err as Error)?.message }, 'TeamsBuilder roster refresh failed — using cached copy');
  }
}

let schedulerInitialized = false;
const tz = 'Asia/Jerusalem';

// Game-day timers, anchored to the template's warmup time:
//   warmup-25: process queued messages + post "ביטולים אחרונים עד <warmup-10>" to the players group
//   warmup-10: process the last messages, then close registration
const WARNING_BEFORE_WARMUP_MIN = 25;
const CLOSE_BEFORE_WARMUP_MIN = 10;
let warningTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let storedGetSock: (() => WASocket) | null = null;

function hhmm(totalMinutes: number): string {
  const m = ((totalMinutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function scheduleSaturdayTimers(getSock: () => WASocket, warmupTime: string): void {
  storedGetSock = getSock;
  if (warningTimer) clearTimeout(warningTimer);
  if (closeTimer) clearTimeout(closeTimer);
  warningTimer = null;
  closeTimer = null;

  const [warmH, warmM] = warmupTime.split(':').map(Number);
  const warmupMin = warmH * 60 + warmM;
  const warningMin = warmupMin - WARNING_BEFORE_WARMUP_MIN;
  const closeMin = warmupMin - CLOSE_BEFORE_WARMUP_MIN;

  const israelNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
  const nowMin = israelNow.getHours() * 60 + israelNow.getMinutes() + israelNow.getSeconds() / 60;
  const msUntil = (targetMin: number) => (targetMin - nowMin) * 60_000;

  if (msUntil(warningMin) > 0) {
    warningTimer = setTimeout(async () => {
      try {
        const sock = getSock();
        const t = await loadTemplate();
        if (!t.registrationOpen) return;
        await processCollectedMessages(sock);
        await sock.sendMessage(config.groupJids.players, { text: `ביטולים אחרונים עד ${hhmm(closeMin)}` });
        logger.info({ cutoff: hhmm(closeMin) }, 'Sent last-cancellations warning');
      } catch (error) {
        logger.error({ error }, 'Failed to send last-cancellations warning');
      }
    }, msUntil(warningMin));
  }

  if (msUntil(closeMin) > 0) {
    closeTimer = setTimeout(async () => {
      try {
        const sock = getSock();
        await processCollectedMessages(sock);
        const t = await loadTemplate();
        t.registrationOpen = false;
        await saveTemplate(t);
        logger.info({ time: hhmm(closeMin) }, 'Closed registration (warmup-10)');
        // Tell the admins the bot stopped — from here on, changes are manual.
        await sock.sendMessage(config.groupJids.managers, {
          text: `🛑 הבוט הפסיק לעדכן את הרשימה (${hhmm(closeMin)}). מעכשיו השינויים ידניים.\n\nהרשימה האחרונה:\n\n${renderTemplate(t)}`,
        });
      } catch (error) {
        logger.error({ error }, 'Failed to close registration');
      }
    }, msUntil(closeMin));
  }

  logger.info({ warning: hhmm(warningMin), close: hhmm(closeMin) }, 'Scheduled game-day timers');
}

/** Re-arm the game-day timers after an admin changes the times (only on Saturday while registration is open). */
export async function rescheduleGameDayTimers(): Promise<void> {
  if (!storedGetSock) return;
  const israelNow = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
  if (israelNow.getDay() !== 6) return;
  const t = await loadTemplate();
  if (!t.registrationOpen) return;
  scheduleSaturdayTimers(storedGetSock, t.warmupTime);
}

export function setupScheduler(getSock: () => WASocket): void {
  if (schedulerInitialized) {
    logger.info('Scheduler already initialized, skipping duplicate setup');
    return;
  }
  schedulerInitialized = true;

  // TeamsBuilder roster copy: at startup and hourly (fire-and-forget)
  void refreshRosterQuietly();
  cron.schedule('7 * * * *', () => void refreshRosterQuietly(), { timezone: tz });

  // On startup: if it's Saturday and registration is open, re-schedule the timers
  (async () => {
    try {
      const now = new Date();
      const israelNow = new Date(now.toLocaleString('en-US', { timeZone: tz }));
      if (israelNow.getDay() === 6) {
        const template = await loadTemplate();
        if (template.registrationOpen) {
          logger.info('Saturday restart detected — re-scheduling pre-game timers');
          scheduleSaturdayTimers(getSock, template.warmupTime);
        }
      }
    } catch (error) {
      logger.error({ error }, 'Failed to check Saturday restart');
    }
  })();

  // Friday 11:50 - Wake bot up (if awake: remind admins with template; if sleeping: warn admins)
  cron.schedule('50 11 * * 5', async () => {
    try {
      const botControl = await loadBotControl();
      const sock = getSock();

      if (botControl.sleeping) {
        await sock.sendMessage(config.groupJids.managers, {
          text: 'תזכורת, כרגע אני ישן ולכן לא אבצע פתיחה של הקבוצה',
        });
        logger.info('Sent sleep warning to Group 1');
        return;
      }

      await saveBotControl({ sleeping: false });
      logger.info('Bot woke up automatically for Friday');

      const template = await loadTemplate();
      const rendered = renderTemplate(template);
      await sock.sendMessage(config.groupJids.managers, {
        text: `10 דקות לרישום, הרשימה המעודכנת היא:\n\n${rendered}`,
      });
      logger.info('Sent 10-minute reminder with template to Group 1');
    } catch (error) {
      logger.error({ error }, 'Failed to handle Friday 11:50 job');
    }
  }, { timezone: tz });

  // Friday 11:59 - Post template to Group 2
  cron.schedule('59 11 * * 5', async () => {
    try {
      const botControl = await loadBotControl();
      if (botControl.sleeping) {
        logger.info('Skipping template post — bot is sleeping');
        return;
      }
      const sock = getSock();
      const template = await loadTemplate();
      const rendered = renderTemplate(template);
      await sendTemplateToGroup2(sock, rendered);
      logger.info('Posted template to Group 2');
    } catch (error) {
      logger.error({ error }, 'Failed to post template on Friday');
    }
  }, { timezone: tz });

  // Friday 12:00 - Open Group 2, set registrationOpen
  cron.schedule('0 12 * * 5', async () => {
    try {
      const botControl = await loadBotControl();
      if (botControl.sleeping) {
        logger.info('Skipping open registration — bot is sleeping');
        return;
      }
      const sock = getSock();
      // Start collecting before the group opens: messages scheduled for 12:00:00 arrive at that very moment.
      const template = await loadTemplate();
      template.registrationOpen = true;
      await saveTemplate(template);
      await sock.groupSettingUpdate(config.groupJids.players, 'not_announcement');
      logger.info('Opened Group 2 for registration');
    } catch (error) {
      logger.error({ error }, 'Failed to open Group 2');
    }
  }, { timezone: tz });

  // Friday 12:05 - Process burst registrations, send to Group 1 for admin review
  cron.schedule('5 12 * * 5', async () => {
    try {
      const sock = getSock();
      await processCollectedMessages(sock, { skipGroup2: true });
      const template = await loadTemplate();
      if (!template.firstApprovalDone) {
        const rendered = renderTemplate(template);
        const sent = await sock.sendMessage(config.groupJids.managers, {
          text: `${rendered}\n\n${LIST_APPROVAL_PROMPT}`,
        });
        await savePendingApprovalMessageId(sent?.key?.id ?? null);
        logger.info({ id: sent?.key?.id }, 'Sent burst template to Group 1 for approval');
      }
    } catch (error) {
      logger.error({ error }, 'Failed to process burst registrations');
    }
  }, { timezone: tz });

  // Friday 12:30 - Auto-approve if admin hasn't responded
  cron.schedule('30 12 * * 5', async () => {
    try {
      const template = await loadTemplate();
      if (!template.registrationOpen) return;
      if (template.firstApprovalDone) return;
      // Auto-approve
      const sock = getSock();
      template.firstApprovalDone = true;
      await saveTemplate(template);
      await savePendingApprovalMessageId(null);
      const rendered = renderTemplate(template);
      await sendTemplateToGroup2(sock, rendered);
      await sock.sendMessage(config.groupJids.managers, { text: 'לא התקבל אישור עד 12:30, רשימה נשלחה אוטומטית' });
      logger.info('Auto-approved template at 12:30');
    } catch (error) {
      logger.error({ error }, 'Failed to auto-approve');
    }
  }, { timezone: tz });

  // Every 30 minutes — process collected registration messages
  // Runs on :05 and :35. Skips Friday before 12:05 (burst handles that).
  cron.schedule('5,35 * * * *', async () => {
    try {
      const template = await loadTemplate();
      if (!template.registrationOpen) return;

      // Skip Friday 12:05 — handled by burst cron above
      const now = new Date();
      const israelNow = new Date(now.toLocaleString('en-US', { timeZone: tz }));
      if (israelNow.getDay() === 5 && israelNow.getHours() === 12 && israelNow.getMinutes() < 10) return;

      const sock = getSock();
      await processCollectedMessages(sock);
      logger.info('Processed collected messages (30-min cycle)');
    } catch (error) {
      logger.error({ error }, 'Failed to process collected messages');
    }
  }, { timezone: tz });

  // Saturday 00:00 - Schedule pre-game timers
  cron.schedule('0 0 * * 6', async () => {
    try {
      const template = await loadTemplate();
      if (!template.registrationOpen) return;
      scheduleSaturdayTimers(getSock, template.warmupTime);
    } catch (error) {
      logger.error({ error }, 'Failed to schedule Saturday events');
    }
  }, { timezone: tz });

  // Saturday 23:00 - Reset for new week
  cron.schedule('0 23 * * 6', async () => {
    try {
      await resetForNewWeek();
      logger.info('Reset for new week');
    } catch (error) {
      logger.error({ error }, 'Failed to reset for new week');
    }
  }, { timezone: tz });

  // Sunday 11:00 - Post rotation admin + clean template to Group 1
  cron.schedule('0 11 * * 0', async () => {
    try {
      const sock = getSock();
      const rotation = await loadRotation();
      if (rotation.rotationList.length > 0) {
        const adminName = rotation.rotationList[rotation.currentIndex % rotation.rotationList.length];
        // Look up JID from admins.json to @mention
        const admins = await loadAdmins();
        const admin = admins.find(a => a.name === adminName);
        if (admin) {
          await sock.sendMessage(config.groupJids.managers, {
            text: `מנהל פותח לסבב הקרוב: @${admin.userId.replace(/@.*/, '')}`,
            mentions: [admin.userId],
          });
        } else {
          await sock.sendMessage(config.groupJids.managers, {
            text: `מנהל פותח לסבב הקרוב: ${adminName}`,
          });
        }
        // Advance rotation
        rotation.currentIndex = (rotation.currentIndex + 1) % rotation.rotationList.length;
        await saveRotation(rotation);
      }
      const template = await loadTemplate();
      const rendered = renderTemplate(template);
      await sock.sendMessage(config.groupJids.managers, { text: rendered });
      logger.info('Posted rotation admin + clean template to Group 1');
    } catch (error) {
      logger.error({ error }, 'Failed to post Sunday template');
    }
  }, { timezone: tz });

  logger.info('Scheduler initialized with all cron jobs');
}
