import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

// Minimal .env loader (no dependency). Real environment variables win over the file.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();

export const DATA_DIR = path.resolve(ROOT, env('DATA_DIR', './data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

// A stable secret for signing login tokens. Generated once and kept in data/ when not provided.
function resolveSecret() {
  const fromEnv = env('WABRIDGE_SECRET');
  if (fromEnv) return fromEnv;
  const file = path.join(DATA_DIR, '.secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

const port = Number(env('PORT', '8080')) || 8080;

// "host:port" (as a PaaS like Render hands it over) becomes a full http:// URL.
const asUrl = (v) => (v && !/^https?:\/\//i.test(v) ? `http://${v}` : v).replace(/\/+$/, '');
// Older installs used OPENWA_* names; they keep working, but the documented names are ENGINE_*.
const legacy = (name, old) => env(name) || env(old);

const publicUrl = asUrl(env('WABRIDGE_PUBLIC_URL') || env('RENDER_EXTERNAL_URL') || `http://localhost:${port}`);
const useExternalEngine = Boolean(
  env('ENGINE_URL') ||
  env('OPENWA_URL') ||
  ['true', '1'].includes(env('USE_EXTERNAL_ENGINE').toLowerCase()) ||
  ['true', '1'].includes(env('USE_EXTERNAL_OPENWA').toLowerCase()),
);

export const config = {
  port,
  host: env('HOST', '0.0.0.0'),
  secret: resolveSecret(),
  useExternalEngine,
  engineUrl: asUrl(legacy('ENGINE_URL', 'OPENWA_URL') || 'http://localhost:2785'),
  engineKey: legacy('ENGINE_API_KEY', 'OPENWA_API_KEY'),
  // Public address of this dashboard (Meta webhook URL, links). On Render it is detected automatically.
  publicUrl,
  // Address the WhatsApp engine uses to deliver events to WaBridge. Defaults to the public address.
  engineCallbackUrl: asUrl(env('ENGINE_CALLBACK_URL') || publicUrl),
  anthropicKey: env('ANTHROPIC_API_KEY'),
  geminiKey: env('GEMINI_API_KEY'),
  groqKey: env('GROQ_API_KEY'),
  cookieSecure: env('COOKIE_SECURE', publicUrl.startsWith('https://') ? 'true' : 'false') === 'true',
  // The platform owner. Set both on the server (e.g. Render → Environment); the password is applied on
  // every start, so changing it there and redeploying is how you reset it.
  superAdmin: {
    email: env('SUPER_ADMIN_EMAIL').toLowerCase(),
    password: env('SUPER_ADMIN_PASSWORD'),
    name: env('SUPER_ADMIN_NAME', 'Super Admin'),
  },
  meta: {
    phoneNumberId: env('META_PHONE_NUMBER_ID'),
    wabaId: env('META_WABA_ID'),
    accessToken: env('META_ACCESS_TOKEN'),
    appSecret: env('META_APP_SECRET'),
    verifyToken: env('META_VERIFY_TOKEN'),
    graphVersion: env('META_GRAPH_VERSION', 'v23.0'),
  },
};
