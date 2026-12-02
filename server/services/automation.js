import { all, get, run, nowIso, getSettings, logActivity, parseJson } from '../db.js';
import { engine } from './engine.js';
import { META_SESSION } from './meta.js';
import { broadcast } from './events.js';
import { emitOutbound } from './outbound.js';
import { sendMessage, conversationView, upsertContact } from './messaging.js';
import { currentWorkspaceId, withWorkspace } from '../context.js';
import { generateReply, extractLead, aiConfig } from './ai.js';
import { createDraft, finishDraft, dropPendingDrafts } from './drafts.js';
import { personalise, splitList, isBusinessOpen, randomBetween, sleep, exactKeyword, containsKeyword } from './text.js';

// Runs on every inbound message, in this order:
//   consent words (STOP / START) → opted-out contacts get nothing → old backlog is ignored →
//   human takeover → hand-off words → rules → AI fallback.
// One queue per conversation so a burst of messages never produces overlapping bot replies.
const queues = new Map();

export function handleInbound(conv, message) {
  const key = `${currentWorkspaceId()}:${conv.id}`;
  const prev = queues.get(key) || Promise.resolve();
  const next = prev
    .then(() => runAutomation(conv.id, message))
    .catch((e) => logActivity('automation.error', `Automation failed: ${e.message}`, { level: 'error' }));
  queues.set(key, next);
  next.finally(() => {
    if (queues.get(key) === next) queues.delete(key);
  });
  return next;
}

const norm = (s) => String(s || '').trim().toLowerCase();

export function matches(rule, text) {
  const body = norm(text);
  if (!body) return false;
  const words = splitList(rule.keywords).map(norm);
  if (rule.match_type === 'regex') {
    try {
      return new RegExp(rule.keywords, 'i').test(text);
    } catch {
      return false;
    }
  }
  return words.some((w) => {
    if (!w) return false;
    if (rule.match_type === 'exact') return body === w;
    if (rule.match_type === 'starts') return body.startsWith(w);
    return new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'iu').test(body);
  });
}

function inCooldown(rule, convId) {
  if (!rule.cooldown_minutes) return false;
  const hit = get('SELECT hit_at FROM automation_hits WHERE automation_id = ? AND conversation_id = ?', rule.id, convId);
  if (!hit) return false;
  return Date.now() - Date.parse(hit.hit_at) < rule.cooldown_minutes * 60000;
}

function markHit(rule, convId) {
  const now = nowIso();
  run(
    'INSERT INTO automation_hits(automation_id, conversation_id, hit_at) VALUES(?, ?, ?) ON CONFLICT DO UPDATE SET hit_at = excluded.hit_at',
    rule.id,
    convId,
    now,
  );
  run('UPDATE automations SET hits = hits + 1, last_hit_at = ? WHERE id = ?', now, rule.id);
}

function addTag(phone, tag) {
  if (!phone || !tag) return;
  const c = get('SELECT id, tags FROM contacts WHERE phone = ?', phone);
  if (!c) return;
  const tags = new Set(parseJson(c.tags, []));
  tags.add(tag);
  run('UPDATE contacts SET tags = ? WHERE id = ?', JSON.stringify([...tags]), c.id);
}

async function reply(conv, text, author, { allowOptedOut = false } = {}) {
  if (!text) return;
  const safety = getSettings('safety');
  if (conv.session_id !== META_SESSION) {
    engine.typing(conv.session_id, conv.chat_id, 'typing').catch(() => {});
  }
  await sleep(randomBetween(safety.replyDelayMin, safety.replyDelayMax) * 1000);
  await sendMessage({ sessionId: conv.session_id, chatId: conv.chat_id, text, author, allowOptedOut });
}

/** Pause the bot for this chat and put it in the "pending" queue for a person. */
function handOff(conv, why) {
  run("UPDATE conversations SET bot_paused = 1, status = 'pending' WHERE id = ?", conv.id);
  broadcast('conversation', conversationView(conv.id));
  logActivity('handoff', `${conv.name || conv.phone}: ${why}`, { level: 'warn', meta: { conversationId: conv.id } });
  emitOutbound('conversation.handoff', { conversationId: conv.id, phone: conv.phone, reason: why });
}

