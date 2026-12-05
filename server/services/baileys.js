import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { DATA_DIR } from '../config.js';
import { all, get, run, nowIso } from '../db.js';
import { withWorkspace } from '../context.js';
import { sessionWorkspace, getWorkspace, forEachWorkspace } from '../platform.js';
import { broadcast } from './events.js';
import { emitOutbound } from './outbound.js';
import { upsertConversation, upsertContact, recordMessage, setMessageStatusByWaId } from './messaging.js';
import { handleInbound } from './automation.js';
import { saveBase64 } from './media.js';
import { phoneFromChatId, isGroupChat, cleanChatId, assertSafeHttpUrl } from './text.js';
import {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';

// Silent logger for Baileys to avoid terminal clutter
const logger = pino({ level: 'silent' });

let cachedVersion = { at: 0, version: null };
async function getWaVersion() {
  if (cachedVersion.version && Date.now() - cachedVersion.at < 6 * 3600 * 1000) return cachedVersion.version;
  try {
    const res = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('WA version lookup timed out')), 8000)),
    ]);
    cachedVersion = { at: Date.now(), version: res.version };
    return res.version;
  } catch {
    return cachedVersion.version;
  }
}

// Active in-memory session instances: Map<sessionId, SessionObject>
export const activeSessions = new Map();
const startingLocks = new Map();
const stoppedSessions = new Set();
let watchdogTimer = null;

function ensureWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    for (const [id, session] of activeSessions.entries()) {
      if (stoppedSessions.has(id) || startingLocks.has(id)) continue;
      const ws = session.sock?.ws;
      const socketDead = Boolean(ws && (ws.isClosed || ws.isClosing));
      if (session.status === 'ready' && (!session.sock || socketDead)) {
        console.warn(`[Baileys:${id}] Detected closed WebSocket while ready — auto-reconnecting`);
        startSession(id, { force: true }).catch(() => {});
      } else if (session.status === 'disconnected' && session.hasCreds && !session.reconnectTimer) {
        startSession(id, { force: true }).catch(() => {});
      }
    }
  }, 45000);
  watchdogTimer.unref?.();
}

function inSessionWs(sessionId, fn) {
  const wsId = sessionWorkspace(sessionId);
  if (!wsId) return undefined;
  if (getWorkspace(wsId)?.status === 'suspended') return undefined;
  return withWorkspace(wsId, fn);
}

// Helper to get data directory for sessions
export function getSessionDir(sessionId) {
  const sessionsDir = path.join(DATA_DIR, 'sessions');
  if (!fs.existsSync(sessionsDir)) {
    fs.mkdirSync(sessionsDir, { recursive: true });
  }
  return path.join(sessionsDir, sessionId);
}

// Session lifecycle: serialized per sessionId so overlapping Start/QR/Restart calls never open duplicate sockets.
export async function startSession(sessionId, { force = false } = {}) {
  if (!sessionId) throw new Error('sessionId is required');

  while (startingLocks.has(sessionId)) {
    const inFlight = startingLocks.get(sessionId);
    if (!force) return inFlight;
    try {
      await inFlight;
    } catch {
      /* proceed after previous attempt finishes */
    }
  }

  const runStart = _startSessionInner(sessionId, { force });
  startingLocks.set(sessionId, runStart);
  try {
    return await runStart;
  } finally {
    if (startingLocks.get(sessionId) === runStart) startingLocks.delete(sessionId);
  }
}

