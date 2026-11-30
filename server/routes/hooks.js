import express, { Router } from 'express';
import { withWorkspace } from '../context.js';
import { audit, getWorkspace, primaryWorkspaceId } from '../platform.js';
import { logActivity } from '../db.js';
import { verifyEngineSignature, handleEngineEvent, handleMetaEvent, metaWorkspaceFor } from '../services/inbound.js';
import { metaConfig, verifyMetaSignature } from '../services/meta.js';

// Event receivers. Raw bodies are kept so HMAC signatures can be checked byte-for-byte.
const r = Router();
const raw = express.raw({ type: '*/*', limit: '30mb' });

let badSignatures = 0;
function engineEvent(req, res) {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  // The engine signs every delivery with the shared secret WaBridge registered.
  if (!verifyEngineSignature(body, req.headers['x-openwa-signature'])) {
    if (++badSignatures % 20 === 1) audit('webhook.rejected', 'Rejected an engine event with a bad signature', { level: 'warn' });
    return res.status(401).json({ error: 'Invalid signature' });
  }
  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  res.json({ ok: true });
  handleEngineEvent(payload).catch((e) => audit('webhook.error', `Event processing failed: ${e.message}`, { level: 'error' }));
}
r.post('/engine', raw, engineEvent);
// Path used before this release; webhooks registered then keep working until they are moved.
r.post('/openwa', raw, engineEvent);

// ---------- Meta Cloud API: one webhook URL per workspace (/hooks/meta/<workspace id>) ----------
const metaWorkspace = (param) => {
  const id = param ? Number(param) : primaryWorkspaceId();
  const ws = id ? getWorkspace(id) : null;
  return ws && ws.status === 'active' ? ws.id : null;
};

// Verification handshake (Meta App → WhatsApp → Configuration → Webhook).
r.get(['/meta', '/meta/:ws'], (req, res) => {
  const wsId = metaWorkspace(req.params.ws);
  if (!wsId) return res.sendStatus(404);
  const { verifyToken } = withWorkspace(wsId, () => metaConfig());
  if (req.query['hub.mode'] === 'subscribe' && verifyToken && req.query['hub.verify_token'] === verifyToken) {
    return res.status(200).send(String(req.query['hub.challenge'] ?? ''));
  }
  res.sendStatus(403);
});

r.post(['/meta', '/meta/:ws'], raw, (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  // Older single-workspace setups used /hooks/meta: find the workspace by the phone number id.
  const wsId = req.params.ws ? metaWorkspace(req.params.ws) : metaWorkspaceFor(payload) ?? metaWorkspace(null);
  if (!wsId) return res.sendStatus(404);
  withWorkspace(wsId, () => {
    if (!verifyMetaSignature(body, req.headers['x-hub-signature-256'])) return res.sendStatus(401);
    res.sendStatus(200);
    handleMetaEvent(payload).catch((e) => logActivity('webhook.error', `Meta event failed: ${e.message}`, { level: 'error' }));
  });
});

export default r;