/** Fill name, requirement, budget and a lead-hot/warm/cold tag on the contact, in the background. */
function captureLead(conv) {
  if (!aiConfig().leadCapture || !conv.phone || conv.is_group) return;
  const wsId = currentWorkspaceId();
  void extractLead(conv.id)
    .then((lead) => {
      if (!lead) return;
      const runUpdate = () => {
        const c = get('SELECT * FROM contacts WHERE phone = ?', conv.phone);
        if (!c) return;
        const fields = parseJson(c.fields, {});
        if (lead.requirement) fields.requirement = lead.requirement;
        if (lead.budget) fields.budget = lead.budget;
        if (lead.phone) fields.phone_in_chat = lead.phone;
        if (lead.lead_score) fields.lead_score = lead.lead_score;
        let tags = parseJson(c.tags, []);
        if (lead.lead_score) tags = [...tags.filter((t) => !/^lead-(hot|warm|cold)$/.test(t)), `lead-${lead.lead_score}`];
        run(
          'UPDATE contacts SET name = COALESCE(name, ?), fields = ?, tags = ? WHERE id = ?',
          lead.name,
          JSON.stringify(fields),
          JSON.stringify(tags),
          c.id,
        );
        if (lead.lead_score && fields.lead_score !== parseJson(c.fields, {}).lead_score) {
          emitOutbound('lead.updated', { phone: c.phone, name: c.name || lead.name, ...lead });
        }
      };
      if (wsId) withWorkspace(wsId, runUpdate);
      else runUpdate();
    })
    .catch((e) => {
      console.warn('[Automation] captureLead failed:', e?.message || e);
    });
}

/**
 * Ask the AI and act on its answer:
 *  - it wants a person (or its answer was unusable) → hand-off; its polite holding line still goes out
 *    in auto mode, nothing goes out when it had no text;
 *  - approve mode, or low confidence → a draft waits in the inbox;
 *  - otherwise → sent after the human-like delay.
 */
async function aiRespond(conv) {
  const ai = aiConfig();
  const recent = get(
    `SELECT COUNT(*) AS n FROM ai_drafts WHERE conversation_id = ?
       AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')`,
    conv.id,
  ).n;
  if (recent >= (Number(ai.maxPerHour) || 30)) return;

  let answer;
  try {
    answer = await generateReply({ conversationId: conv.id });
  } catch (e) {
    // Bad key, no network, rate limit: flag the chat for a person instead of leaving it unseen.
    logActivity('ai.error', e.message, { level: 'warn', meta: { conversationId: conv.id } });
    run("UPDATE conversations SET status = 'pending' WHERE id = ? AND status = 'open'", conv.id);
    broadcast('conversation', conversationView(conv.id));
    return;
  }
  if (!answer) return;
  captureLead(conv);

  const approve = ai.mode === 'approve';
  if (answer.needs_human) {
    handOff(conv, answer.reply ? 'the AI suggests a person handles this chat' : 'the AI could not give a usable answer');
    if (!answer.reply) return;
    if (approve) return void createDraft(conv, answer);
    const draft = createDraft(conv, answer, 'sending');
    return deliver(conv, draft, answer.reply);
  }
  if (approve || answer.confidence === 'low') {
    createDraft(conv, answer);
    return;
  }
  const draft = createDraft(conv, answer, 'sending');
  return deliver(conv, draft, answer.reply);
}

async function deliver(conv, draft, text) {
  try {
    await reply(conv, text, 'ai');
    finishDraft(draft.id, 'sent');
  } catch (e) {
    finishDraft(draft.id, e.code === 'OPTED_OUT' ? 'discarded' : 'failed', e.message);
    if (e.code !== 'OPTED_OUT') throw e;
  }
}

