import cron from 'node-cron';
import type { WASocket } from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { loadTemplate, saveTemplate, resetForNewWeek, saveBotControl, loadBotControl, loadRotation, saveRotation, loadAdmins } from './state.js';
import { renderTemplate } from './template.js';
import { processCollectedMessages, sendTemplateToGroup2 } from './registration.js';
import { logger } from '../utils/logger.js';

let schedulerInitialized = false;
const tz = 'Asia/Jerusalem';

function scheduleSaturdayTimers(getSock: () => WASocket, warmupTime: string): void {
  const [warmH, warmM] = warmupTime.split(':').map(Number);

  const now = new Date();
  const israelNow = new Date(now.toLocaleString('en-US', { timeZone: tz }));

  // 2 hours before warmup: close registration, process last messages
  const closeTime = new Date(israelNow);
  closeTime.setHours(warmH - 2, warmM, 0, 0);

  const msUntilClose = closeTime.getTime() - israelNow.getTime();

  if (msUntilClose > 0) {
    setTimeout(async () => {
      try {
        const sock = getSock();
        await processCollectedMessages(sock);
        const t = await loadTemplate();
        t.registrationOpen = false;
        await saveTemplate(t);
        logger.info('Closed registration (2h before warmup)');
      } catch (error) {
        logger.error({ error }, 'Failed to close registration');
      }
    }, msUntilClose);
    logger.info({ time: `${warmH - 2}:${String(warmM).padStart(2, '0')}` }, 'Scheduled registration close (2h before warmup)');
  }
}

export function setupScheduler(getSock: () => WASocket): void {
  if (schedulerInitialized) {
    logger.info('Scheduler already initialized, skipping duplicate setup');
    return;
  }
  schedulerInitialized = true;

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
      await sock.groupSettingUpdate(config.groupJids.players, 'not_announcement');
      const template = await loadTemplate();
      template.registrationOpen = true;
      await saveTemplate(template);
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
        await sock.sendMessage(config.groupJids.managers, {
          text: rendered,
        });
        logger.info('Sent burst template to Group 1 for approval');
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
