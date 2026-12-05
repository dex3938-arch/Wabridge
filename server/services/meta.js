import crypto from 'node:crypto';
import { getSettings } from '../db.js';
import { config } from '../config.js';
import { currentWorkspaceId } from '../context.js';
import { primaryWorkspaceId } from '../platform.js';

// Optional official channel: Meta WhatsApp Cloud API. Credentials come from Settings → Official API
// (stored in the local database) and fall back to META_* environment variables.

export function metaConfig() {
  const s = getSettings('meta');
  // META_* server variables belong to the platform owner's own workspace, never to other workspaces.
  const own = currentWorkspaceId() === primaryWorkspaceId();
  const pick = (k) => s[k] || (own ? config.meta[k] : '') || '';
  return {
    enabled: Boolean(s.enabled),
    phoneNumberId: pick('phoneNumberId'),
    wabaId: pick('wabaId'),
    accessToken: pick('accessToken'),
    appSecret: pick('appSecret'),
    verifyToken: pick('verifyToken'),
    graphVersion: pick('graphVersion') || 'v23.0',
  };
}

export const metaReady = () => {
  const c = metaConfig();
  return c.enabled && Boolean(c.phoneNumberId && c.accessToken);
};

export const META_SESSION = 'meta-cloud';

const graphBase = () => (process.env.META_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/+$/, '');

async function graphRequest({ method = 'GET', path, accessToken, graphVersion = 'v23.0', body, timeoutMs = 30000 }) {
  if (!accessToken) throw Object.assign(new Error('Meta access token is not configured.'), { status: 400 });
  const res = await fetch(`${graphBase()}/${graphVersion}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.error_user_msg || data?.error?.message || `Meta API HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status, body: data });
  }
  return data;
}

async function graph(method, path, body) {
  const c = metaConfig();
  return graphRequest({ method, path, accessToken: c.accessToken, graphVersion: c.graphVersion, body });
}

export async function verifyMetaCredentials({ phoneNumberId, wabaId, accessToken, graphVersion = 'v23.0' }) {
  const cleanPhone = String(phoneNumberId || '').trim();
  const cleanWaba = String(wabaId || '').trim();
  const cleanToken = String(accessToken || '').trim();
  const ver = String(graphVersion || 'v23.0').trim() || 'v23.0';

  if (!/^\d{5,30}$/.test(cleanPhone)) {
    throw Object.assign(new Error('Enter a valid Meta Phone Number ID (digits only).'), { status: 400 });
  }
  if (cleanWaba && !/^\d{5,30}$/.test(cleanWaba)) {
    throw Object.assign(new Error('Enter a valid WhatsApp Business Account ID (digits only).'), { status: 400 });
  }
  if (!cleanToken || cleanToken.length < 10 || cleanToken.startsWith('••••')) {
    throw Object.assign(new Error('Enter a valid Meta permanent access token.'), { status: 400 });
  }
  if (!/^v\d+\.\d+$/.test(ver)) {
    throw Object.assign(new Error('Enter a valid Graph API version (e.g. v23.0).'), { status: 400 });
  }

  let phone;
  try {
    phone = await graphRequest({
      method: 'GET',
      path: `${cleanPhone}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`,
      accessToken: cleanToken,
      graphVersion: ver,
      timeoutMs: 15000,
    });
  } catch (e) {
    throw Object.assign(new Error(`Meta rejected these credentials: ${e.message}`), { status: 400 });
  }
  if (cleanWaba) {
    try {
      await graphRequest({
        method: 'GET',
        path: `${cleanWaba}/message_templates?limit=1`,
        accessToken: cleanToken,
        graphVersion: ver,
        timeoutMs: 15000,
      });
    } catch (e) {
      throw Object.assign(new Error(`Meta rejected WABA ID (${cleanWaba}): ${e.message}`), { status: 400 });
    }
  }
  return { phone };
}

export async function metaSendText(to, text) {
  const c = metaConfig();
  const data = await graph('POST', `${c.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { preview_url: true, body: text },
  });
  return { messageId: data?.messages?.[0]?.id };
}

// Approved template. `params` fill {{1}}, {{2}}, … in the template body.
export async function metaSendTemplate(to, name, language = 'en', params = []) {
  const c = metaConfig();
  const template = { name, language: { code: language } };
  if (params.length) {
    template.components = [
      { type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) },
    ];
  }
  const data = await graph('POST', `${c.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template,
  });
  return { messageId: data?.messages?.[0]?.id };
}

export async function metaSendMedia(to, kind, link, caption, filename) {
  const c = metaConfig();
  const type = { image: 'image', video: 'video', document: 'document', audio: 'audio' }[kind] || 'document';
  const media = { link };
  if (caption && type !== 'audio') media.caption = caption;
  if (filename && type === 'document') media.filename = filename;
  const data = await graph('POST', `${c.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    to,
    type,
    [type]: media,
  });
  return { messageId: data?.messages?.[0]?.id };
}

export async function metaPhoneInfo() {
  const c = metaConfig();
  return graph('GET', `${c.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`);
}

export async function metaTemplates() {
  const c = metaConfig();
  if (!c.wabaId) throw Object.assign(new Error('WABA ID is required to list templates.'), { status: 400 });
  const data = await graph('GET', `${c.wabaId}/message_templates?fields=name,status,language,category,components&limit=100`);
  return data?.data || [];
}

export function verifyMetaSignature(rawBody, header) {
  const { appSecret } = metaConfig();
  if (!appSecret) return false;
  if (!header) return false;
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
