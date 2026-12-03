import { config } from '../config.js';
import { Router } from 'express';
import { all, get, run, logActivity } from '../db.js';
import { engine } from '../services/engine.js';
import { broadcast } from '../services/events.js';
import { emitOutbound } from '../services/outbound.js';
import { generateReply } from '../services/ai.js';
import { pendingDraft, sendDraft, discardDraft } from '../services/drafts.js';
import { META_SESSION } from '../services/meta.js';
import {
  listConversations,
  conversationView,
  recordMessage,
  sendMessage,
  upsertConversation,
  upsertContact,
} from '../services/messaging.js';
import { normalizePhone, toChatId } from '../services/text.js';
import { chatSharingChanged } from '../services/events.js';
import { assertConversation, seesAllChats, isOwner, isAdminLike } from '../access.js';
import { currentWorkspaceId } from '../context.js';
import { sessionWorkspace, workspaceAccounts } from '../platform.js';

const r = Router();
const bad = (msg, status = 400, code) => Object.assign(new Error(msg), { status, code });

// Every /:id route first checks that id is strictly numeric and this person may see the chat
// (owner-shared chats only for members without "all chats"). Unknown, malformed, or hidden chats all answer 404.
r.param('id', (req, res, next, id) => {
  if (!/^\d+$/.test(String(id))) return next(bad('Conversation not found.', 404, 'NOT_FOUND'));
  try {
    assertConversation(req.user, id);
    next();
  } catch (e) {
    next(e);
  }
});
const toIso = (t) => {
  if (!t) return undefined;
  const n = Number(t);
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
};

const MASK_PREVIEW = '••••••••••••••••';
const MASK_BODY = '••••••••••••••••••••••••';
const redactConv = (c) => (c ? { ...c, last_message: c.last_message ? MASK_PREVIEW : c.last_message } : c);
const redactMsg = (m) => ({
  ...m,
  body: m.body ? MASK_BODY : m.body,
  media_path: null,
  media_name: m.media_name ? '••••••••' : null,
  media_mime: null,
  error: null,
  redacted: true,
});

r.get('/', (req, res) => {
  const { status = 'open', assigned, sessionId, q, before, drafts } = req.query;
  const viewing = Boolean(req.user?.viewing);
  const onlyFor = seesAllChats(req.user) ? null : req.user.id;
  const rows = listConversations({ status, assigned, sessionId, q, before, drafts: drafts === '1', userId: req.user.id, onlyFor });
  const scope = onlyFor == null ? '' : 'WHERE id IN (SELECT conversation_id FROM conversation_access WHERE user_id = ?)';
  const counts = get(
    `SELECT SUM(status = 'open') AS open, SUM(status = 'pending') AS pending, SUM(status = 'closed') AS closed,
            SUM(assigned_to IS NULL AND status != 'closed') AS unassigned,
            SUM(assigned_to = ? AND status != 'closed') AS mine, SUM(unread > 0) AS unread,
            SUM(EXISTS (SELECT 1 FROM ai_drafts d WHERE d.conversation_id = conversations.id AND d.status = 'pending')) AS drafts
       FROM conversations ${scope}`,
    ...(onlyFor == null ? [req.user.id] : [req.user.id, onlyFor]),
  );
  res.json({ conversations: viewing ? rows.map(redactConv) : rows, counts, restricted: onlyFor != null, privacyMode: viewing });
});

// Members who only see shared chats cannot open new ones (the owner decides who sees what).
const requireAllChats = (req) => {
  if (!isAdminLike(req.user) || !seesAllChats(req.user)) {
    throw bad('Only people with access to all chats can start new conversations.', 403, 'FORBIDDEN');
  }
};

// Start a brand-new chat from the inbox.
r.post('/start', async (req, res) => {
  requireAllChats(req);
  const { sessionId, phone, text, name } = req.body || {};
  const p = normalizePhone(phone);
  if (!p) throw bad('Enter a valid phone number.');
  if (!text?.trim()) throw bad('Write a first message.');
  if (name) upsertContact(p, name, 'manual');
  const out = await sendMessage({ sessionId, phone: p, text: text.trim(), name, author: 'agent' });
  res.json(out);
});

