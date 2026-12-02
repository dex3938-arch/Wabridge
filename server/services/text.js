import net from 'node:net';
import { getSettings } from '../db.js';

// ---------- phone numbers & chat ids ----------
export function normalizePhone(input, countryCode) {
  let digits = String(input ?? '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits.slice(1).replace(/\D/g, '');
  digits = digits.replace(/\D/g, '');
  if (digits.startsWith('00')) return digits.slice(2);
  const cc = countryCode ?? getSettings('general').defaultCountryCode ?? '';
  // A bare 10-digit local number (e.g. Indian mobile) gets the default country code.
  if (cc && digits.length === 10) return cc + digits;
  if (cc && digits.length === 11 && digits.startsWith('0')) return cc + digits.slice(1);
  return digits;
}

export const cleanChatId = (chatId) => {
  const s = String(chatId || '').trim();
  if (!s) return '';
  if (s.endsWith('@g.us')) return s;
  if (s.endsWith('@c.us')) return s.replace('@c.us', '@s.whatsapp.net');
  if (!s.includes('@')) return `${s}@s.whatsapp.net`;
  return s;
};

export const toChatId = (phone) => (String(phone).includes('@') ? String(phone) : `${phone}@c.us`);

export function phoneFromChatId(chatId) {
  const s = String(chatId || '');
  if (s.endsWith('@c.us') || s.endsWith('@s.whatsapp.net')) return s.split('@')[0].split(':')[0];
  return null;
}

export const isGroupChat = (chatId) => String(chatId || '').endsWith('@g.us');

// ---------- message personalisation ----------
// {Hi|Hello|Hey} picks one option at random — small variations make bulk sends look less robotic.
export function spin(text) {
  let out = String(text ?? '');
  for (let i = 0; i < 20 && /\{[^{}]*\|[^{}]*\}/.test(out); i++) {
    out = out.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, group) => {
      const opts = group.split('|');
      return opts[Math.floor(Math.random() * opts.length)];
    });
  }
  return out;
}

// {{name}}, {{first_name}}, {{phone}}, {{business}} and any custom field ({{city}}, …).
export function renderTemplate(text, contact = {}, extra = {}) {
  const general = getSettings('general');
  const name = (contact.name || '').trim();
  const vars = {
    name: name || 'there',
    first_name: name ? name.split(/\s+/)[0] : 'there',
    phone: contact.phone || '',
    business: general.businessName || '',
    ...(contact.fields || {}),
    ...extra,
  };
  return String(text ?? '').replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : '',
  );
}

export const personalise = (text, contact, extra) => spin(renderTemplate(text, contact, extra));

export function splitList(s) {
  return String(s || '')
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

// ---------- keyword matching (consent words, hand-off words) ----------
// Case-, width- and punctuation-insensitive: "STOP!", " stop. " and full-width "ＳＴＯＰ" are all "stop".
// Combining marks are kept because Hindi vowel signs are marks: dropping them turns "रुकें" into "र क".
export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

const keywordsOf = (list) => [...new Set(splitList(list).map(normalizeText).filter(Boolean))];

/** The keyword the WHOLE message is, or null. "Can I stop by?" is not an opt-out. */
export function exactKeyword(text, list) {
  const body = normalizeText(text);
  if (!body) return null;
  return keywordsOf(list).find((k) => k === body) || null;
}

/** The keyword or phrase found as whole words anywhere in the message, or null ("agents" ≠ "agent"). */
export function containsKeyword(text, list) {
  const body = ` ${normalizeText(text)} `;
  if (!body.trim()) return null;
  return keywordsOf(list).find((k) => body.includes(` ${k} `)) || null;
}

export const randomBetween = (min, max) => {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || lo);
  return lo + Math.random() * (hi - lo);
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- time helpers (business hours, quiet hours) ----------
export function localParts(timezone, date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone || 'UTC',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const dayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.weekday];
  const hour = Number(parts.hour) % 24;
  return { day: dayIndex, minutes: hour * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

export function withinWindow(start, end, minutes) {
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (s === e) return true;
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

export function isBusinessOpen() {
  const bh = getSettings('businessHours');
  if (!bh.enabled) return true;
  const { day, minutes } = localParts(getSettings('general').timezone);
  if (!bh.days.includes(day)) return false;
  return withinWindow(bh.start, bh.end, minutes);
}

export function preview(text, n = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPrivateIpAddress(rawIp) {
  const ip = String(rawIp || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!ip) return true;
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(ip)) return true;
    const mapped = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return isPrivateIpv4(mapped[1]);
    // Hex-encoded mapped IPv4 (e.g. ::ffff:7f00:1)
    const hexMapped = ip.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return false;
  }
  return true;
}

export function assertSafeHttpUrl(rawUrl, { label = 'URL' } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw Object.assign(new Error(`Enter a valid ${label} starting with http:// or https://.`), { status: 400 });
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw Object.assign(new Error(`${label} must start with http:// or https://.`), { status: 400 });
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|localdomain)$/i.test(host)) {
    throw Object.assign(new Error(`${label} cannot target localhost or internal addresses.`), { status: 400 });
  }
  // Block single-integer / hex / octal IPv4 obfuscations and raw private IPs.
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^0[0-7]+(\.|$)/.test(host)) {
    throw Object.assign(new Error(`${label} cannot use non-standard IP notation.`), { status: 400 });
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) {
    throw Object.assign(new Error(`${label} cannot target private or internal IP addresses.`), { status: 400 });
  }
  return u.toString();
}
