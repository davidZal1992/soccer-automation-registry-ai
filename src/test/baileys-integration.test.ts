/**
 * Runs the real Baileys receive path (group decryption, scheduled reveal, edit decryption) against a silent local
 * server and checks what the bot collects. Nothing is sent to WhatsApp.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtemp } from 'fs/promises';
import { createCipheriv, hkdfSync, randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
// @ts-expect-error ws comes with Baileys, without type declarations
import { WebSocketServer } from 'ws';
import type { TemplateState, WeeklyState } from '../types.js';

const h = vi.hoisted(() => ({ weekly: null as unknown as WeeklyState, template: null as unknown as TemplateState }));
vi.mock('../bot/state.js', () => ({
  loadWeekly: async () => structuredClone(h.weekly), saveWeekly: async (w: WeeklyState) => { h.weekly = structuredClone(w); },
  loadTemplate: async () => structuredClone(h.template), saveTemplate: async () => {},
  loadBotControl: async () => ({ sleeping: false }), saveBotControl: async () => {}, loadAdmins: async () => [],
  isAdmin: async () => false, loadPendingApprovalMessageId: async () => null, savePendingApprovalMessageId: async () => {},
}));
vi.mock('../bot/registry.js', () => ({ learnName: async () => {}, updateRegistry: async () => {}, loadRegistry: async () => ({}), lookupLid: async () => null }));
vi.mock('../bot/claude.js', () => ({ parseRegistrationMessages: vi.fn(), parseAdminCommandWithLLM: vi.fn(), looksLikePastedTemplate: () => false }));
vi.mock('../bot/adminAgent.js', () => ({ runAdminAgent: vi.fn(), handlePendingConfirmation: async () => false }));
const GROUP = '120363000000000000@g.us';
vi.mock('../config/env.js', () => ({ config: { logLevel: 'silent', groupJids: { managers: '1203@g.us', players: '120363000000000000@g.us' } } }));

import makeWASocket, { initAuthCreds, makeCacheableSignalKeyStore, proto } from '@whiskeysockets/baileys';
import { encryptScheduledMessage } from '../../node_modules/@whiskeysockets/baileys/lib/Utils/scheduled-messages.js';
import pino from 'pino';
import { useJsonAuthState } from '../auth/authState.js';
import { FileCacheStore } from '../auth/fileCacheStore.js';
import { handleMessagesUpsert, handleMessagesUpdate } from '../handlers/message.js';

const SENDER = '111111111@lid';
const logger = pino({ level: process.env.WA_LOG ?? 'silent' });
let server: any, url: string, dir: string, socks: any[] = [];

async function connect(me: string, authDir: string) {
  const { state } = await useJsonAuthState(authDir);
  state.creds.me = { id: `${me}@s.whatsapp.net`, lid: `${me}@lid` } as any;
  const sock = makeWASocket({
    version: [2, 3000, 1], logger, waWebSocketUrl: url, connectTimeoutMs: 60_000,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    scheduledMessageCache: new FileCacheStore(join(authDir, 'scheduled.json'), 30 * 86400_000),
  });
  sock.ev.on('messages.upsert', handleMessagesUpsert(sock));
  sock.ev.on('messages.update', handleMessagesUpdate(sock));
  socks.push(sock);
  return sock as any;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const collected = () => h.weekly.messagesCollected.map(m => m.text);

let player: any, bot: any;
async function deliver(id: string, message: any, meta: any[] = []) {
  const data = proto.Message.encode(message).finish();
  const padded = Buffer.concat([data, Buffer.from([1])]);
  const { ciphertext, senderKeyDistributionMessage } =
    await player.signalRepository.encryptGroupMessage({ group: GROUP, data: padded, meId: SENDER });
  await bot.signalRepository.processSenderKeyDistributionMessage({
    item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }, authorJid: SENDER });
  bot.ws.emit('CB:message', {
    tag: 'message',
    attrs: { id, from: GROUP, participant: SENDER, type: 'text', t: String(Math.floor(Date.now() / 1000)), notify: 'P', addressing_mode: 'lid' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }, ...meta],
  });
  await sleep(150);
}
async function reveal(rkid: string, key: Uint8Array) {
  const rk = Buffer.from(key).toString('base64url');
  bot.ws.emit('CB:notification', {
    tag: 'notification', attrs: { from: GROUP, type: 'mex', id: 'n1', t: '1' },
    content: [{ tag: 'update', attrs: { op_name: 'NotificationScheduledMessageReveal' }, content: Buffer.from(JSON.stringify({
      data: { xwa2_notify_scheduled_message_reveal: { rkid, rk, chat_jid: GROUP, st: String(Math.floor(Date.now() / 1000)) } } })) }],
  });
  await sleep(150);
}

/** Encrypts an edit the way WhatsApp phones do now: with a key derived from the original message's secret. */
function encryptedEdit(originalId: string, secret: Buffer, newText: string) {
  const info = Buffer.from(originalId + SENDER + SENDER + 'Message Edit');
  const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, 32));
  const targetKey = { id: originalId, remoteJid: GROUP, fromMe: false, participant: SENDER };
  const plain = proto.Message.encode({ protocolMessage: { type: 14, key: targetKey, editedMessage: { conversation: newText }, timestampMs: Date.now() } } as any).finish();
  const encIv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, encIv);
  const encPayload = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { secretEncryptedMessage: { targetMessageKey: targetKey, encPayload, encIv, secretEncType: 2 } };
}

