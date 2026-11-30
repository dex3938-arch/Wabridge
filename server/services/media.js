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

// Saves base64 media in the current workspace and returns the dashboard URL ("/media/<file>").
export function saveBase64(base64, mimetype = 'application/octet-stream', filename = '') {
  if (!base64) return null;
  const clean = String(base64).replace(/^data:[^;]+;base64,/, '');
  const mime = String(mimetype).split(';')[0].trim();
  const fromName = path.extname(filename || '').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
  const ext = EXT[mime] || fromName || 'bin';
  const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(mediaDir(), name), Buffer.from(clean, 'base64'));
  return `/media/${name}`;
}

// GET /media/<file> for signed-in users, served from their own workspace's folder only.
const servers = new Map();
export function serveMedia(req, res, next) {
  const dir = mediaDir(req.wsId);
  let handler = servers.get(dir);
  if (!handler) {
    handler = express.static(dir, { maxAge: '7d', fallthrough: false });
    servers.set(dir, handler);
  }
  handler(req, res, next);
}