r.post('/new', (req, res) => {
  requireAllChats(req);
  const { sessionId, phone, name } = req.body || {};
  const p = normalizePhone(phone);
  if (!p || !sessionId) throw bad('Choose a number and enter a phone number.');
  if (sessionId !== META_SESSION && sessionWorkspace(sessionId) !== currentWorkspaceId()) {
    throw bad('This WhatsApp number does not belong to your workspace.', 403, 'NOT_YOUR_NUMBER');
  }
  const conv = upsertConversation({ sessionId, chatId: toChatId(p), name, channel: sessionId === META_SESSION ? 'meta' : 'whatsapp' });
  res.json({ conversation: conversationView(conv.id) });
});

r.get('/:id', (req, res) => {
  const viewing = Boolean(req.user?.viewing);
  const conv = conversationView(req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  const rawNotes = all(
    `SELECT n.*, u.name AS author FROM notes n LEFT JOIN users u ON u.id = n.user_id
      WHERE n.conversation_id = ? ORDER BY n.id DESC`,
    conv.id,
  );
  const rawContact = conv.phone ? get('SELECT * FROM contacts WHERE phone = ?', conv.phone) : null;
  const contact =
    rawContact && (viewing || !isAdminLike(req.user))
      ? { id: rawContact.id, phone: rawContact.phone, name: rawContact.name, tags: rawContact.tags, opted_in: rawContact.opted_in, opted_out: rawContact.opted_out }
      : rawContact;
  const rawDraft = pendingDraft(conv.id) || null;
  const notes = viewing ? rawNotes.map((n) => ({ ...n, body: n.body ? MASK_PREVIEW : n.body })) : rawNotes;
  const draft = viewing && rawDraft ? { ...rawDraft, body: rawDraft.body ? MASK_BODY : rawDraft.body } : rawDraft;
  res.json({ conversation: viewing ? redactConv(conv) : conv, notes, contact, draft, privacyMode: viewing });
});

async function backfill(conv, readOnly = false) {
  if (readOnly || conv.backfilled || conv.session_id === META_SESSION) return;
  run('UPDATE conversations SET backfilled = 1 WHERE id = ?', conv.id);
  if (!config.useExternalEngine) return; // Embedded Baileys writes directly to SQLite.
  let items = [];
  try {
    const out = await engine.storedMessages(conv.session_id, conv.chat_id, 50);
    items = (out?.messages || []).map((m) => ({
      waId: m.waMessageId || m.id,
      direction: m.direction === 'outgoing' ? 'out' : 'in',
      type: m.type || 'text',
      body: m.body,
      status: m.direction === 'outgoing' ? m.status || 'sent' : 'received',
      createdAt: toIso(m.timestamp) || m.createdAt,
    }));
  } catch {
    /* engine store may be empty */
  }
  if (!items.length) {
    try {
      const hist = await engine.history(conv.session_id, conv.chat_id, 40);
      items = (hist || []).map((m) => ({
        waId: m.id,
        direction: m.fromMe ? 'out' : 'in',
        type: m.type || 'text',
        body: m.body,
        status: m.fromMe ? 'sent' : 'received',
        createdAt: toIso(m.timestamp),
      }));
    } catch {
      /* live history is whatsapp-web.js only */
    }
  }
  items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const m of items) recordMessage(conv, { ...m, historical: true, author: m.direction === 'out' ? 'phone' : null });
}

r.get('/:id/messages', async (req, res) => {
  const viewing = Boolean(req.user?.viewing);
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  await backfill(conv, viewing);
  const before = req.query.before ? Number(req.query.before) : null;
  const rows = before
    ? all('SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY created_at DESC, id DESC LIMIT 60', conv.id, before)
    : all('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 60', conv.id);
  const ordered = rows.reverse();
  res.json({ messages: viewing ? ordered.map(redactMsg) : ordered, hasMore: rows.length === 60, privacyMode: viewing });
});

