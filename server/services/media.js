import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { DATA_DIR } from '../config.js';
import { currentWorkspaceId } from '../context.js';
import { getWorkspace } from '../platform.js';

// Each workspace keeps its chat media next to its database. A workspace upgraded from before
// workspaces existed keeps using data/media.
export function mediaDir(wsId = currentWorkspaceId()) {
  const ws = getWorkspace(wsId);
  const dir = !ws || ws.db_file === 'wabridge.sqlite' ? path.join(DATA_DIR, 'media') : path.join(DATA_DIR, 'workspaces', `ws-${ws.id}-media`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
};

const SAFE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'webm', 'ogg', 'mp3', 'm4a', 'pdf', 'txt', 'csv', 'doc', 'docx', 'xls', 'xlsx', 'zip']);

// Saves base64 media in the current workspace and returns the dashboard URL ("/media/<file>").
export function saveBase64(base64, mimetype = 'application/octet-stream', filename = '') {
  if (!base64) return null;
  const clean = String(base64).replace(/^data:[^;]+;base64,/, '');
  const mime = String(mimetype).split(';')[0].trim().toLowerCase();
  const fromName = path.extname(filename || '').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
  const ext = EXT[mime] || (SAFE_EXTS.has(fromName) ? fromName : '') || 'bin';
  const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(mediaDir(), name), Buffer.from(clean, 'base64'));
  return `/media/${name}`;
}

const INLINE_MEDIA_RE = /\.(jpe?g|png|webp|gif|mp4|webm|ogg|mp3|m4a)$/i;

// GET /media/<file> for signed-in users, served from their own workspace's folder only.
const servers = new Map();
export function serveMedia(req, res, next) {
  const dir = mediaDir(req.wsId);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!INLINE_MEDIA_RE.test(req.path || '')) {
    res.setHeader('Content-Disposition', 'attachment');
  }
  let handler = servers.get(dir);
  if (!handler) {
    handler = express.static(dir, { maxAge: '7d', fallthrough: false });
    servers.set(dir, handler);
  }
  handler(req, res, next);
}