beforeAll(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => server.once('listening', r));
  url = `ws://127.0.0.1:${(server.address() as any).port}`;
  player = await connect('222222222', await mkdtemp(join(tmpdir(), 'player-')));
});
afterAll(async () => { for (const s of socks) s.end(undefined); server.close(); });
beforeEach(async () => {
  h.weekly = { userIdMap: {}, messagesCollected: [] };
  h.template = { weekOf: '', warmupTime: '18:45', startTime: '19:00', commitmentTime: '21:00', slots: [], waitingList: [], registrationOpen: true, firstApprovalDone: true };
  dir = await mkdtemp(join(tmpdir(), 'bot-'));
  bot = await connect('333333333', dir);
});

describe('real Baileys receive path', () => {
  it('registers a scheduled message when it is revealed', async () => {
    const { wrapped, revealKey, revealKeyId } = encryptScheduledMessage({ conversation: 'גיל אברהם' });
    await deliver('S1', wrapped);
    expect(collected()).toEqual([]);
    await reveal(revealKeyId, revealKey);
    expect(collected()).toEqual(['גיל אברהם']);
    expect(h.weekly.messagesCollected[0]).toMatchObject({ msgId: 'S1', senderJid: SENDER });
  });

  it('still registers it when the bot restarted in between', async () => {
    const { wrapped, revealKey, revealKeyId } = encryptScheduledMessage({ conversation: 'גיל אברהם' });
    await deliver('S2', wrapped);
    bot.end(undefined);
    bot = await connect('333333333', dir);
    await reveal(revealKeyId, revealKey);
    expect(collected()).toEqual(['גיל אברהם']);
  });

  it('uses the new text after a plain edit', async () => {
    await deliver('E1', { conversation: 'רון' });
    expect(collected()).toEqual(['רון']);
    await deliver('E1b', { protocolMessage: { type: 14, key: { id: 'E1', remoteJid: GROUP, fromMe: true }, editedMessage: { conversation: 'רון בן דוד' }, timestampMs: Date.now() } });
    expect(collected()).toEqual(['רון בן דוד']);
  });

  it('uses the new text after an encrypted edit', async () => {
    const secret = randomBytes(32);
    await deliver('X1', { conversation: 'רון', messageContextInfo: { messageSecret: secret } });
    expect(collected()).toEqual(['רון']);
    await deliver('X1b', encryptedEdit('X1', secret, 'רון בן דוד'));
    expect(collected()).toEqual(['רון בן דוד']);
  });

  it('registers from an encrypted edit that arrives after the message was processed and the bot restarted', async () => {
    const secret = randomBytes(32);
    await deliver('X2', { conversation: 'רון', messageContextInfo: { messageSecret: secret } });
    h.weekly.messagesCollected = [];
    bot.end(undefined);
    bot = await connect('333333333', dir);
    await deliver('X2b', encryptedEdit('X2', secret, 'רון בן דוד'));
    expect(h.weekly.messagesCollected).toMatchObject([{ msgId: 'X2', senderJid: SENDER, text: 'רון בן דוד', edited: true }]);
  });
});
