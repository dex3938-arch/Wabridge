import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config, ROOT } from './config.js';
import { bootstrap, audit } from './platform.js';
import { requireUser, requireSuperAdmin, currentUser } from './auth.js';
import { requireAdmin, requireAllChats } from './access.js';
import { sseHandler } from './services/events.js';
import { serveMedia } from './services/media.js';
import { startMonitor } from './services/monitor.js';
import { startCampaignRunner } from './services/campaigns.js';
import authRoutes from './routes/auth.js';
import numbersRoutes from './routes/numbers.js';
import inboxRoutes from './routes/inbox.js';
import contactsRoutes from './routes/contacts.js';
import campaignsRoutes from './routes/campaigns.js';
import overviewRoutes from './routes/overview.js';
import publicRoutes from './routes/public.js';
import hooksRoutes from './routes/hooks.js';
import leadRoutes from './routes/leads.js';
import { templates, automations, ai } from './routes/library.js';
import { settings, engineRoutes, integrations, team, activity, explorer } from './routes/admin.js';
import platformRoutes from './routes/platform.js';

// Upgrade an older single-business install and make sure the super admin (SUPER_ADMIN_EMAIL) exists.
const boot = bootstrap();

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.set('trust proxy', process.env.TRUST_PROXY || (process.env.RENDER ? 2 : 'loopback, uniquelocal'));

// Never allow browsers or CDNs (Cloudflare, Render) to cache authenticated API responses or sessions.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie');
  next();
});

// Webhook receivers need the raw body, so they are mounted before the JSON parser.
app.use('/hooks', hooksRoutes);
// Public website lead form (own 10 kB body limit, CORS allow-list) — mounted before the big JSON parser.
app.use('/api/public/leads', leadRoutes);
app.use(express.json({ limit: '30mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true, service: 'wabridge' }));

app.use('/api/auth', authRoutes);
app.use('/api/v1', publicRoutes);
// Super admin portal (every workspace). Not tied to one workspace, so mounted before /api.
app.use('/api/platform', requireSuperAdmin, platformRoutes);

// Writes need the owner or an admin; reads are open to the whole team (templates in the composer).
const adminForWrites = (req, res, next) => (['GET', 'HEAD'].includes(req.method) ? next() : requireAdmin(req, res, next));

// Everything below runs inside the signed-in person's workspace (see auth.js → requireUser).
const api = express.Router();
api.use(requireUser);
api.get('/events', sseHandler);
api.use('/overview', overviewRoutes);
api.use('/numbers', numbersRoutes);
api.use('/conversations', inboxRoutes);
api.use('/contacts', requireAdmin, contactsRoutes);
api.use('/campaigns', requireAdmin, campaignsRoutes);
api.use('/templates', adminForWrites, templates);
api.use('/automations', requireAdmin, automations);
api.use('/ai', requireAdmin, ai);
api.use('/settings', requireAdmin, settings);
api.use('/engine', engineRoutes);
api.use('/integrations', integrations);
api.use('/team', team);
api.use('/activity', requireAdmin, requireAllChats, activity);
api.use('/explorer', explorer);
app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Saved chat media: signed-in users, from their own workspace's folder only.
app.use('/media', requireUser, serveMedia);

// Marketing landing pages + built dashboard SPA.
const bundle = path.join(ROOT, 'dist_bundle');
const dist = path.join(ROOT, 'web', 'dist');
if (fs.existsSync(path.join(bundle, 'app.html'))) {
  // Signed-in users hitting "/" see the dashboard SPA (e.g. Overview or Super Admin View);
  // visitors / signed-out users get the marketing landing page. Never cache "/" so state never leaks.
  app.get('/', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Vary', 'Cookie');
    if (req.query.site !== '1' && currentUser(req)) {
      return res.sendFile(path.join(bundle, 'app.html'));
    }
    return next();
  });
  app.use(express.static(bundle, { extensions: ['html'], maxAge: '1h' }));
  app.get('/{*splat}', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(path.join(bundle, 'app.html'));
  });
} else if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: '1h' }));
  app.get('/{*splat}', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(path.join(dist, 'index.html'));
  });
} else {
  app.get('/', (req, res) =>
    res.type('text').send('WaBridge API is running. Build the dashboard with "npm run build", or use "npm run dev".'),
  );
}

// Errors → JSON with a friendly message.
app.use((err, req, res, _next) => {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500 && status !== 503) console.error(err);
  res.status(status).json({ error: err.message || 'Something went wrong', code: err.code || undefined, details: err.body || undefined });
});

if (process.env.VERCEL !== '1') {
  app.listen(config.port, config.host, () => {
    const externalEngine = Boolean(
      process.env.ENGINE_URL ||
      process.env.USE_EXTERNAL_ENGINE === 'true' ||
      process.env.USE_EXTERNAL_ENGINE === '1' ||
      process.env.USE_EXTERNAL_OPENWA === 'true' ||
      process.env.USE_EXTERNAL_OPENWA === '1',
    );
    console.log(`WaBridge running on http://localhost:${config.port}`);
    if (externalEngine) {
      console.log(`  engine: external at ${config.engineUrl} (key ${config.engineKey ? 'set' : 'MISSING'})`);
    } else {
      console.log('  engine: embedded Baileys (pure-JS in-process WhatsApp Web engine)');
      import('./services/baileys.js')
        .then((m) => m.initializeSessions?.())
        .catch((e) => console.warn('Failed to auto-initialize Baileys sessions:', e.message));
    }
    console.log(`  engine → WaBridge events: ${config.engineCallbackUrl}/hooks/engine`);
    if (boot.migrated) console.log(`  upgraded: existing data is now workspace ${boot.migrated}`);
    console.log(`  super admin: ${boot.superAdmin ? boot.superAdmin.email : config.superAdmin.email ? 'NOT created (check SUPER_ADMIN_PASSWORD)' : 'first account to sign up'}`);
    audit('system.start', 'WaBridge started');
    startMonitor();
    startCampaignRunner();

    const keepAliveUrl = process.env.RENDER_EXTERNAL_URL || process.env.KEEP_ALIVE_URL;
    if (keepAliveUrl) {
      const pingTarget = keepAliveUrl.replace(/\/+$/, '') + '/healthz';
      console.log(`  keep-alive: auto-pinging ${pingTarget} every 10 minutes to prevent sleep`);
      setInterval(async () => {
        try {
          await fetch(pingTarget);
        } catch {}
      }, 10 * 60 * 1000).unref();
    }
  });
}

export default app;
