import { get, run, nowIso, logActivity } from '../db.js';
import { broadcast } from './events.js';
import { emitOutbound } from './outbound.js';
import { sendMessage, conversationView } from './messaging.js';

// AI suggestions waiting for a person: every reply in "approve" mode, and in "auto" mode the ones the
// AI was unsure about or wanted a person for. One pending draft per chat — a newer one replaces it.

const fail = (msg, status) => Object.assign(new Error(msg), { status });

export function pendingDraft(conversationId) {
  return get(
    "SELECT * FROM ai_drafts WHERE conversation_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
    conversationId,
  );
}

function announce(conversationId) {
  broadcast('conversation', conversationView(conversationId));
  broadcast('draft', { conversationId, draft: pendingDraft(conversationId) || null });
}

/** Record an AI answer. status 'pending' waits for a person; 'sending' is an auto-send in progress. */
export function createDraft(conv, answer, status = 'pending') {
  if (status === 'pending') {
    run("UPDATE ai_drafts SET status = 'superseded', decided_at = ? WHERE conversation_id = ? AND status = 'pending'", nowIso(), conv.id);
  }
  const info = run(
    'INSERT INTO ai_drafts(conversation_id, body, confidence, needs_human, status) VALUES(?, ?, ?, ?, ?)',
    conv.id,
    answer.reply || '',
    answer.confidence,
    answer.needs_human ? 1 : 0,
    status,
  );
  const draft = get('SELECT * FROM ai_drafts WHERE id = ?', Number(info.lastInsertRowid));
  if (status === 'pending') {
    announce(conv.id);
    emitOutbound('ai.draft', { conversationId: conv.id, phone: conv.phone, confidence: draft.confidence, needsHuman: Boolean(draft.needs_human) });
  }
  return draft;
}

export function finishDraft(id, status, error = null) {
  run('UPDATE ai_drafts SET status = ?, error = ?, decided_at = COALESCE(decided_at, ?) WHERE id = ?', status, error, nowIso(), id);
}

function loadPending(conversationId, draftId) {
  const draft = get('SELECT * FROM ai_drafts WHERE id = ? AND conversation_id = ?', draftId, conversationId);
  if (!draft) throw fail('Draft not found.', 404);
  if (draft.status !== 'pending') throw fail(`This draft was already ${draft.status === 'sending' ? 'being sent' : draft.status}.`, 409);
  return draft;
}

/** Send a pending draft, optionally edited. Claimed atomically, so a double click cannot send it twice. */
export async function sendDraft(conversationId, draftId, { text, userId } = {}) {
  const draft = loadPending(conversationId, draftId);
  const body = String(text ?? draft.body).trim();
  if (!body) throw fail('The reply is empty.', 400);
  const claimed = run(
    "UPDATE ai_drafts SET status = 'sending', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
    userId ?? null,
    nowIso(),
    draft.id,
  ).changes;
  if (!claimed) throw fail('This draft was already handled.', 409);
  const conv = get('SELECT * FROM conversations WHERE id = ?', conversationId);
  try {
    // Kept as an AI message even when edited: it started as the AI's suggestion, and an approval
    // should not trigger human takeover and silence the next suggestion.
    const out = await sendMessage({ sessionId: conv.session_id, chatId: conv.chat_id, text: body, author: 'ai' });
    run("UPDATE ai_drafts SET status = 'sent', body = ?, error = NULL WHERE id = ?", body, draft.id);
    logActivity('ai.draft_sent', `AI draft ${body === draft.body.trim() ? 'approved' : 'edited and sent'} for ${conv.name || conv.phone}`, {
      userId,
      meta: { conversationId },
    });
    announce(conversationId);
    return out;
  } catch (e) {
    // An opted-out contact can never receive it; anything else goes back to the queue to retry.
    run('UPDATE ai_drafts SET status = ?, error = ? WHERE id = ?', e.code === 'OPTED_OUT' ? 'discarded' : 'pending', e.message, draft.id);
    announce(conversationId);
    throw e;
  }
}

export function discardDraft(conversationId, draftId, userId) {
  const draft = loadPending(conversationId, draftId);
  run("UPDATE ai_drafts SET status = 'discarded', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'", userId ?? null, nowIso(), draft.id);
  announce(conversationId);
}

/** Drop pending drafts for a chat (the contact opted out, or a person took over). */
export function dropPendingDrafts(conversationId, reason = 'discarded') {
  const n = run("UPDATE ai_drafts SET status = ?, decided_at = ? WHERE conversation_id = ? AND status = 'pending'", reason, nowIso(), conversationId).changes;
  if (n) announce(conversationId);
}