async function _startSessionInner(sessionId, { force = false } = {}) {
  ensureWatchdog();
  stoppedSessions.delete(sessionId);

  // If already running or connecting (and not an explicit restart), reuse it
  const existing = activeSessions.get(sessionId);
  if (!force && existing && ['ready', 'connecting', 'qr_pending'].includes(existing.status)) {
    return { id: sessionId, sessionId, status: existing.status, qrCode: existing.qrCode };
  }
  if (existing?.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    existing.reconnectTimer = null;
  }
  if (existing?.sock) {
    try {
      existing.sock.ev.removeAllListeners();
      existing.sock.end(undefined);
    } catch {}
  }

  const sessionDir = getSessionDir(sessionId);
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const version = await getWaVersion();

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 45000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 2000,
    keepAliveIntervalMs: 15000,
  });

  const savedPhone = state.creds?.me?.id ? state.creds.me.id.split(':')[0].split('@')[0] : null;
  const sessionObj = {
    id: sessionId,
    sessionId,
    sock,
    saveCreds,
    sessionDir,
    status: 'connecting',
    qrCode: null,
    phone: savedPhone || existing?.phone || null,
    pushName: state.creds?.me?.name || existing?.pushName || null,
    connectedAt: existing?.connectedAt || null,
    lastError: null,
    reconnectAttempts: existing?.reconnectAttempts || 0,
    reconnectTimer: null,
    // QR-paired sessions populate creds.me before/without creds.registered on some Baileys builds.
    hasCreds: Boolean(state.creds?.registered || state.creds?.me),
  };
  activeSessions.set(sessionId, sessionObj);

  // Credential updates
  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
    } catch (e) {
      console.warn(`[Baileys:${sessionId}] Failed to save credentials:`, e.message);
    }
  });

  // Connection state updates
  sock.ev.on('connection.update', async (update) => {
    try {
      const { connection, lastDisconnect, qr } = update;
      const session = activeSessions.get(sessionId);
      if (!session || session.sock !== sock || stoppedSessions.has(sessionId)) return;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, {
            width: 320,
            margin: 2,
            color: { dark: '#000000', light: '#FFFFFF' },
          });
          session.qrCode = qrDataUrl;
          session.status = 'qr_pending';
          session.hasCreds = false;
          session.phone = null;
          session.pushName = null;
          session.lastError = null;
          inSessionWs(sessionId, () => {
            broadcast('session', {
              sessionId,
              event: 'connection.update',
              status: 'qr_pending',
              qrCode: qrDataUrl,
            });
          });
        } catch (e) {
          console.warn(`[Baileys:${sessionId}] QR generation failed:`, e.message);
        }
      }

      if (connection === 'open') {
        if (session.reconnectTimer) {
          clearTimeout(session.reconnectTimer);
          session.reconnectTimer = null;
        }
        session.status = 'ready';
        session.qrCode = null;
        session.lastError = null;
        session.reconnectAttempts = 0;
        session.hasCreds = true;
        session.connectedAt = nowIso();

        if (sock.user) {
          const rawId = sock.user.id || '';
          session.phone = rawId.split(':')[0].split('@')[0] || null;
          session.pushName = sock.user.name || null;
        }

        inSessionWs(sessionId, () => {
          run(
            'UPDATE numbers SET warmup_started_at = COALESCE(warmup_started_at, ?) WHERE session_id = ?',
            session.connectedAt,
            sessionId,
          );
          broadcast('session', {
            sessionId,
            event: 'connection.update',
            status: 'ready',
            phone: session.phone,
            pushName: session.pushName,
          });
          emitOutbound('session.status', { sessionId, status: 'ready', phone: session.phone });
        });
      }

      if (connection === 'close') {
        if (session.reconnectTimer) {
          clearTimeout(session.reconnectTimer);
          session.reconnectTimer = null;
        }
        const err = lastDisconnect?.error;
        const statusCode = err?.output?.statusCode ?? err?.code;
        const reason = err?.output?.payload?.message || err?.message || '';
        if (statusCode === 405 || statusCode === 401) cachedVersion.at = 0;

        if (statusCode === DisconnectReason.loggedOut) {
          session.status = 'logged_out';
          session.sock = null;
          session.qrCode = null;
          session.hasCreds = false;
          session.lastError = 'Device logged out from WhatsApp';
          inSessionWs(sessionId, () => {
            broadcast('session', { sessionId, event: 'connection.update', status: 'logged_out' });
            emitOutbound('session.status', { sessionId, status: 'logged_out' });
          });
          const dir = getSessionDir(sessionId);
          if (fs.existsSync(dir)) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          }
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          session.status = 'disconnected';
          session.sock = null;
          session.qrCode = null;
          session.lastError = 'Session replaced by another login — click Start to reconnect';
          inSessionWs(sessionId, () => {
            broadcast('session', { sessionId, event: 'connection.update', status: 'disconnected' });
          });
          return;
        }

        if (statusCode === DisconnectReason.forbidden || statusCode === DisconnectReason.badSession) {
          session.status = 'failed';
          session.sock = null;
          session.qrCode = null;
          session.lastError = reason || `WhatsApp rejected session (${statusCode})`;
          if (statusCode === DisconnectReason.badSession) {
            session.hasCreds = false;
            const dir = getSessionDir(sessionId);
            if (fs.existsSync(dir)) {
              try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
            }
          }
          inSessionWs(sessionId, () => {
            broadcast('session', { sessionId, event: 'connection.update', status: 'failed' });
          });
          return;
        }

        // 515 restartRequired happens right after scanning a QR code — reconnect smoothly without flipping to disconnected.
        if (statusCode === DisconnectReason.restartRequired) {
          session.status = 'connecting';
          session.qrCode = null;
          session.lastError = null;
          session.reconnectAttempts = 0;
          session.hasCreds = true;
          session.reconnectTimer = setTimeout(() => {
            session.reconnectTimer = null;
            if (activeSessions.get(sessionId) === session && !stoppedSessions.has(sessionId)) {
              startSession(sessionId, { force: true }).catch((e) => {
                console.warn(`[Baileys:${sessionId}] Restart failed:`, e.message);
              });
            }
          }, 400);
          return;
        }

        session.reconnectAttempts += 1;
        if (!session.hasCreds && session.reconnectAttempts > 8) {
          session.status = 'stopped';
          session.sock = null;
          session.qrCode = null;
          session.lastError = 'QR linking timed out — click Start to generate a new QR code';
          inSessionWs(sessionId, () => {
            broadcast('session', { sessionId, event: 'connection.update', status: 'stopped' });
          });
          return;
        }

        session.status = 'disconnected';
        session.lastError = reason || (statusCode ? `Connection closed (${statusCode})` : 'Connection interrupted');
        inSessionWs(sessionId, () => {
          broadcast('session', { sessionId, event: 'connection.update', status: 'disconnected' });
        });
        const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(session.reconnectAttempts - 1, 4)));
        session.reconnectTimer = setTimeout(() => {
          session.reconnectTimer = null;
          if (activeSessions.get(sessionId) === session && !stoppedSessions.has(sessionId)) {
            startSession(sessionId, { force: true }).catch((e) => {
              console.warn(`[Baileys:${sessionId}] Reconnect failed:`, e.message);
            });
          }
        }, delay);
      }
    } catch (err) {
      console.warn(`[Baileys:${sessionId}] connection.update handler error:`, err?.message || err);
    }
  });

  // Incoming messages (notify = real-time, append = offline backlog / synced sends)
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if ((type !== 'notify' && type !== 'append') || !Array.isArray(messages)) return;
      const session = activeSessions.get(sessionId);
      if (!session || session.sock !== sock || stoppedSessions.has(sessionId)) return;
      for (const msg of messages) {
        try {
          const tsMs = msg?.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
          const historical = type === 'append' && Date.now() - tsMs > 2 * 60 * 1000;
          await inSessionWs(sessionId, () => processInboundMessage(sock, sessionId, msg, { historical }));
        } catch (err) {
          console.warn(`[Baileys:${sessionId}] Error processing message:`, err);
        }
      }
    } catch (err) {
      console.warn(`[Baileys:${sessionId}] messages.upsert error:`, err?.message || err);
    }
  });

  // Message delivery/read status updates
  sock.ev.on('messages.update', async (updates) => {
    try {
      if (!Array.isArray(updates)) return;
      const session = activeSessions.get(sessionId);
      if (!session || session.sock !== sock || stoppedSessions.has(sessionId)) return;
      inSessionWs(sessionId, () => {
        for (const { key, update } of updates) {
          if (key?.id && update?.status !== undefined && update?.status !== null) {
            try {
              setMessageStatusByWaId(key.id, mapBaileysStatus(update.status));
            } catch {}
          }
        }
      });
    } catch (err) {
      console.warn(`[Baileys:${sessionId}] messages.update error:`, err?.message || err);
    }
  });

  return { id: sessionId, sessionId, status: sessionObj.status, qrCode: sessionObj.qrCode };
}

