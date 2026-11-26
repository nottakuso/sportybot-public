const express = require('express');
const { randomUUID } = require('node:crypto');
const { BlockList, isIP } = require('node:net');

const SOURCE_LIMIT = 10;
const DIRECT_MEDIA = /\.(?:m3u8|mp4|webm|ogv)$/i;
const blockedAddresses = new BlockList();

for (const [address, prefix, family] of [
  ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'], ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6']
]) blockedAddresses.addSubnet(address, prefix, family);

function allowedHost(hostname, allowedHosts) {
  return allowedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`));
}

function ipv4FromIpv6(value) {
  const [left, right = ''] = value.split('::');
  const before = left ? left.split(':') : [];
  const after = right ? right.split(':') : [];
  const groups = (value.includes('::') ? [...before, ...Array(8 - before.length - after.length).fill('0'), ...after] : before)
    .map(group => Number.parseInt(group || '0', 16));
  if (groups.length !== 8 || groups.some(group => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  let high;
  let low;
  if (groups.slice(0, 5).every(group => group === 0) && [0, 0xffff].includes(groups[5])) [high, low] = groups.slice(6);
  else if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(group => group === 0)) [high, low] = groups.slice(6);
  else if (groups[0] === 0x2002) [high, low] = groups.slice(1, 3);
  else if (groups[0] === 0x2001 && groups[1] === 0) [high, low] = groups.slice(6).map(group => group ^ 0xffff);
  if (high === undefined) return null;
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function publicHostname(hostname) {
  const value = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!value || value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local')) return false;
  const family = isIP(value);
  if (!family) return true;
  const embedded = family === 6 && ipv4FromIpv6(value);
  if (embedded) return !blockedAddresses.check(embedded, 'ipv4');
  return !blockedAddresses.check(value, family === 4 ? 'ipv4' : 'ipv6');
}

function normalizeStreamUrl(value, allowedHosts) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !publicHostname(parsed.hostname)) return null;
  const kind = DIRECT_MEDIA.test(parsed.pathname) ? 'video' : allowedHost(parsed.hostname.toLowerCase(), allowedHosts) ? 'website' : null;
  return kind && { url: parsed.href, kind, hostname: parsed.hostname.toLowerCase() };
}

function createStreamPreferences(database, configuredHosts = process.env.STREAM_ALLOWED_HOSTS) {
  const allowedHosts = [...new Set((configuredHosts || 'youtube.com,youtu.be,twitch.tv').split(',')
    .map(host => host.trim().toLowerCase().replace(/^\.+|\.+$/g, '')).filter(host => /^[a-z0-9.-]+$/.test(host)))];
  database.exec(`CREATE TABLE IF NOT EXISTS stream_sources (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL,
    created_at INTEGER NOT NULL, UNIQUE(owner, url)
  ) STRICT`);
  const list = database.prepare(`SELECT id, title, url, kind, created_at AS createdAt FROM stream_sources
    WHERE owner = ? ORDER BY created_at DESC LIMIT ?`);
  const count = database.prepare('SELECT COUNT(*) AS total FROM stream_sources WHERE owner = ?');
  const insert = database.prepare('INSERT INTO stream_sources (id, owner, title, url, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const remove = database.prepare('DELETE FROM stream_sources WHERE owner = ? AND id = ?');
  const router = express.Router();
  const read = owner => list.all(owner, SOURCE_LIMIT);

  router.get('/', (req, res) => res.json({ allowedHosts, sources: read(req.phoneWorkspace.profileKey) }));
  router.post('/', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const source = normalizeStreamUrl(req.body?.url, allowedHosts);
    if (!title || title.length > 60 || /[\x00-\x1f\x7f]/u.test(title) || !source) {
      return res.status(400).json({ error: 'Enter a title and an approved HTTPS website or direct video URL.' });
    }
    const owner = req.phoneWorkspace.profileKey;
    if (count.get(owner).total >= SOURCE_LIMIT) return res.status(409).json({ error: 'You can save up to 10 stream sources.' });
    try {
      insert.run(randomUUID(), owner, title, source.url, source.kind, Date.now());
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(error.message)) {
        return res.status(409).json({ error: 'That stream URL is already saved.' });
      }
      throw error;
    }
    res.status(201).json({ sources: read(owner) });
  });
  router.delete('/:id', (req, res) => {
    if (!/^[a-f0-9-]{36}$/.test(req.params.id) || !remove.run(req.phoneWorkspace.profileKey, req.params.id).changes) {
      return res.status(404).json({ error: 'Saved stream not found.' });
    }
    res.json({ sources: read(req.phoneWorkspace.profileKey) });
  });
  router.use((error, _req, res, _next) => {
    console.warn('Stream source storage failed:', error.code);
    res.status(500).json({ error: 'Could not save or read stream sources. Try again.' });
  });
  return { router, allowedHosts };
}

module.exports = { createStreamPreferences, normalizeStreamUrl };