r.post('/:id/messages', async (req, res) => {
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  const { text, media, quotedMessageId } = req.body || {};
  if (!text?.trim() && !media) throw bad('Message is empty.');
  const out = await sendMessage({
    sessionId: conv.session_id,
    chatId: conv.chat_id,
    text: text?.trim(),
    media,
    quotedMessageId,
    author: 'agent',
  });
  if (!conv.assigned_to) {
    run('UPDATE conversations SET assigned_to = ? WHERE id = ?', req.user.id, conv.id);
    broadcast('conversation', conversationView(conv.id));
  }
  res.json(out);
});

r.post('/:id/read', async (req, res) => {
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  run('UPDATE conversations SET unread = 0 WHERE id = ?', conv.id);
  if (conv.session_id !== META_SESSION && conv.unread > 0) engine.markRead(conv.session_id, conv.chat_id).catch(() => {});
  res.json({ ok: true });
});

r.patch('/:id', (req, res) => {
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  const { status, assignedTo, botPaused, name } = req.body || {};
  if (status && ['open', 'pending', 'closed'].includes(status)) run('UPDATE conversations SET status = ? WHERE id = ?', status, conv.id);
  if (assignedTo !== undefined) {
    // Handing a chat to someone is the owner's call, and it shares the chat with them.
    if (!isOwner(req.user)) throw bad('Only the workspace owner can assign chats.', 403, 'FORBIDDEN');
    const member = assignedTo ? workspaceAccounts(currentWorkspaceId()).find((a) => a.id === Number(assignedTo)) : null;
    if (assignedTo && !member) throw bad('That person is not in this workspace.');
    run('UPDATE conversations SET assigned_to = ? WHERE id = ?', assignedTo || null, conv.id);
    if (member) {
      run('INSERT OR IGNORE INTO conversation_access(conversation_id, user_id, granted_by) VALUES(?, ?, ?)', conv.id, member.id, req.user.id);
      chatSharingChanged(currentWorkspaceId());
      broadcast('access', { userIds: [member.id] });
    }
    const who = assignedTo ? get('SELECT name FROM users WHERE id = ?', assignedTo)?.name : 'nobody';
    logActivity('conversation.assigned', `${conv.name || conv.phone} assigned to ${who}`, { userId: req.user.id });
    emitOutbound('conversation.assigned', { conversationId: conv.id, phone: conv.phone, assignedTo: who });
  }
  if (botPaused !== undefined) run('UPDATE conversations SET bot_paused = ? WHERE id = ?', botPaused ? 1 : 0, conv.id);
  if (name !== undefined) run('UPDATE conversations SET name = ? WHERE id = ?', name || null, conv.id);
  const view = conversationView(conv.id);
  broadcast('conversation', view);
  res.json({ conversation: view });
});

// Who this chat is shared with (owner only).
r.get('/:id/access', (req, res) => {
  if (!isOwner(req.user)) throw bad('Only the workspace owner can see who a chat is shared with.', 403, 'FORBIDDEN');
  const shared = new Set(all('SELECT user_id FROM conversation_access WHERE conversation_id = ?', Number(req.params.id)).map((x) => x.user_id));
  const members = workspaceAccounts(currentWorkspaceId())
    .filter((a) => a.role !== 'owner' && a.active)
    .map((a) => ({ id: a.id, name: a.name, email: a.email, role: a.role, chatScope: a.chat_scope, shared: a.chat_scope === 'all' || shared.has(a.id) }));
  res.json({ members });
});