function mapBaileysStatus(status) {
  if (typeof status === 'string') return status.toLowerCase();
  switch (status) {
    case 0:
      return 'failed';
    case 1:
      return 'pending';
    case 2:
      return 'sent';
    case 3:
      return 'delivered';
    case 4:
    case 5:
      return 'read';
    default:
      return 'sent';
  }
}

// Process inbound messages from WhatsApp Multi-Device
async function processInboundMessage(sock, sessionId, msg, { historical = false } = {}) {
  if (!msg?.key) return;
  const rawRemote = msg.key.remoteJid || '';
  if (!rawRemote || rawRemote.endsWith('@broadcast') || rawRemote.endsWith('@newsletter')) return;

  const content = normalizeMessageContent(msg.message);
  if (!content) return;
  // Skip non-message protocol / reaction / key-distribution frames so blank bubbles are never saved.
  const hasVisibleContent = Boolean(
    content.conversation ||
      content.extendedTextMessage ||
      content.imageMessage ||
      content.videoMessage ||
      content.audioMessage ||
      content.documentMessage ||
      content.locationMessage ||
      content.contactMessage ||
      content.pollCreationMessage ||
      content.pollCreationMessageV3,
  );
  if (!hasVisibleContent) return;

  let resolvedJid = rawRemote;
  if (rawRemote.endsWith('@lid')) {
    const pnHint = msg.key.senderPn || msg.key.participantPn;
    if (pnHint) {
      resolvedJid = pnHint;
    } else if (sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(rawRemote);
        if (pn) resolvedJid = pn;
      } catch {}
    }
  }

  const sessionObj = activeSessions.get(sessionId);
  const myPhone = sessionObj?.phone || (sock?.user?.id ? sock.user.id.split(':')[0].split('@')[0] : null);
  const chatId = cleanChatId(resolvedJid);
  const isGroup = isGroupChat(chatId) || chatId.endsWith('@g.us');
  const peerPhone = isGroup ? null : phoneFromChatId(chatId);
  const isSelfChat = Boolean(myPhone && !isGroup && (chatId === `${myPhone}@s.whatsapp.net` || peerPhone === myPhone));
  const fromMe = Boolean(msg.key.fromMe) || isSelfChat;
  const senderJid = msg.key.participant || (fromMe ? sock?.user?.id : resolvedJid) || resolvedJid;
  const senderPhone = phoneFromChatId(cleanChatId(senderJid));

  let pushName = msg.pushName || null;
  if (!pushName && isGroup) {
    pushName = await getGroupName(sock, chatId);
  }

  const { type, body, media } = await extractMessageContent(content, msg);

  const conv = upsertConversation({
    channel: 'whatsapp',
    sessionId,
    chatId,
    name: !fromMe ? pushName || (isGroup ? 'WhatsApp Group' : peerPhone) : peerPhone || (isGroup ? 'WhatsApp Group' : undefined),
    phone: peerPhone,
  });

  if (!conv) return;

  if (peerPhone && !isGroup && !fromMe) {
    upsertContact(peerPhone, pushName);
  }

  const timestamp = msg.messageTimestamp
    ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
    : nowIso();

  const message = recordMessage(conv, {
    waId: msg.key.id,
    direction: fromMe ? 'out' : 'in',
    type,
    body,
    mediaName: media?.filename || null,
    mediaPath: media?.path || null,
    mediaMime: media?.mimetype || null,
    author: fromMe ? 'me' : (pushName || senderPhone || null),
    historical,
    createdAt: timestamp,
  });

  if (!message || historical) return;

  if (!fromMe) {
    emitOutbound('message.received', {
      sessionId,
      chatId,
      phone: peerPhone,
      name: pushName,
      waId: msg.key.id,
      type,
      body,
      isGroup,
    });
    await handleInbound(conv, message);
  } else {
    emitOutbound('message.sent', {
      sessionId,
      chatId,
      phone: peerPhone,
      name: pushName,
      waId: msg.key.id,
      type,
      body,
    });
  }
}

