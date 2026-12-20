'use strict';

/**
 * CloudStream TV — LAN Companion Bridge Server (Termux / PC / NAS / Docker)
 *
 * Zero external dependencies (Node.js core modules only).
 * Listens on 0.0.0.0:8765 (configurable via PORT env var):
 *   - Mobile Web Admin UI:  http://localhost:8765/
 *   - TV Bridge Endpoint:   http://<PHONE-LAN-IP>:8765
 *
 * Features:
 *   1. Add/remove Addon manifest.json, M3U/M3U8 playlists, or JSON catalog repos from your phone browser
 *   2. Share local video folders on your phone/PC to Samsung AVPlay with HTTP 206 Range seeking
 *   3. Full CloudStream MainAPI JSON contract (/api/providers, /api/home, /api/search, /api/load, /api/links)
 *   4. Modern-TLS HTTP/HTTPS stream proxy (/proxy & /proxy/m3u8) injecting custom Referer/headers
 *   5. Private config stored locally in bridge/bridge-config.json (gitignored — never pushed to GitHub)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '8765', 10);
const HOST = process.env.HOST || '0.0.0.0';
const CONFIG_PATH = path.join(__dirname, 'bridge-config.json');
const MAX_REDIRECTS = 5;

const VIDEO_EXTS = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ts': 'video/mp2t',
  '.avi': 'video/x-msvideo'
};

const m3uCache = new Map();
const jsonCache = new Map();

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        repos: Array.isArray(parsed.repos) ? parsed.repos : [],
        localFolders: Array.isArray(parsed.localFolders) ? parsed.localFolders : []
      };
    }
  } catch (e) {
    console.warn('[Bridge] Failed reading config, using empty defaults:', e.message);
  }
  return { repos: [], localFolders: [] };
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function hashId(prefix, str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) & 0x7fffffff;
  }
  return prefix + '_' + h.toString(36);
}

function getLanIps() {
  const ips = [];
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const iface of nets[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          ips.push(iface.address);
        }
      }
    }
  } catch (e) {}
  return ips;
}

function getBaseOrigin(req) {
  const host = req.headers.host || ('127.0.0.1:' + PORT);
  return 'http://' + host;
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Bridge-Url');
}

function sendJson(res, status, data) {
  setCors(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function fetchUpstream(targetUrl, opts = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      reject(new Error('Too many redirects'));
      return;
    }
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (e) {
      reject(new Error('Invalid URL: ' + targetUrl));
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) CloudStreamTizenBridge/1.1'
    }, opts.headers || {});

    const req = client.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers
    }, res => {
      const code = res.statusCode || 200;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        fetchUpstream(nextUrl, opts, redirects + 1).then(resolve, reject);
        return;
      }
      resolve({ res, finalUrl: targetUrl });
    });

    req.setTimeout(20000, () => req.destroy(new Error('Upstream timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchText(targetUrl, headers = {}) {
  const { res, finalUrl } = await fetchUpstream(targetUrl, { headers });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  if ((res.statusCode || 200) >= 400) {
    throw new Error('HTTP ' + res.statusCode + ' from ' + targetUrl);
  }
  return { text, finalUrl, status: res.statusCode || 200 };
}

async function fetchJson(targetUrl) {
  const { text } = await fetchText(targetUrl);
  return JSON.parse(text);
}

// ---- M3U Parser ----
function parseM3u(text, repoId) {
  const lines = String(text || '').split(/\r?\n/);
  const entries = [];
  let current = null;
  const attr = (src, key) => {
    const m = new RegExp(key + '="([^"]*)"', 'i').exec(src);
    return m ? m[1] : '';
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const comma = line.lastIndexOf(',');
      const title = comma >= 0 ? line.slice(comma + 1).trim() : 'Stream';
      current = {
        index: entries.length,
        name: title || attr(line, 'tvg-name') || ('Item ' + (entries.length + 1)),
        group: attr(line, 'group-title') || 'Playlist',
        posterUrl: attr(line, 'tvg-logo') || '',
        headers: {},
        streamUrl: ''
      };
    } else if (line.startsWith('#EXTVLCOPT:') && current) {
      const opt = line.slice(11);
      if (opt.startsWith('http-referrer=')) current.headers['Referer'] = opt.slice(14).trim();
      if (opt.startsWith('http-user-agent=')) current.headers['User-Agent'] = opt.slice(16).trim();
    } else if (!line.startsWith('#')) {
      if (!current) {
        current = { index: entries.length, name: 'Stream ' + (entries.length + 1), group: 'Playlist', posterUrl: '', headers: {}, streamUrl: '' };
      }
      current.streamUrl = line;
      current.url = 'bridge-m3u://' + repoId + '/' + current.index;
      entries.push(current);
      current = null;
    }
  }
  return entries;
}

async function getM3uEntries(repo) {
  if (m3uCache.has(repo.id)) return m3uCache.get(repo.id);
  const { text } = await fetchText(repo.url);
  const parsed = parseM3u(text, repo.id);
  m3uCache.set(repo.id, parsed);
  return parsed;
}

// ---- Local Folder Scanner (Containment-checked) ----
function scanLocalFolder(folderEntry) {
  const root = path.resolve(folderEntry.path);
  const items = [];
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return items;

  function walk(dir, depth) {
    if (depth > 3 || items.length >= 250) return;
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = path.join(dir, name);
      let stat;
      try { stat = fs.statSync(full); } catch (e) { continue; }
      if (stat.isDirectory()) {
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (VIDEO_EXTS[ext]) {
          const rel = path.relative(root, full);
          items.push({
            name: path.basename(name, ext).replace(/[._]+/g, ' '),
            relPath: rel,
            sizeBytes: stat.size,
            ext,
            url: 'bridge-local://' + folderEntry.id + '/' + encodeURIComponent(rel)
          });
        }
      }
    }
  }
  walk(root, 0);
  return items;
}

function wrapProxyUrl(origin, targetUrl, headers, isM3u8) {
  const hdrs = headers || {};
  if (Object.keys(hdrs).length > 0 && isHttpUrl(targetUrl)) {
    const encoded = Buffer.from(JSON.stringify(hdrs), 'utf8').toString('base64');
    const route = (isM3u8 || targetUrl.includes('.m3u8')) ? '/proxy/m3u8' : '/proxy';
    return {
      url: origin + route + '?url=' + encodeURIComponent(targetUrl) + '&headers=' + encodeURIComponent(encoded),
      proxied: true
    };
  }
  return { url: targetUrl, proxied: false };
}

function rewriteM3u8(origin, content, baseUrl, encodedHeaders) {
  const makeUrl = (abs, nested) => {
    const route = nested ? '/proxy/m3u8' : '/proxy';
    return origin + route + '?url=' + encodeURIComponent(abs) + (encodedHeaders ? '&headers=' + encodeURIComponent(encodedHeaders) : '');
  };
  return content.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      if (t.includes('URI="')) {
        return line.replace(/URI="([^"]+)"/g, (_m, uriVal) => {
          const abs = new URL(uriVal, baseUrl).toString();
          return 'URI="' + makeUrl(abs, abs.includes('.m3u8')) + '"';
        });
      }
      return line;
    }
    const abs = new URL(t, baseUrl).toString();
    return makeUrl(abs, abs.includes('.m3u8'));
  }).join('\n');
}

// ---- Add Repo via Phone Admin UI ----
async function addRepo(rawUrl, customName) {
  let targetUrl = String(rawUrl || '').trim();
  if (targetUrl.startsWith('stremio://')) targetUrl = 'https://' + targetUrl.slice(10);
  if (!isHttpUrl(targetUrl)) throw new Error('URL must start with http://, https://, or stremio://');

  const { text } = await fetchText(targetUrl);
  const trimmed = text.trim();
  const host = new URL(targetUrl).hostname;
  let repo = null;

  if (trimmed.startsWith('#EXTM3U') || trimmed.includes('#EXTINF:')) {
    repo = {
      id: hashId('bm3u', targetUrl),
      kind: 'm3u',
      name: customName || (host + ' (M3U)'),
      url: targetUrl,
      lang: 'en',
      supportedTypes: ['Live', 'Movie'],
      addedAt: Date.now()
    };
    m3uCache.set(repo.id, parseM3u(trimmed, repo.id));
  } else {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed.catalogs) || Array.isArray(parsed.resources)) {
      repo = {
        id: hashId('baddon', targetUrl),
        kind: 'addon',
        name: customName || parsed.name || host,
        url: targetUrl,
        baseUrl: targetUrl.replace(/\/manifest\.json(\?.*)?$/i, '').replace(/\/+$/, ''),
        lang: 'en',
        catalogs: parsed.catalogs || [],
        resources: parsed.resources || [],
        supportedTypes: parsed.types || ['movie', 'series'],
        addedAt: Date.now()
      };
    } else if (Array.isArray(parsed.items) || Array.isArray(parsed.rows)) {
      repo = {
        id: hashId('bjson', targetUrl),
        kind: 'json',
        name: customName || parsed.name || (host + ' (JSON)'),
        url: targetUrl,
        lang: parsed.lang || 'en',
        supportedTypes: ['Movie', 'TvSeries'],
        addedAt: Date.now()
      };
      jsonCache.set(repo.id, parsed);
    } else {
      throw new Error('Unsupported JSON repo format (expected Addon manifest.json or items/rows catalog)');
    }
  }

  const cfg = loadConfig();
  const idx = cfg.repos.findIndex(r => r.id === repo.id);
  if (idx >= 0) cfg.repos[idx] = repo;
  else cfg.repos.push(repo);
  saveConfig(cfg);
  return repo;
}

// ---- Phone Web Admin Dashboard HTML ----
function renderDashboardHtml(req) {
  const ips = getLanIps();
  const lanHint = ips.length ? ('http://' + ips[0] + ':' + PORT) : ('http://<YOUR-PHONE-IP>:' + PORT);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>CloudStream TV — Phone LAN Bridge</title>
<style>
  body { font-family: -apple-system, Roboto, sans-serif; background: #0b0e14; color: #f1f5f9; margin: 0; padding: 18px; }
  .wrap { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 24px; margin: 0 0 6px; color: #60a5fa; }
  .sub { color: #94a3b8; font-size: 14px; margin-bottom: 18px; }
  .banner { background: #13223b; border: 1px solid #2563eb; border-radius: 12px; padding: 14px; margin-bottom: 18px; font-size: 14px; }
  .banner code { display: inline-block; background: #0b0e14; padding: 4px 8px; border-radius: 6px; color: #93c5fd; font-size: 15px; margin-top: 4px; }
  .card { background: #111827; border: 1px solid #1e293b; border-radius: 14px; padding: 16px; margin-bottom: 16px; }
  .card h2 { font-size: 18px; margin: 0 0 10px; }
  label { display: block; font-size: 13px; color: #cbd5e1; margin: 10px 0 4px; }
  input { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 10px; border: 1px solid #334155; background: #0b0e14; color: #fff; font-size: 15px; }
  button { margin-top: 10px; padding: 11px 16px; border-radius: 10px; border: none; background: #2563eb; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; }
  button.danger { background: #991b1b; padding: 7px 12px; font-size: 13px; margin-top: 0; }
  .row { display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-bottom: 1px solid #1e293b; }
  .row:last-child { border-bottom: none; }
  .meta { font-size: 12px; color: #94a3b8; word-break: break-all; }
  .status { margin-top: 8px; font-size: 13px; color: #93c5fd; }
</style>
</head>
<body>
<div class="wrap">
  <h1>CloudStream TV — LAN Bridge</h1>
  <div class="sub">Manage repos, addons, M3U playlists, and local phone videos from Chrome — no TV remote typing required.</div>
  <div class="banner">
    <strong>Enter this Bridge URL in CloudStream TV &rarr; Sources:</strong><br/>
    <code>${lanHint}</code>
  </div>

  <div class="card">
    <h2>1. Add Repo / Addon / M3U URL</h2>
    <label>URL (Addon manifest.json, .m3u/.m3u8 playlist, or JSON catalog)</label>
    <input id="repo-url" placeholder="https://example.com/manifest.json" />
    <label>Custom Label (optional)</label>
    <input id="repo-name" placeholder="Leave blank to auto-detect" />
    <button onclick="addRepo()">+ Add Repo</button>
    <div id="repo-msg" class="status"></div>
  </div>

  <div class="card">
    <h2>2. Share Local Phone Video Folder to TV</h2>
    <label>Folder Path (e.g. /sdcard/Movies or /sdcard/Download)</label>
    <input id="folder-path" placeholder="/sdcard/Movies" />
    <label>Display Name (optional)</label>
    <input id="folder-name" placeholder="Phone Movies" />
    <button onclick="addFolder()">+ Add Local Folder</button>
    <div id="folder-msg" class="status"></div>
  </div>

  <div class="card">
    <h2>Configured Sources</h2>
    <div id="list">Loading...</div>
  </div>
</div>
<script>
async function refresh() {
  const r = await fetch('/admin/config');
  const d = await r.json();
  const host = document.getElementById('list');
  host.innerHTML = '';
  const all = [
    ...(d.repos || []).map(x => ({ kind: x.kind.toUpperCase(), id: x.id, name: x.name, detail: x.url, bucket: 'repo' })),
    ...(d.localFolders || []).map(x => ({ kind: 'LOCAL', id: x.id, name: x.name, detail: x.path, bucket: 'folder' }))
  ];
  if (!all.length) {
    host.innerHTML = '<div class="meta">No custom repos or folders added yet.</div>';
    return;
  }
  for (const item of all) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = '<div><strong>[' + item.kind + '] ' + item.name + '</strong><div class="meta">' + item.detail + '</div></div>';
    const btn = document.createElement('button');
    btn.className = 'danger';
    btn.textContent = 'Remove';
    btn.onclick = async () => {
      await fetch('/admin/' + item.bucket + '/' + encodeURIComponent(item.id), { method: 'DELETE' });
      refresh();
    };
    row.appendChild(btn);
    host.appendChild(row);
  }
}
async function addRepo() {
  const msg = document.getElementById('repo-msg');
  msg.textContent = 'Fetching & verifying URL...';
  const r = await fetch('/admin/repos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: document.getElementById('repo-url').value, name: document.getElementById('repo-name').value })
  });
  const d = await r.json();
  if (!r.ok) { msg.textContent = 'Error: ' + (d.error || r.status); return; }
  msg.textContent = 'Added: ' + d.repo.name + ' (' + d.repo.kind.toUpperCase() + ')';
  document.getElementById('repo-url').value = '';
  document.getElementById('repo-name').value = '';
  refresh();
}
async function addFolder() {
  const msg = document.getElementById('folder-msg');
  const r = await fetch('/admin/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: document.getElementById('folder-path').value, name: document.getElementById('folder-name').value })
  });
  const d = await r.json();
  if (!r.ok) { msg.textContent = 'Error: ' + (d.error || r.status); return; }
  msg.textContent = 'Added folder: ' + d.folder.name + ' (' + d.count + ' video file(s) found)';
  document.getElementById('folder-path').value = '';
  document.getElementById('folder-name').value = '';
  refresh();
}
refresh();
</script>
</body>
</html>`;
}

// ---- Main Request Router ----
async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, 'http://127.0.0.1:' + PORT);
  const pathname = parsedUrl.pathname;
  const origin = getBaseOrigin(req);

  try {
    // 1. Mobile Web Admin Dashboard
    if (pathname === '/' && req.method === 'GET') {
      const html = renderDashboardHtml(req);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (pathname === '/health') {
      const cfg = loadConfig();
      sendJson(res, 200, {
        ok: true,
        service: 'cloudstream-lan-bridge',
        version: '1.1.0',
        nodeVersion: process.version,
        lanIps: getLanIps(),
        reposCount: cfg.repos.length,
        localFoldersCount: cfg.localFolders.length
      });
      return;
    }

    // 2. Admin Config APIs
    if (pathname === '/admin/config' && req.method === 'GET') {
      sendJson(res, 200, loadConfig());
      return;
    }

    if (pathname === '/admin/repos' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const repo = await addRepo(body.url, body.name);
      sendJson(res, 200, { ok: true, repo });
      return;
    }

    if (pathname.startsWith('/admin/repo/') && req.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/admin/repo/'.length));
      const cfg = loadConfig();
      cfg.repos = cfg.repos.filter(r => r.id !== id);
      saveConfig(cfg);
      m3uCache.delete(id);
      jsonCache.delete(id);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/admin/folders' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const resolved = path.resolve(String(body.path || '').trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        sendJson(res, 400, { error: 'Directory does not exist or is not accessible: ' + resolved });
        return;
      }
      const folder = {
        id: hashId('blocal', resolved),
        name: (body.name || path.basename(resolved) || 'Local Media').trim(),
        path: resolved
      };
      const cfg = loadConfig();
      const idx = cfg.localFolders.findIndex(f => f.id === folder.id);
      if (idx >= 0) cfg.localFolders[idx] = folder;
      else cfg.localFolders.push(folder);
      saveConfig(cfg);
      const count = scanLocalFolder(folder).length;
      sendJson(res, 200, { ok: true, folder, count });
      return;
    }

    if (pathname.startsWith('/admin/folder/') && req.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/admin/folder/'.length));
      const cfg = loadConfig();
      cfg.localFolders = cfg.localFolders.filter(f => f.id !== id);
      saveConfig(cfg);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 3. Local File Streaming with HTTP 206 Range Support (for Samsung AVPlay seeking)
    if (pathname === '/media/local') {
      const folderId = parsedUrl.searchParams.get('folder') || '';
      const relFile = parsedUrl.searchParams.get('file') || '';
      const cfg = loadConfig();
      const folder = cfg.localFolders.find(f => f.id === folderId);
      if (!folder) { sendJson(res, 404, { error: 'Folder not configured' }); return; }

      const root = path.resolve(folder.path);
      const target = path.resolve(root, relFile);
      if (!target.startsWith(root + path.sep) && target !== root) {
        sendJson(res, 403, { error: 'Path traversal rejected' });
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }
      const stat = fs.statSync(target);
      const ext = path.extname(target).toLowerCase();
      const mime = VIDEO_EXTS[ext] || 'application/octet-stream';
      const range = req.headers.range;
      setCors(res);

      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) { res.writeHead(416); res.end(); return; }
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
        if (start > end || start >= stat.size) { res.writeHead(416); res.end(); return; }
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': mime
        });
        fs.createReadStream(target, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': stat.size,
          'Content-Type': mime
        });
        fs.createReadStream(target).pipe(res);
      }
      return;
    }

    // 4. Stream & M3U8 Proxy (modern TLS via phone's Node runtime)
    if (pathname === '/proxy') {
      const targetUrl = parsedUrl.searchParams.get('url') || '';
      const hdrRaw = parsedUrl.searchParams.get('headers') || '';
      if (!isHttpUrl(targetUrl)) { sendJson(res, 400, { error: 'Invalid target url' }); return; }
      let hdrs = {};
      if (hdrRaw) {
        try { hdrs = JSON.parse(Buffer.from(hdrRaw, 'base64').toString('utf8')); } catch (e) {}
      }
      if (req.headers.range) hdrs['Range'] = req.headers.range;
      const { res: upRes } = await fetchUpstream(targetUrl, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: hdrs });
      setCors(res);
      const outHdrs = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
        if (upRes.headers[h]) outHdrs[h] = upRes.headers[h];
      }
      res.writeHead(upRes.statusCode || 200, outHdrs);
      if (req.method === 'HEAD') { upRes.resume(); res.end(); return; }
      upRes.pipe(res);
      req.on('close', () => upRes.destroy());
      return;
    }

    if (pathname === '/proxy/m3u8') {
      const targetUrl = parsedUrl.searchParams.get('url') || '';
      const hdrRaw = parsedUrl.searchParams.get('headers') || '';
      if (!isHttpUrl(targetUrl)) { sendJson(res, 400, { error: 'Invalid m3u8 url' }); return; }
      let hdrs = {};
      if (hdrRaw) {
        try { hdrs = JSON.parse(Buffer.from(hdrRaw, 'base64').toString('utf8')); } catch (e) {}
      }
      const { text, finalUrl } = await fetchText(targetUrl, hdrs);
      const rewritten = rewriteM3u8(origin, text, finalUrl || targetUrl, hdrRaw);
      setCors(res);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': Buffer.byteLength(rewritten)
      });
      res.end(rewritten);
      return;
    }

    // 5. CloudStream MainAPI Endpoints
    const cfg = loadConfig();

    if (pathname === '/api/providers') {
      const providers = [
        ...cfg.repos.map(r => ({
          id: r.id,
          name: r.name + ' [' + r.kind.toUpperCase() + ' • Bridge]',
          lang: r.lang || 'en',
          hasMainPage: true,
          supportedTypes: r.supportedTypes || ['Movie'],
          source: 'bridge'
        })),
        ...cfg.localFolders.map(f => ({
          id: f.id,
          name: f.name + ' [Phone Media]',
          lang: 'local',
          hasMainPage: true,
          supportedTypes: ['Movie'],
          source: 'bridge'
        }))
      ];
      sendJson(res, 200, { providers });
      return;
    }

    const providerId = parsedUrl.searchParams.get('provider') || '';
    const repo = cfg.repos.find(r => r.id === providerId);
    const localFolder = cfg.localFolders.find(f => f.id === providerId);

    if (pathname === '/api/home') {
      if (localFolder) {
        const files = scanLocalFolder(localFolder).map(it => ({
          name: it.name,
          url: it.url,
          apiName: localFolder.id,
          type: 'Movie',
          quality: it.ext.replace('.', '').toUpperCase(),
          plot: 'Local file on phone (' + (it.sizeBytes / (1024 * 1024)).toFixed(1) + ' MB)'
        }));
        sendJson(res, 200, {
          provider: localFolder.id,
          featured: files[0] || null,
          items: [{ name: localFolder.name + ' (' + files.length + ' videos)', list: files }]
        });
        return;
      }
      if (!repo) { sendJson(res, 404, { error: 'Provider not found on bridge: ' + providerId }); return; }

      if (repo.kind === 'm3u') {
        const entries = await getM3uEntries(repo);
        const byGroup = new Map();
        for (const e of entries) {
          if (!byGroup.has(e.group)) byGroup.set(e.group, []);
          const arr = byGroup.get(e.group);
          if (arr.length < 40) {
            arr.push({ name: e.name, url: e.url, apiName: repo.id, type: 'Live', posterUrl: e.posterUrl, quality: 'M3U' });
          }
        }
        const rows = Array.from(byGroup.entries()).slice(0, 14).map(([name, list]) => ({ name, list }));
        sendJson(res, 200, {
          provider: repo.id,
          featured: entries[0] ? { name: entries[0].name, url: entries[0].url, apiName: repo.id, type: 'Live', posterUrl: entries[0].posterUrl, plot: repo.name } : null,
          items: rows
        });
        return;
      }

      if (repo.kind === 'json') {
        const data = jsonCache.get(repo.id) || await fetchJson(repo.url);
        jsonCache.set(repo.id, data);
        const rawRows = Array.isArray(data.rows) ? data.rows : [{ name: data.name || repo.name, list: data.items || [] }];
        let featured = null;
        const rows = rawRows.map((r, ri) => ({
          name: r.name || 'Catalog',
          list: (r.list || []).map((it, ji) => {
            const sr = {
              name: it.name || it.title || 'Untitled',
              url: 'bridge-json://' + repo.id + '/' + encodeURIComponent(it.id || it.url || (ri + '_' + ji)),
              apiName: repo.id,
              type: it.type || 'Movie',
              year: it.year || '',
              posterUrl: it.posterUrl || it.poster || '',
              backdropUrl: it.backdropUrl || it.background || '',
              plot: it.plot || it.description || '',
              quality: it.quality || 'HD'
            };
            if (!featured) featured = sr;
            return sr;
          })
        }));
        sendJson(res, 200, { provider: repo.id, featured, items: rows });
        return;
      }

      if (repo.kind === 'addon') {
        const cats = (repo.catalogs || []).filter(c => !(c.extra || []).some(e => e.isRequired)).slice(0, 4);
        const rows = [];
        let featured = null;
        for (const c of cats) {
          try {
            const catData = await fetchJson(repo.baseUrl + '/catalog/' + encodeURIComponent(c.type) + '/' + encodeURIComponent(c.id) + '.json');
            const list = (catData.metas || []).slice(0, 30).map(m => ({
              name: m.name || m.id,
              url: 'bridge-addon://' + repo.id + '/' + encodeURIComponent(m.type || c.type) + '/' + encodeURIComponent(m.id),
              apiName: repo.id,
              type: (m.type || c.type) === 'series' ? 'TvSeries' : 'Movie',
              year: m.releaseInfo || m.year || '',
              posterUrl: m.poster || '',
              backdropUrl: m.background || m.poster || '',
              plot: m.description || '',
              rating: m.imdbRating || ''
            }));
            if (list.length) {
              if (!featured) featured = list[0];
              rows.push({ name: (c.name || c.id) + ' (' + c.type + ')', list });
            }
          } catch (e) {}
        }
        sendJson(res, 200, { provider: repo.id, featured, items: rows });
        return;
      }
    }

    if (pathname === '/api/search') {
      const q = (parsedUrl.searchParams.get('q') || '').trim();
      const ql = q.toLowerCase();
      if (localFolder) {
        const results = scanLocalFolder(localFolder)
          .filter(it => !ql || it.name.toLowerCase().includes(ql))
          .map(it => ({ name: it.name, url: it.url, apiName: localFolder.id, type: 'Movie', quality: it.ext.replace('.', '').toUpperCase() }));
        sendJson(res, 200, { query: q, results });
        return;
      }
      if (!repo) { sendJson(res, 404, { error: 'Provider not found' }); return; }

      if (repo.kind === 'm3u') {
        const entries = await getM3uEntries(repo);
        const results = entries
          .filter(e => !ql || e.name.toLowerCase().includes(ql) || e.group.toLowerCase().includes(ql))
          .slice(0, 60)
          .map(e => ({ name: e.name, url: e.url, apiName: repo.id, type: 'Live', posterUrl: e.posterUrl, quality: e.group }));
        sendJson(res, 200, { query: q, results });
        return;
      }
      if (repo.kind === 'addon') {
        const searchable = (repo.catalogs || []).filter(c =>
          (c.extra || []).some(e => e.name === 'search') || (c.extraSupported || []).includes('search')
        ).slice(0, 2);
        const results = [];
        for (const c of searchable) {
          try {
            const d = await fetchJson(repo.baseUrl + '/catalog/' + encodeURIComponent(c.type) + '/' + encodeURIComponent(c.id) + '/search=' + encodeURIComponent(q) + '.json');
            for (const m of (d.metas || [])) {
              results.push({
                name: m.name || m.id,
                url: 'bridge-addon://' + repo.id + '/' + encodeURIComponent(m.type || c.type) + '/' + encodeURIComponent(m.id),
                apiName: repo.id,
                type: (m.type || c.type) === 'series' ? 'TvSeries' : 'Movie',
                year: m.releaseInfo || '',
                posterUrl: m.poster || '',
                backdropUrl: m.background || m.poster || ''
              });
            }
          } catch (e) {}
        }
        sendJson(res, 200, { query: q, results });
        return;
      }
      if (repo.kind === 'json') {
        const data = jsonCache.get(repo.id) || await fetchJson(repo.url);
        jsonCache.set(repo.id, data);
        const rawRows = Array.isArray(data.rows) ? data.rows : [{ list: data.items || [] }];
        const results = [];
        rawRows.forEach((r, ri) => {
          (r.list || []).forEach((it, ji) => {
            const title = it.name || it.title || '';
            if (!ql || title.toLowerCase().includes(ql)) {
              results.push({
                name: title,
                url: 'bridge-json://' + repo.id + '/' + encodeURIComponent(it.id || it.url || (ri + '_' + ji)),
                apiName: repo.id,
                type: it.type || 'Movie',
                posterUrl: it.posterUrl || it.poster || '',
                quality: it.quality || 'HD'
              });
            }
          });
        });
        sendJson(res, 200, { query: q, results });
        return;
      }
      sendJson(res, 200, { query: q, results: [] });
      return;
    }

    if (pathname === '/api/load') {
      const itemUrl = parsedUrl.searchParams.get('url') || '';
      if (localFolder && itemUrl.startsWith('bridge-local://')) {
        const rel = decodeURIComponent(itemUrl.slice(('bridge-local://' + localFolder.id + '/').length));
        sendJson(res, 200, {
          name: path.basename(rel, path.extname(rel)).replace(/[._]+/g, ' '),
          url: itemUrl,
          dataUrl: itemUrl,
          apiName: localFolder.id,
          type: 'Movie',
          plot: 'Streaming directly from your phone via LAN Companion Bridge:\n' + rel,
          tags: ['Phone Media', path.extname(rel).replace('.', '').toUpperCase()],
          episodes: null
        });
        return;
      }
      if (!repo) { sendJson(res, 404, { error: 'Provider not found' }); return; }

      if (repo.kind === 'm3u') {
        const entries = await getM3uEntries(repo);
        const idx = parseInt(itemUrl.split('/').pop(), 10);
        const entry = entries[idx];
        if (!entry) { sendJson(res, 404, { error: 'M3U entry not found' }); return; }
        sendJson(res, 200, {
          name: entry.name, url: entry.url, dataUrl: entry.url, apiName: repo.id,
          type: 'Live', posterUrl: entry.posterUrl, backdropUrl: entry.posterUrl,
          plot: 'Group: ' + entry.group, tags: [entry.group, 'M3U'], episodes: null
        });
        return;
      }

      if (repo.kind === 'json') {
        const data = jsonCache.get(repo.id) || await fetchJson(repo.url);
        jsonCache.set(repo.id, data);
        const key = decodeURIComponent(itemUrl.split('/').pop() || '');
        const rawRows = Array.isArray(data.rows) ? data.rows : [{ list: data.items || [] }];
        let found = null;
        rawRows.forEach((r, ri) => {
          (r.list || []).forEach((it, ji) => {
            if (!found && String(it.id || it.url || (ri + '_' + ji)) === key) found = it;
          });
        });
        if (!found) { sendJson(res, 404, { error: 'JSON item not found' }); return; }
        sendJson(res, 200, {
          name: found.name || found.title, url: itemUrl, dataUrl: itemUrl, apiName: repo.id,
          type: found.type || 'Movie', year: found.year || '', posterUrl: found.posterUrl || found.poster || '',
          backdropUrl: found.backdropUrl || found.background || '', plot: found.plot || found.description || '',
          tags: found.tags || [], episodes: found.episodes || null
        });
        return;
      }

      if (repo.kind === 'addon') {
        const parts = itemUrl.replace('bridge-addon://' + repo.id + '/', '').split('/');
        const mType = decodeURIComponent(parts[0] || 'movie');
        const mId = decodeURIComponent(parts.slice(1).join('/'));
        let meta = { id: mId, type: mType, name: mId };
        try {
          const d = await fetchJson(repo.baseUrl + '/meta/' + encodeURIComponent(mType) + '/' + encodeURIComponent(mId) + '.json');
          if (d && d.meta) meta = d.meta;
        } catch (e) {}
        const episodes = Array.isArray(meta.videos) && meta.videos.length ? meta.videos.map((v, i) => ({
          name: v.title || v.name || ('Episode ' + (v.episode || (i + 1))),
          season: v.season || 1,
          episode: v.episode || (i + 1),
          description: v.overview || v.description || '',
          posterUrl: v.thumbnail || meta.poster || '',
          data: 'bridge-addon-stream://' + repo.id + '/' + encodeURIComponent(mType) + '/' + encodeURIComponent(v.id)
        })) : null;
        sendJson(res, 200, {
          name: meta.name || mId,
          url: itemUrl,
          dataUrl: 'bridge-addon-stream://' + repo.id + '/' + encodeURIComponent(mType) + '/' + encodeURIComponent(mId),
          apiName: repo.id,
          type: mType === 'series' ? 'TvSeries' : 'Movie',
          year: meta.releaseInfo || meta.year || '',
          rating: meta.imdbRating || '',
          posterUrl: meta.poster || '',
          backdropUrl: meta.background || meta.poster || '',
          plot: meta.description || '',
          tags: meta.genres || [mType],
          episodes
        });
        return;
      }
    }

    if (pathname === '/api/links' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const dataUrl = body.data || body.url || '';

      if (localFolder && dataUrl.startsWith('bridge-local://')) {
        const rel = decodeURIComponent(dataUrl.slice(('bridge-local://' + localFolder.id + '/').length));
        const mediaUrl = origin + '/media/local?folder=' + encodeURIComponent(localFolder.id) + '&file=' + encodeURIComponent(rel);
        sendJson(res, 200, {
          links: [{ name: 'Direct LAN Stream (' + path.basename(rel) + ')', source: localFolder.name, url: mediaUrl, directUrl: mediaUrl, headers: {}, quality: 1080, type: 'VIDEO' }],
          subtitles: []
        });
        return;
      }
      if (!repo) { sendJson(res, 404, { error: 'Provider not found' }); return; }

      if (repo.kind === 'm3u') {
        const entries = await getM3uEntries(repo);
        const idx = parseInt(dataUrl.split('/').pop(), 10);
        const entry = entries[idx];
        if (!entry) { sendJson(res, 404, { error: 'M3U entry not found' }); return; }
        const isHls = entry.streamUrl.includes('.m3u8');
        const w = wrapProxyUrl(origin, entry.streamUrl, entry.headers, isHls);
        sendJson(res, 200, {
          links: [{ name: entry.name, source: repo.name, url: w.url, directUrl: entry.streamUrl, headers: entry.headers, proxied: w.proxied, quality: 1080, type: isHls ? 'M3U8' : 'VIDEO' }],
          subtitles: []
        });
        return;
      }

      if (repo.kind === 'json') {
        const data = jsonCache.get(repo.id) || await fetchJson(repo.url);
        jsonCache.set(repo.id, data);
        const key = decodeURIComponent(dataUrl.split('/').pop() || '');
        const rawRows = Array.isArray(data.rows) ? data.rows : [{ list: data.items || [] }];
        let found = null;
        rawRows.forEach((r, ri) => {
          (r.list || []).forEach((it, ji) => {
            if (!found && String(it.id || it.url || (ri + '_' + ji)) === key) found = it;
          });
        });
        if (!found) { sendJson(res, 404, { error: 'JSON item not found' }); return; }
        const rawLinks = found.links || (found.streamUrl ? [{ name: found.name, url: found.streamUrl }] : []);
        const links = rawLinks.map((rl, idx) => {
          const hdrs = Object.assign({}, rl.headers || {});
          if (rl.referer && !hdrs['Referer']) hdrs['Referer'] = rl.referer;
          const isHls = rl.type === 'M3U8' || String(rl.url || '').includes('.m3u8');
          const w = wrapProxyUrl(origin, rl.url, hdrs, isHls);
          return {
            name: rl.name || ('Stream ' + (idx + 1)), source: repo.name,
            url: w.url, directUrl: rl.url, headers: hdrs, proxied: w.proxied,
            quality: rl.quality || 0, type: isHls ? 'M3U8' : 'VIDEO'
          };
        });
        sendJson(res, 200, { links, subtitles: found.subtitles || [] });
        return;
      }

      if (repo.kind === 'addon') {
        const cleaned = dataUrl.replace('bridge-addon-stream://' + repo.id + '/', '').replace('bridge-addon://' + repo.id + '/', '');
        const parts = cleaned.split('/');
        const sType = decodeURIComponent(parts[0] || 'movie');
        const sId = decodeURIComponent(parts.slice(1).join('/'));
        const d = await fetchJson(repo.baseUrl + '/stream/' + encodeURIComponent(sType) + '/' + encodeURIComponent(sId) + '.json');
        const links = [];
        const subtitles = [];
        for (const st of (d.streams || [])) {
          if (!st.url) continue;
          const reqHdrs = (st.behaviorHints && st.behaviorHints.proxyHeaders && st.behaviorHints.proxyHeaders.request) || {};
          const isHls = st.url.includes('.m3u8');
          const w = wrapProxyUrl(origin, st.url, reqHdrs, isHls);
          links.push({
            name: (st.name ? st.name + ' — ' : '') + (st.title || st.description || 'Stream').replace(/\n/g, ' '),
            source: repo.name,
            url: w.url,
            directUrl: st.url,
            headers: reqHdrs,
            proxied: w.proxied,
            quality: 0,
            type: isHls ? 'M3U8' : 'VIDEO'
          });
          for (const sb of (st.subtitles || [])) {
            if (sb.url) subtitles.push({ lang: sb.lang || 'Subtitle', url: sb.url });
          }
        }
        sendJson(res, 200, { links, subtitles });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found: ' + pathname });
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Bridge internal error' });
  }
}

const server = http.createServer(handleRequest);
server.listen(PORT, HOST, () => {
  const ips = getLanIps();
  console.log('[CloudStream LAN Bridge] Listening on http://' + HOST + ':' + PORT);
  console.log('[CloudStream LAN Bridge] Phone Admin UI: http://127.0.0.1:' + PORT + '/');
  if (ips.length) {
    console.log('[CloudStream LAN Bridge] Enter on Samsung TV -> Sources: http://' + ips[0] + ':' + PORT);
  }
});
