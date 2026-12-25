import { setupErrorHandlers } from './utils/errors.js';

// Setup error handlers FIRST before any other code
setupErrorHandlers();

import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { logger } from './utils/logger.js';
import { config } from './config/env.js';
import { useJsonAuthState } from './auth/authState.js';
import { handleCredsUpdate } from './handlers/credentials.js';
import { handleMessagesUpsert, handleMessagesDelete, handleMessagesUpdate } from './handlers/message.js';
import { FileCacheStore } from './auth/fileCacheStore.js';
import { setupScheduler } from './bot/scheduler.js';
import { bulkUpdateFromParticipants } from './bot/registry.js';

let currentSock: WASocket | null = null;
let schedulerSetup = false;

// Players schedule their registration days ahead. Kept on disk so a reconnect or restart doesn't lose them.
const scheduledMessageCache = new FileCacheStore('./data/scheduled-messages.json', 30 * 24 * 60 * 60 * 1000);

async function startSocket(): Promise<void> {
  // Close previous socket if it exists to prevent conflict errors
  if (currentSock) {
    currentSock.end(new Error('Reconnecting'));
    currentSock = null;
  }

  const { state, saveCreds } = await useJsonAuthState('./data/auth');
  const { version } = await fetchLatestBaileysVersion();
  logger.info({ version }, 'Using WhatsApp web version');

  const sock = makeWASocket({
    version,
    browser: Browsers.macOS('Chrome'),
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    generateHighQualityLinkPreview: true,
    scheduledMessageCache,
  });

  currentSock = sock;
  logOutgoingMessages(sock);

  sock.ev.on('creds.update', handleCredsUpdate(saveCreds));

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const pairingPhone = process.env.PAIRING_PHONE_NUMBER;
      if (pairingPhone) {
        // Use pairing code instead of QR (works from datacenter IPs)
        try {
          const code = await sock.requestPairingCode(pairingPhone);
          logger.info(`\n\n  *** PAIRING CODE: ${code} ***\n  Enter this in WhatsApp → Linked Devices → Link with phone number\n`);
        } catch (err) {
          logger.error({ err }, 'Failed to get pairing code, falling back to QR');
          import('qrcode-terminal').then(mod => mod.default.generate(qr, { small: true }));
        }
      } else {
        logger.info('Scan QR code with WhatsApp');
        import('qrcode-terminal').then(mod => mod.default.generate(qr, { small: true }));
      }
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (shouldReconnect) {
        logger.info({ statusCode }, 'Connection closed, reconnecting in 3s...');
        setTimeout(startSocket, 3000);
      } else {
        logger.info('Logged out, not reconnecting');
      }
    }

    if (connection === 'open') {
      logger.info('Connected to WhatsApp');

      logger.info({ botJid: sock.user?.id, botLid: (sock.user as any)?.lid }, 'Bot identity');

      // Populate player registry from group participants
      try {
        const [g1Meta, g2Meta] = await Promise.all([
          sock.groupMetadata(config.groupJids.managers),
          sock.groupMetadata(config.groupJids.players),
        ]);
        const allParticipants = [...g1Meta.participants, ...g2Meta.participants];
        await bulkUpdateFromParticipants(allParticipants);
        logger.info({ count: allParticipants.length }, 'Populated player registry from group participants');
      } catch (err) {
        logger.error({ err }, 'Failed to fetch group participants for registry (non-fatal)');
      }

      if (!schedulerSetup) {
        schedulerSetup = true;
        setupScheduler(() => currentSock!);
        logger.info('Bot fully connected and scheduler initialized');
      }
    }
  });

  sock.ev.on('messages.upsert', handleMessagesUpsert(sock));
  sock.ev.on('messages.delete', handleMessagesDelete());
  sock.ev.on('messages.update', handleMessagesUpdate(sock));

  logger.info('Starting WhatsApp bot...');
}

startSocket();

// Log every message the bot sends (target chat, text, tags), so incidents can be reconstructed.
function logOutgoingMessages(sock: WASocket): void {
  const send = sock.sendMessage.bind(sock);
  sock.sendMessage = (async (jid: string, content: any, options?: any) => {
    const result = await send(jid, content, options);
    const group = jid === config.groupJids.players ? 'players' : jid === config.groupJids.managers ? 'managers'
      : jid === config.groupJids.test ? 'test' : jid;
    if (content?.delete) {
      logger.info({ group, deleted: content.delete.id }, 'Bot deleted message');
    } else {
      logger.info({ group, text: typeof content?.text === 'string' ? content.text.slice(0, 1500) : undefined,
        mentions: content?.mentions, id: result?.key?.id }, 'Bot sent message');
    }
    return result;
  }) as typeof sock.sendMessage;
}