// Extract message text, caption, or media from normalized Baileys message content
async function extractMessageContent(m, rawMsg) {
  let type = 'text';
  let body = '';
  let media = null;

  if (m.conversation) {
    type = 'text';
    body = m.conversation;
  } else if (m.extendedTextMessage?.text) {
    type = 'text';
    body = m.extendedTextMessage.text;
  } else if (m.imageMessage) {
    type = 'image';
    body = m.imageMessage.caption || '';
    try {
      const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
      if (buffer) {
        const ext = (m.imageMessage.mimetype || 'image/jpeg').split('/')[1]?.split(';')[0] || 'jpg';
        const filename = `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const savedRelPath = saveBase64(buffer.toString('base64'), m.imageMessage.mimetype || 'image/jpeg', filename);
        media = { filename, path: savedRelPath, mimetype: m.imageMessage.mimetype || 'image/jpeg' };
      }
    } catch (e) {
      console.warn('Failed to download image media:', e.message);
    }
  } else if (m.videoMessage) {
    type = 'video';
    body = m.videoMessage.caption || '';
    try {
      const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
      if (buffer) {
        const ext = (m.videoMessage.mimetype || 'video/mp4').split('/')[1]?.split(';')[0] || 'mp4';
        const filename = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const savedRelPath = saveBase64(buffer.toString('base64'), m.videoMessage.mimetype || 'video/mp4', filename);
        media = { filename, path: savedRelPath, mimetype: m.videoMessage.mimetype || 'video/mp4' };
      }
    } catch (e) {
      console.warn('Failed to download video media:', e.message);
    }
  } else if (m.audioMessage) {
    type = 'audio';
    body = '';
    try {
      const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
      if (buffer) {
        const ext = (m.audioMessage.mimetype || 'audio/ogg').split('/')[1]?.split(';')[0] || 'ogg';
        const filename = `aud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const savedRelPath = saveBase64(buffer.toString('base64'), m.audioMessage.mimetype || 'audio/ogg', filename);
        media = { filename, path: savedRelPath, mimetype: m.audioMessage.mimetype || 'audio/ogg' };
      }
    } catch (e) {
      console.warn('Failed to download audio media:', e.message);
    }
  } else if (m.documentMessage) {
    type = 'document';
    body = m.documentMessage.caption || m.documentMessage.fileName || '';
    try {
      const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
      if (buffer) {
        const filename = m.documentMessage.fileName || `doc_${Date.now()}`;
        const savedRelPath = saveBase64(buffer.toString('base64'), m.documentMessage.mimetype || 'application/octet-stream', filename);
        media = { filename, path: savedRelPath, mimetype: m.documentMessage.mimetype || 'application/octet-stream' };
      }
    } catch (e) {
      console.warn('Failed to download document media:', e.message);
    }
  } else if (m.locationMessage) {
    type = 'location';
    body = m.locationMessage.name || m.locationMessage.address || `Location: ${m.locationMessage.degreesLatitude}, ${m.locationMessage.degreesLongitude}`;
  } else if (m.contactMessage) {
    type = 'contact';
    body = m.contactMessage.displayName || 'Shared contact';
  } else if (m.pollCreationMessage || m.pollCreationMessageV3) {
    const poll = m.pollCreationMessage || m.pollCreationMessageV3;
    type = 'poll';
    body = `Poll: ${poll.name || 'Untitled'}`;
  }

  return { type, body, media };
}