// Replace the list of members this chat is shared with (owner only).
r.put('/:id/access', (req, res) => {
  if (!isOwner(req.user)) throw bad('Only the workspace owner can share chats.', 403, 'FORBIDDEN');
  const convId = Number(req.params.id);
  const team = new Map(workspaceAccounts(currentWorkspaceId()).map((a) => [a.id, a]));
  const wanted = new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(Number).filter((id) => team.get(id) && team.get(id).role !== 'owner'));
  const before = new Set(all('SELECT user_id FROM conversation_access WHERE conversation_id = ?', convId).map((x) => x.user_id));
  for (const id of before) if (!wanted.has(id)) run('DELETE FROM conversation_access WHERE conversation_id = ? AND user_id = ?', convId, id);
  for (const id of wanted) if (!before.has(id)) run('INSERT INTO conversation_access(conversation_id, user_id, granted_by) VALUES(?, ?, ?)', convId, id, req.user.id);
  const changed = [...new Set([...before, ...wanted])].filter((id) => before.has(id) !== wanted.has(id));
  if (changed.length) {
    chatSharingChanged(currentWorkspaceId());
    broadcast('access', { userIds: changed });
    const conv = get('SELECT name, phone FROM conversations WHERE id = ?', convId);
    const names = [...wanted].map((id) => team.get(id)?.name).filter(Boolean);
    logActivity('conversation.shared', `${conv?.name || conv?.phone || 'A chat'} shared with ${names.length ? names.join(', ') : 'nobody'}`, { userId: req.user.id });
  }
  res.json({ ok: true, userIds: [...wanted] });
});

r.post('/:id/notes', (req, res) => {
  const body = String(req.body?.body || '').trim();
  if (!body) throw bad('Note is empty.');
  run('INSERT INTO notes(conversation_id, user_id, body) VALUES(?, ?, ?)', req.params.id, req.user.id, body);
  res.json({ ok: true });
});

// Draft a reply with Claude without sending it (the ✨ button in the composer).
r.post('/:id/ai-draft', async (req, res) => {
  const answer = await generateReply({ conversationId: Number(req.params.id) });
  res.json({ text: answer?.reply || '', needsHuman: Boolean(answer?.needs_human), confidence: answer?.confidence || null });
});

// AI suggestions waiting for approval: send as-is, send edited, or discard.
r.post('/:id/drafts/:draftId/send', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : undefined;
  const out = await sendDraft(Number(req.params.id), Number(req.params.draftId), { text, userId: req.user.id });
  res.json(out);
});

r.post('/:id/drafts/:draftId/discard', (req, res) => {
  discardDraft(Number(req.params.id), Number(req.params.draftId), req.user.id);
  res.json({ ok: true });
});

// Clear all chat history for a conversation
r.delete('/:id/messages', (req, res) => {
  requireAllChats(req);
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  run('DELETE FROM messages WHERE conversation_id = ?', conv.id);
  run('DELETE FROM ai_drafts WHERE conversation_id = ?', conv.id);
  run("UPDATE conversations SET last_message = '', last_direction = NULL, last_at = NULL, unread = 0 WHERE id = ?", conv.id);
  const view = conversationView(conv.id);
  broadcast('conversation', view);
  res.json({ ok: true, conversation: view });
});

// Delete an individual message
r.delete('/:id/messages/:msgId', (req, res) => {
  requireAllChats(req);
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  run('DELETE FROM messages WHERE id = ? AND conversation_id = ?', req.params.msgId, conv.id);
  const last = get('SELECT body, direction, created_at FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1', conv.id);
  if (last) {
    run('UPDATE conversations SET last_message = ?, last_direction = ?, last_at = ? WHERE id = ?', last.body, last.direction, last.created_at, conv.id);
  } else {
    run("UPDATE conversations SET last_message = '', last_direction = NULL, last_at = NULL WHERE id = ?", conv.id);
  }
  const view = conversationView(conv.id);
  broadcast('conversation', view);
  res.json({ ok: true, conversation: view });
});

// Delete an entire conversation
r.delete('/:id', (req, res) => {
  requireAllChats(req);
  const conv = get('SELECT * FROM conversations WHERE id = ?', req.params.id);
  if (!conv) throw bad('Conversation not found.', 404);
  run('DELETE FROM messages WHERE conversation_id = ?', conv.id);
  run('DELETE FROM ai_drafts WHERE conversation_id = ?', conv.id);
  run('DELETE FROM notes WHERE conversation_id = ?', conv.id);
  run('DELETE FROM conversation_access WHERE conversation_id = ?', conv.id);
  run('DELETE FROM conversations WHERE id = ?', conv.id);
  broadcast('conversation.deleted', { id: conv.id });
  res.json({ ok: true });
});

export default r;
