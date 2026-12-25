import type { WAMessage } from '@whiskeysockets/baileys';

export function getUpcomingSaturday(): string {
  const now = new Date();
  const israelNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  const day = israelNow.getDay(); // 0=Sun, 6=Sat
  const daysUntilSat = (6 - day + 7) % 7 || 7; // next Saturday (not today)
  israelNow.setDate(israelNow.getDate() + daysUntilSat);
  const y = israelNow.getFullYear();
  const m = String(israelNow.getMonth() + 1).padStart(2, '0');
  const d = String(israelNow.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatHebrewDate(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}`;
}

export function getSenderJid(msg: WAMessage): string {
  return msg.key.participant || msg.key.remoteJid || '';
}

export function normalizeJid(jid: string): string {
  // Strip :device suffix e.g. 972541234567:12@s.whatsapp.net -> 972541234567@s.whatsapp.net
  return jid.replace(/:\d+@/, '@');
}

export function isBotMentioned(msg: WAMessage, botJid: string, botLid?: string): boolean {
  const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid;
  if (!mentioned || mentioned.length === 0) return false;
  const normalizedBot = normalizeJid(botJid);
  const normalizedLid = botLid ? normalizeJid(botLid) : null;
  return mentioned.some(jid => {
    const normalized = normalizeJid(jid);
    return normalized === normalizedBot || (normalizedLid && normalized === normalizedLid);
  });
}

/** Remove invisible formatting characters (word joiner, RTL marks…) that WhatsApp adds to pasted lists. */
export function stripInvisible(text: string): string {
  return text.replace(/\p{Cf}/gu, '');
}

export function getMessageText(msg: WAMessage): string {
  return (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    ''
  );
}

export function isAdminCommandWindowOpen(): boolean {
  return true; // command-hours restriction removed at the admin's request (2026-10-09)
  const now = new Date();
  const israelTime = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  const day = israelTime.getDay(); // 0=Sun, 6=Sat
  const hours = israelTime.getHours();
  const minutes = israelTime.getMinutes();
  const timeValue = hours * 60 + minutes;

  // Window: Saturday 23:00 to Friday 11:49
  // Closed: Friday 11:50 to Saturday 22:59
  if (day === 6) {
    // Saturday: open from 23:00 onward
    return timeValue >= 23 * 60;
  }
  if (day === 5) {
    // Friday: open until 11:49
    return timeValue < 11 * 60 + 50;
  }
  // Sun-Thu: always open
  return true;
}


/** A message that is nothing but "approved" / "not approved". */
export function isApprovalMessage(text: string): boolean {
  return /^(לא\s+)?(אני\s+)?(לא\s+)?(מאשרת?|מאושר(ת)?|אישור)[!.\s]*$/.test(text.trim());
}

export function parseTimeString(text: string): string | null {
  const match = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
}