async function getGroupName(sock, chatId) {
  if (!sock || !chatId) return null;
  try {
    const meta = await sock.groupMetadata(chatId);
    return meta?.subject || null;
  } catch {
    return null;
  }
}

// Cleanup and delete session files
export async function cleanupSession(sessionId) {
  stoppedSessions.add(sessionId);
  const session = activeSessions.get(sessionId);
  if (session?.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session?.sock) {
    try {
      session.sock.ev.removeAllListeners();
      if (session.sock.ws?.isOpen) {
        await Promise.race([
          session.sock.logout().catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      }
      session.sock.end(undefined);
    } catch {}
  }
  activeSessions.delete(sessionId);
  const dir = getSessionDir(sessionId);
  if (fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      console.warn(`Could not remove session dir ${dir}:`, e.message);
    }
  }
}

// Stop session
export async function stopSession(sessionId) {
  stoppedSessions.add(sessionId);
  const session = activeSessions.get(sessionId);
  if (session) {
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    session.status = 'stopped';
    if (session.sock) {
      try {
        session.sock.ev.removeAllListeners();
        session.sock.end(new Error('Session stopped by user'));
      } catch {}
    }
    activeSessions.delete(sessionId);
    inSessionWs(sessionId, () => {
      broadcast('session', { sessionId, event: 'connection.update', status: 'stopped' });
    });
  }
  return { id: sessionId, sessionId, status: 'stopped' };
}

// Logout session
export async function logoutSession(sessionId) {
  await cleanupSession(sessionId);
  inSessionWs(sessionId, () => {
    broadcast('session', { sessionId, event: 'connection.update', status: 'logged_out' });
  });
  return { id: sessionId, sessionId, status: 'logged_out' };
}

// Delete session (cleanupSession runs while sock is still attached so WhatsApp receives logout)
export async function deleteSession(sessionId) {
  await cleanupSession(sessionId);
  return { id: sessionId, sessionId, status: 'deleted' };
}

// Get QR code data with smart wait for instant response
export async function getQr(sessionId, maxWaitMs = 5000) {
  let session = activeSessions.get(sessionId);
  if (!session && !stoppedSessions.has(sessionId)) {
    const row = inSessionWs(sessionId, () => get('SELECT * FROM numbers WHERE session_id = ?', sessionId));
    if (row) {
      await startSession(sessionId);
      session = activeSessions.get(sessionId);
    }
  }
  if (!session) return { qrCode: null, status: stoppedSessions.has(sessionId) ? 'stopped' : 'unknown' };

  // If QR code is not ready yet and socket is connecting, wait up to maxWaitMs for it to generate
  if (!session.qrCode && (session.status === 'connecting' || session.status === 'qr_pending')) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      if (session.qrCode || ['ready', 'disconnected', 'stopped', 'failed', 'logged_out'].includes(session.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return {
    qrCode: session.qrCode,
    status: session.status || 'unknown',
    lastError: session.lastError || null,
  };
}

// Request pairing code using phone number
export async function pairingCode(sessionId, phoneNumber) {
  const session = activeSessions.get(sessionId);
  if (!session?.sock || session.status !== 'qr_pending' || !session.sock.ws?.isOpen) {
    throw Object.assign(new Error('Wait until the QR status says "Scan QR" before requesting a pairing code.'), { status: 409 });
  }

  const clean = String(phoneNumber).replace(/[^0-9]/g, '');
  try {
    const code = await session.sock.requestPairingCode(clean);
    return { code, pairingCode: code };
  } catch (error) {
    console.error(`Error requesting pairing code for session ${sessionId}:`, error);
    throw error;
  }
}

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  txt: 'text/plain',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};

function inferMime(filename = '', url = '') {
  const ext = (path.extname(filename || '') || path.extname(String(url).split('?')[0] || '')).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || null;
}

async function fetchMediaUrl(rawUrl) {
  const safeUrl = assertSafeHttpUrl(rawUrl, { label: 'Media URL' });
  const res = await fetch(safeUrl, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (res.url) assertSafeHttpUrl(res.url, { label: 'Media URL' });
  if (!res.ok) {
    throw Object.assign(new Error(`Could not download media URL (HTTP ${res.status}).`), { status: 400 });
  }
  const len = Number(res.headers.get('content-length') || 0);
  if (len > 25 * 1024 * 1024) {
    throw Object.assign(new Error('Media file exceeds the 25 MB limit.'), { status: 400 });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 25 * 1024 * 1024) {
    throw Object.assign(new Error('Media file exceeds the 25 MB limit.'), { status: 400 });
  }
  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || null;
  return { buffer: buf, contentType };
}

// Send outbound message via Baileys
export async function sendMessageBaileys(sessionId, chatId, options = {}) {
  let session = activeSessions.get(sessionId);
  if (session && (session.status === 'connecting' || startingLocks.has(sessionId))) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && (!session?.sock || session.status === 'connecting')) {
      await new Promise((r) => setTimeout(r, 200));
      session = activeSessions.get(sessionId);
    }
  }
  if (!session?.sock || session.status !== 'ready') {
    throw Object.assign(new Error(`Session ${sessionId} is not connected.`), { status: 409 });
  }

  const jid = cleanChatId(chatId);
  let messagePayload = {};

  // Never set `text` when sending media/location/poll: Baileys treats `text` first and drops the attachment.
  if (options.text && !options.media && !options.location && !options.poll) {
    messagePayload.text = options.text;
  }

  if (options.media) {
    const { kind, data, mimetype, filename } = options.media;
    let resolvedMime = mimetype || inferMime(filename, typeof data === 'string' && /^https?:\/\//i.test(data) ? data : '') || null;
    let contentBuffer = null;
    if (Buffer.isBuffer(data)) {
      contentBuffer = data;
    } else if (typeof data === 'string') {
      if (/^https?:\/\//i.test(data)) {
        const fetched = await fetchMediaUrl(data);
        contentBuffer = fetched.buffer;
        if (!resolvedMime || resolvedMime === 'application/octet-stream') {
          resolvedMime = fetched.contentType || resolvedMime;
        }
      } else {
        const base64Data = data.includes('base64,') ? data.split('base64,')[1] : data;
        const cleanB64 = String(base64Data || '').replace(/\s+/g, '');
        if (!cleanB64 || !/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
          throw Object.assign(new Error('Invalid media payload.'), { status: 400 });
        }
        contentBuffer = Buffer.from(cleanB64, 'base64');
      }
    }
    if (!contentBuffer) {
      throw Object.assign(new Error('Media payload is required.'), { status: 400 });
    }

    if (kind === 'image') {
      messagePayload.image = contentBuffer;
      if (resolvedMime) messagePayload.mimetype = resolvedMime;
      if (options.text) messagePayload.caption = options.text;
    } else if (kind === 'video') {
      messagePayload.video = contentBuffer;
      if (resolvedMime) messagePayload.mimetype = resolvedMime;
      if (options.text) messagePayload.caption = options.text;
    } else if (kind === 'audio' || kind === 'voice') {
      messagePayload.audio = contentBuffer;
      messagePayload.mimetype = resolvedMime || 'audio/mp4';
      if (kind === 'voice') messagePayload.ptt = true;
    } else if (kind === 'document') {
      messagePayload.document = contentBuffer;
      messagePayload.mimetype = resolvedMime || 'application/octet-stream';
      messagePayload.fileName = filename || 'document';
      if (options.text) messagePayload.caption = options.text;
    }
  }

  if (options.location) {
    messagePayload.location = {
      degreesLatitude: options.location.latitude,
      degreesLongitude: options.location.longitude,
      name: options.location.name,
      address: options.location.address,
    };
  }

  if (options.poll) {
    messagePayload.poll = {
      name: options.poll.name || options.text,
      values: options.poll.options || options.poll.values || [],
      selectableCount: options.poll.selectableCount || 1,
    };
  }

  const sentMessage = await session.sock.sendMessage(jid, messagePayload);

  return {
    id: sentMessage.key.id,
    messageId: sentMessage.key.id,
    waId: sentMessage.key.id,
    status: 'sent',
  };
}

// Presence/typing indicator
export async function typing(sessionId, chatId, state = 'typing') {
  const session = activeSessions.get(sessionId);
  if (!session?.sock) return { ok: false };
  const jid = cleanChatId(chatId);
  try {
    await session.sock.sendPresenceUpdate(state, jid);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// Mark latest inbound message as read on WhatsApp
export async function markRead(sessionId, chatId) {
  const session = activeSessions.get(sessionId);
  if (!session?.sock || session.status !== 'ready') return { ok: false };
  const jid = cleanChatId(chatId);
  try {
    const lastIn = inSessionWs(sessionId, () =>
      get(
        `SELECT m.wa_id FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE c.session_id = ? AND c.chat_id IN (?, ?) AND m.direction = 'in' AND m.wa_id IS NOT NULL
          ORDER BY m.id DESC LIMIT 1`,
        sessionId,
        chatId,
        jid,
      ),
    );
    if (!lastIn?.wa_id) return { ok: true };
    await session.sock.readMessages([{ remoteJid: jid, id: lastIn.wa_id, fromMe: false }]);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// Check if a phone number is registered on WhatsApp
export async function checkNumber(sessionId, phone) {
  const session = activeSessions.get(sessionId);
  if (!session?.sock) throw new Error('Session not connected');

  const clean = String(phone).replace(/[^0-9]/g, '');
  const jid = `${clean}@s.whatsapp.net`;
  try {
    const results = await session.sock.onWhatsApp(jid);
    const first = Array.isArray(results) ? results[0] : results;
    return {
      exists: Boolean(first?.exists),
      whatsappId: first?.jid ? first.jid.split('@')[0] : null,
      jid: first?.jid || null,
    };
  } catch (error) {
    console.error(`Error checking number for session ${sessionId}:`, error);
    throw error;
  }
}

// Retrieve conversations for this session from SQLite
export async function chats(sessionId, limit = 50) {
  const rows = all(
    `SELECT chat_id AS id, name, last_message AS lastMessage, unread AS unreadCount,
            last_at AS lastAt
     FROM conversations
     WHERE session_id = ?
     ORDER BY last_at DESC LIMIT ?`,
    sessionId,
    limit,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    lastMessage: r.lastMessage,
    unreadCount: r.unreadCount || 0,
    timestamp: r.lastAt ? Math.floor(new Date(r.lastAt).getTime() / 1000) : Math.floor(Date.now() / 1000),
  }));
}

// Retrieve participating groups from socket
export async function groups(sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session?.sock) return [];

  try {
    const chats = await session.sock.groupFetchAllParticipating();
    return Object.values(chats).map((group) => ({
      id: group.id,
      name: group.subject,
      participants: (group.participants || []).map((p) => p.id),
      createdAt: group.creation,
      owner: group.owner,
    }));
  } catch (error) {
    console.warn(`Error getting groups for session ${sessionId}:`, error.message);
    return [];
  }
}

// Proxy configuration stub
export async function setProxy(sessionId, proxyUrl) {
  return { sessionId, proxyUrl: proxyUrl || null };
}

// Auto-restore stored sessions on server boot across all active workspaces
export async function initializeSessions() {
  try {
    forEachWorkspace((ws) => {
      const sessions = all('SELECT session_id, label FROM numbers');
      for (const { session_id, label } of sessions) {
        if (!session_id || session_id === 'meta-cloud') continue;
        if (sessionWorkspace(session_id) !== ws.id) continue;
        const sDir = getSessionDir(session_id);
        if (fs.existsSync(sDir) && fs.readdirSync(sDir).length > 0) {
          console.log(`[Baileys] Restoring session "${label || session_id}" (${session_id})...`);
          startSession(session_id).catch((error) => {
            console.warn(`[Baileys] Failed to restore session ${session_id}:`, error.message);
          });
        }
      }
    }, { activeOnly: true });
  } catch (error) {
    console.warn('[Baileys] Error in initializeSessions:', error.message);
  }
}