async function runAutomation(convId, message) {
  const conv = get('SELECT * FROM conversations WHERE id = ?', convId);
  if (!conv || message.direction !== 'in') return;
  const text = message.body || '';
  const safety = getSettings('safety');
  let contact = conv.phone ? upsertContact(conv.phone, conv.name) : null;
  const sentAt = message.created_at || nowIso();

  // 1) consent words — the whole message must be the word ("STOP", "stop!"), never part of a sentence
  if (!conv.is_group && contact) {
    // A message sent before the last consent change (delivered late) cannot undo the newer decision.
    const stale = contact.consent_at && Date.parse(sentAt) < Date.parse(contact.consent_at);
    if (exactKeyword(text, safety.optOutKeywords)) {
      // Already opted out: one confirmation was enough, a repeated STOP gets nothing.
      if (stale || contact.opted_out) return;
      run('UPDATE contacts SET opted_out = 1, opted_in = 0, consent_at = ? WHERE id = ?', sentAt, contact.id);
      dropPendingDrafts(conv.id);
      broadcast('conversation', conversationView(conv.id));
      logActivity('contact.opted_out', `${contact.name || contact.phone} unsubscribed`, { meta: { phone: contact.phone } });
      emitOutbound('contact.opted_out', { phone: contact.phone, name: contact.name });
      await reply(conv, safety.optOutReply, 'bot', { allowOptedOut: true });
      return;
    }
    if (exactKeyword(text, safety.optInKeywords) && (contact.opted_out || !contact.opted_in)) {
      if (stale) return;
      run('UPDATE contacts SET opted_out = 0, opted_in = 1, consent_at = ? WHERE id = ?', sentAt, contact.id);
      broadcast('conversation', conversationView(conv.id));
      logActivity('contact.opted_in', `${contact.name || contact.phone} subscribed`, { meta: { phone: contact.phone } });
      emitOutbound('contact.opted_in', { phone: contact.phone, name: contact.name });
      await reply(conv, safety.optInReply, 'bot');
      return;
    }
    contact = get('SELECT * FROM contacts WHERE id = ?', contact.id);
  }

  // 2) an opted-out contact gets nothing from any rule or the AI (sends would be refused anyway)
  if (contact?.opted_out) return;

  // 3) a backlog delivered after a reconnect is stored, not answered
  const maxAge = Number(safety.maxMessageAgeMinutes) || 0;
  if (maxAge && Date.now() - Date.parse(sentAt) > maxAge * 60000) return;

  // 4) a person is handling this chat
  if (conv.bot_paused) return;
  if (
    conv.last_human_reply_at &&
    Date.now() - Date.parse(conv.last_human_reply_at) < (Number(safety.humanTakeoverMinutes) || 0) * 60000
  ) {
    return;
  }

  const vars = contact ? { ...contact, fields: parseJson(contact.fields, {}) } : { name: conv.name };
  const ai = aiConfig();

  // 5) hand-off words ("agent", "talk to person") — whole words, before any rule can answer
  if (!conv.is_group && containsKeyword(text, ai.handoffKeywords)) {
    handOff(conv, 'asked for a human');
    await reply(conv, 'Sure — connecting you with our team. Someone will reply here shortly. 🙏', 'bot');
    return;
  }

  // 6) rules (highest priority = lowest number)
  const inboundCount = get(
    "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND direction = 'in'",
    conv.id,
  ).n;
  const rules = all(
    `SELECT * FROM automations WHERE enabled = 1 AND (session_id IS NULL OR session_id = '' OR session_id = ?)
      ORDER BY priority ASC, id ASC`,
    conv.session_id,
  );
  for (const rule of rules) {
    if (conv.is_group && !rule.include_groups) continue;
    let hit = false;
    if (rule.trigger_type === 'welcome') hit = inboundCount <= 1;
    else if (rule.trigger_type === 'keyword') hit = matches(rule, text);
    else if (rule.trigger_type === 'away') hit = !isBusinessOpen();
    else if (rule.trigger_type === 'any') hit = true;
    if (!hit || inCooldown(rule, conv.id)) continue;

    markHit(rule, conv.id);
    if (rule.add_tag) addTag(conv.phone, rule.add_tag);
    if (rule.reply_type === 'ai') {
      if (ai.apiKey && !conv.is_group) await aiRespond(conv);
    } else {
      await reply(conv, personalise(rule.reply_body, vars), 'bot');
    }
    return;
  }

  // 7) AI fallback
  if (!ai.enabled || !ai.apiKey || conv.is_group) return;
  await aiRespond(conv);
}
