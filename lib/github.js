// GitHub REST API client — no local git binary required.
// Uses Node's native https/net/tls so we can route through the system proxy and
// trust the Windows system CA store (Node's bundled CA list can't reach github on
// some machines, and undici fetch ignores the system proxy).

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const GITHUB_WEB = 'https://github.com';
const GITHUB_API = 'https://api.github.com';

// Read the Windows system proxy from the registry (Internet Settings), since the
// DSH host process does not inherit HTTPS_PROXY / HTTP_PROXY env vars.
function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v', 'ProxyServer',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const m = out.match(/ProxyServer\s+REG_SZ\s+(.+)/);
    if (!m) return null;
    const server = m[1].trim();
    // ProxyServer can be "http=host:port;https=host:port;socks=host:port" or a bare "host:port".
    const parts = server.split(';').map((s) => s.trim()).filter(Boolean);
    const httpsPart = parts.find((p) => p.startsWith('https=')) || parts.find((p) => p.startsWith('http='));
    const hostPort = httpsPart ? httpsPart.slice(httpsPart.indexOf('=') + 1) : parts[0];
    if (!hostPort) return null;
    const url = `http://${hostPort}`;
    return new URL(url);
  } catch {
    return null;
  }
}

function resolveProxy() {
  const env = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (env) { try { return new URL(env); } catch { return null; } }
  return readWindowsSystemProxy();
}

function loadCA() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pem = join(here, 'system-ca.pem');
  if (existsSync(pem)) return readFileSync(pem);
  return undefined;
}

const CA = loadCA();

/**
 * Perform an HTTP(S) request. When a proxy is configured, tunnel through it via
 * CONNECT for https. Returns { status, headers, text }.
 */
function request(method, url, { headers = {}, body } = {}) {
  const u = new URL(url);
  const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
  const reqHeaders = {
    'host': u.host,
    'user-agent': 'plugin-sync',
    'connection': 'close',
    ...headers,
  };
  if (payload != null) reqHeaders['content-length'] = payload.length;

  const proxy = resolveProxy();
  const useTls = u.protocol === 'https:';
  const port = u.port ? Number(u.port) : (useTls ? 443 : 80);

  return new Promise((resolve, reject) => {
    const rawSend = (socket) => {
      const path = u.pathname + u.search;
      const line = `${method} ${path} HTTP/1.1\r\n`;
      const headerBlock = Object.entries(reqHeaders)
        .filter(([, v]) => v != null)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n') + '\r\n\r\n';
      socket.write(line + headerBlock);
      if (payload) socket.write(payload);
    };

    // Incremental HTTP/1.1 response parser supporting both content-length and
    // transfer-encoding: chunked bodies (GitHub uses chunked).
    const readResponse = (socket) => {
      let buf = Buffer.alloc(0);
      let status = 0;
      let headers = {};
      let headerParsed = false;
      let body = Buffer.alloc(0);
      let chunked = false;
      let contentLength = null;

      // Chunked-decode state (only used when chunked === true).
      let chunkState = { mode: 'size', size: 0 };
      const bodyChunks = [];

      const tryDecodeChunked = () => {
        while (true) {
          if (chunkState.mode === 'size') {
            const idx = buf.indexOf('\r\n');
            if (idx < 0) return;
            const sizeLine = buf.slice(0, idx).toString();
            buf = buf.slice(idx + 2);
            const sizeHex = sizeLine.split(';')[0].trim();
            const size = parseInt(sizeHex, 16);
            if (Number.isNaN(size)) { reject(new Error(`bad chunk size: ${sizeLine}`)); return; }
            chunkState.size = size;
            chunkState.mode = size === 0 ? 'trailer' : 'data';
          } else if (chunkState.mode === 'data') {
            const need = chunkState.size;
            if (buf.length < need + 2) return;
            bodyChunks.push(buf.slice(0, need));
            buf = buf.slice(need + 2); // strip data + trailing CRLF
            chunkState.mode = 'size';
          } else { // trailer: 0-size chunk is followed by an empty trailer line "\r\n"
            if (buf.length < 2) return;
            buf = buf.slice(2);
            chunkState.mode = 'done';
          }
          if (chunkState.mode === 'done') {
            body = Buffer.concat(bodyChunks);
            socket.removeAllListeners('data');
            resolve({ status, headers, text: body.toString('utf8') });
            return;
          }
        }
      };

      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!headerParsed) {
          const headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const head = buf.slice(0, headerEnd).toString();
          const lines = head.split('\r\n');
          const statusLine = lines[0];
          status = Number(statusLine.split(' ')[1]) || 0;
          for (let i = 1; i < lines.length; i++) {
            const idx = lines[i].indexOf(':');
            if (idx > 0) headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
          }
          const te = (headers['transfer-encoding'] || '').toLowerCase();
          chunked = te.includes('chunked');
          contentLength = headers['content-length'] != null ? Number(headers['content-length']) : null;
          headerParsed = true;
          buf = buf.slice(headerEnd + 4);
          if (chunked) { tryDecodeChunked(); return; }
        }
        if (chunked) { tryDecodeChunked(); return; }
        // content-length (or connection-close) body handling.
        if (contentLength != null && buf.length >= contentLength) {
          body = buf.slice(0, contentLength);
          socket.removeAllListeners('data');
          resolve({ status, headers, text: body.toString('utf8') });
        }
      });
      socket.on('error', reject);
      socket.on('end', () => {
        if (!headerParsed) return;
        if (chunked) return; // resolved (or rejected) inside tryDecodeChunked
        if (contentLength == null) {
          // No content-length: body runs to connection close.
          resolve({ status, headers, text: buf.toString('utf8') });
        }
      });
    };

    if (useTls) {
      const startTls = (rawSocket, extra) => {
        const tlsSocket = tls.connect({
          socket: rawSocket,
          servername: u.hostname,
          ...(CA ? { ca: CA } : {}),
        }, () => {
          rawSend(tlsSocket);
          readResponse(tlsSocket);
        });
        tlsSocket.on('error', reject);
        if (extra && extra.length) tlsSocket.write(extra);
        return tlsSocket;
      };

      if (proxy) {
        const socket = net.connect(proxy.port, proxy.hostname, () => {
          socket.write(`CONNECT ${u.hostname}:${port} HTTP/1.1\r\nHost: ${u.hostname}:${port}\r\n\r\n`);
        });
        let buf = Buffer.alloc(0);
        let upgraded = false;
        socket.on('data', (d) => {
          if (upgraded) return;
          buf = Buffer.concat([buf, d]);
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = buf.slice(0, idx + 4).toString();
          const statusLine = head.split('\r\n')[0];
          if (!/ 200 /.test(statusLine)) {
            socket.destroy();
            reject(new Error(`proxy CONNECT failed: ${statusLine}`));
            return;
          }
          const rest = buf.slice(idx + 4);
          upgraded = true;
          socket.removeAllListeners('data');
          startTls(socket, rest);
        });
        socket.on('error', reject);
      } else {
        const socket = net.connect(port, u.hostname, () => startTls(socket));
        socket.on('error', reject);
      }
    } else {
      const lib = http;
      const req = lib.request({
        hostname: u.hostname,
        port,
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    }
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Perform an HTTP(S) request returning the raw body Buffer (binary-safe).
 * Same transport stack as request(), but the response body is never decoded
 * through UTF-8, so binary downloads (release tarballs etc.) stay intact.
 */
function requestBuffer(method, url, { headers = {}, body } = {}) {
  const u = new URL(url);
  const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
  const reqHeaders = {
    'host': u.host,
    'user-agent': 'plugin-sync',
    'connection': 'close',
    ...headers,
  };
  if (payload != null) reqHeaders['content-length'] = payload.length;

  const proxy = resolveProxy();
  const useTls = u.protocol === 'https:';
  const port = u.port ? Number(u.port) : (useTls ? 443 : 80);

  return new Promise((resolve, reject) => {
    const rawSend = (socket) => {
      const path = u.pathname + u.search;
      const line = `${method} ${path} HTTP/1.1\r\n`;
      const headerBlock = Object.entries(reqHeaders)
        .filter(([, v]) => v != null)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n') + '\r\n\r\n';
      socket.write(line + headerBlock);
      if (payload) socket.write(payload);
    };

    const readResponse = (socket) => {
      let buf = Buffer.alloc(0);
      let status = 0;
      let headers = {};
      let headerParsed = false;
      let body = Buffer.alloc(0);
      let chunked = false;
      let contentLength = null;
      let chunkState = { mode: 'size', size: 0 };
      const bodyChunks = [];

      const tryDecodeChunked = () => {
        while (true) {
          if (chunkState.mode === 'size') {
            const idx = buf.indexOf('\r\n');
            if (idx < 0) return;
            const sizeLine = buf.slice(0, idx).toString();
            buf = buf.slice(idx + 2);
            const sizeHex = sizeLine.split(';')[0].trim();
            const size = parseInt(sizeHex, 16);
            if (Number.isNaN(size)) { reject(new Error(`bad chunk size: ${sizeLine}`)); return; }
            chunkState.size = size;
            chunkState.mode = size === 0 ? 'trailer' : 'data';
          } else if (chunkState.mode === 'data') {
            const need = chunkState.size;
            if (buf.length < need + 2) return;
            bodyChunks.push(buf.slice(0, need));
            buf = buf.slice(need + 2);
            chunkState.mode = 'size';
          } else {
            if (buf.length < 2) return;
            buf = buf.slice(2);
            chunkState.mode = 'done';
          }
          if (chunkState.mode === 'done') {
            body = Buffer.concat(bodyChunks);
            socket.removeAllListeners('data');
            resolve({ status, headers, buffer: body });
            return;
          }
        }
      };

      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!headerParsed) {
          const headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const head = buf.slice(0, headerEnd).toString();
          const lines = head.split('\r\n');
          const statusLine = lines[0];
          status = Number(statusLine.split(' ')[1]) || 0;
          for (let i = 1; i < lines.length; i++) {
            const idx = lines[i].indexOf(':');
            if (idx > 0) headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
          }
          const te = (headers['transfer-encoding'] || '').toLowerCase();
          chunked = te.includes('chunked');
          contentLength = headers['content-length'] != null ? Number(headers['content-length']) : null;
          headerParsed = true;
          buf = buf.slice(headerEnd + 4);
          if (chunked) { tryDecodeChunked(); return; }
        }
        if (chunked) { tryDecodeChunked(); return; }
        if (contentLength != null && buf.length >= contentLength) {
          body = buf.slice(0, contentLength);
          socket.removeAllListeners('data');
          resolve({ status, headers, buffer: body });
        }
      });
      socket.on('error', reject);
      socket.on('end', () => {
        if (!headerParsed) return;
        if (chunked) return;
        if (contentLength == null) {
          resolve({ status, headers, buffer: buf });
        }
      });
    };

    if (useTls) {
      const startTls = (rawSocket, extra) => {
        const tlsSocket = tls.connect({
          socket: rawSocket,
          servername: u.hostname,
          ...(CA ? { ca: CA } : {}),
        }, () => {
          rawSend(tlsSocket);
          readResponse(tlsSocket);
        });
        tlsSocket.on('error', reject);
        if (extra && extra.length) tlsSocket.write(extra);
        return tlsSocket;
      };

      if (proxy) {
        const socket = net.connect(proxy.port, proxy.hostname, () => {
          socket.write(`CONNECT ${u.hostname}:${port} HTTP/1.1\r\nHost: ${u.hostname}:${port}\r\n\r\n`);
        });
        let buf = Buffer.alloc(0);
        let upgraded = false;
        socket.on('data', (d) => {
          if (upgraded) return;
          buf = Buffer.concat([buf, d]);
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = buf.slice(0, idx + 4).toString();
          const statusLine = head.split('\r\n')[0];
          if (!/ 200 /.test(statusLine)) {
            socket.destroy();
            reject(new Error(`proxy CONNECT failed: ${statusLine}`));
            return;
          }
          const rest = buf.slice(idx + 4);
          upgraded = true;
          socket.removeAllListeners('data');
          startTls(socket, rest);
        });
        socket.on('error', reject);
      } else {
        const socket = net.connect(port, u.hostname, () => startTls(socket));
        socket.on('error', reject);
      }
    } else {
      const lib = http;
      const req = lib.request({
        hostname: u.hostname,
        port,
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    }
  });
}

function authHeaders(token) {
  return {
    'accept': 'application/vnd.github+json',
    'authorization': `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  };
}

function parseRepo(repo) {
  let s = String(repo).trim();
  // Accept full URLs like https://github.com/owner/name (optionally with .git or trailing path).
  const urlMatch = s.match(/^https?:\/\/github\.com\/([^\/\s]+)\/([^\/\s#?]+?)(?:\.git)?\/?$/i);
  if (urlMatch) {
    return { owner: urlMatch[1], name: urlMatch[2] };
  }
  const m = s.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (!m) throw new Error(`Invalid repository "${repo}". Use owner/name.`);
  return { owner: m[1], name: m[2] };
}

function encodePath(path) {
  return String(path).split('/').map((s) => encodeURIComponent(s)).join('/');
}

/**
 * Start the OAuth Device Flow.
 */
export async function startDeviceFlow(clientId) {
  const res = await request('POST', `${GITHUB_WEB}/login/device/code`, {
    headers: { 'accept': 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, scope: 'repo' }),
  });
  const body = JSON.parse(res.text);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`device flow start failed: ${body.error_description || body.error || res.status}`);
  }
  return body;
}

/**
 * Poll the token endpoint until the user authorizes, expires, or declines.
 */
export async function pollForToken(clientId, deviceCode, intervalMs = 5000, onProgress) {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    const res = await request('POST', `${GITHUB_WEB}/login/oauth/access_token`, {
      headers: { 'accept': 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });
    const body = JSON.parse(res.text);
    if (body.access_token) { onProgress?.('done'); return body.access_token; }
    if (body.error === 'slow_down') { intervalMs = (body.interval ?? intervalMs) + 5000; }
    else if (body.error === 'authorization_pending') { /* keep polling */ }
    else if (body.error === 'expired_token') { onProgress?.('expired'); throw new Error('Device code expired. Please start login again.'); }
    else if (body.error === 'access_denied') { onProgress?.('expired'); throw new Error('Authorization was declined.'); }
    else if (body.error) { throw new Error(`device flow error: ${body.error_description || body.error}`); }
    onProgress?.('pending');
    await sleep(intervalMs);
  }
  throw new Error('Login timed out.');
}

/** Ensure the repository exists; create it if it doesn't. */
export async function ensureRepo(token, repo, { private: isPrivate = false } = {}) {
  const { owner, name } = parseRepo(repo);
  const get = await request('GET', `${GITHUB_API}/repos/${owner}/${name}`, { headers: authHeaders(token) });
  if (get.status >= 200 && get.status < 300) return { owner, name, created: false };
  if (get.status !== 404) {
    const b = JSON.parse(get.text || '{}');
    throw new Error(`repo check failed: ${b.message || get.status}`);
  }
  const create = await request('POST', `${GITHUB_API}/user/repos`, {
    headers: authHeaders(token),
    body: JSON.stringify({ name, private: isPrivate, auto_init: false }),
  });
  if (create.status !== 201 && create.status !== 422) {
    const b = JSON.parse(create.text || '{}');
    throw new Error(`repo create failed: ${b.message || create.status}`);
  }
  return { owner, name, created: create.status === 201 };
}

/** Read a file from the repo as UTF-8 text. Returns null when absent. */
export async function readFile(token, repo, path, branch = 'main') {
  const { owner, name } = parseRepo(repo);
  const res = await request('GET', `${GITHUB_API}/repos/${owner}/${name}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, {
    headers: authHeaders(token),
  });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) {
    const b = JSON.parse(res.text || '{}');
    throw new Error(`read ${path} failed: ${b.message || res.status}`);
  }
  const body = JSON.parse(res.text);
  if (body.encoding !== 'base64' || !body.content) throw new Error(`read ${path}: unexpected encoding`);
  return Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf8');
}

/** Write a file to the repo (create or update). Accepts UTF-8 text or a raw Buffer. */
export async function writeFile(token, repo, path, content, branch = 'main', message = 'sync: update manifest') {
  const { owner, name } = parseRepo(repo);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const payload = {
    message,
    content: buf.toString('base64'),
    branch,
  };
  const existing = await readFile(token, repo, path, branch).catch(() => null);
  if (existing !== null) {
    const sha = await fileSha(token, repo, path, branch);
    if (sha) payload.sha = sha;
  }
  const res = await request('PUT', `${GITHUB_API}/repos/${owner}/${name}/contents/${encodePath(path)}`, {
    headers: authHeaders(token),
    body: JSON.stringify(payload),
  });
  const b = JSON.parse(res.text || '{}');
  if (res.status < 200 || res.status >= 300) throw new Error(`write ${path} failed: ${b.message || res.status}`);
  return b;
}

async function fileSha(token, repo, path, branch) {
  const { owner, name } = parseRepo(repo);
  const res = await request('GET', `${GITHUB_API}/repos/${owner}/${name}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, {
    headers: authHeaders(token),
  });
  if (res.status < 200 || res.status >= 300) return null;
  const body = JSON.parse(res.text || '{}');
  return body.sha ?? null;
}

/**
 * Delete a file from the repo using the Git Data API (GET/POST/PATCH only).
 * Some proxies reject the DELETE method required by the contents API; this
 * creates a commit that removes the file and fast-forwards the branch.
 * Returns the new commit SHA, or null when the file is absent.
 */
export async function deleteFile(token, repo, path, branch = 'main', message = 'sync: delete file') {
  const { owner, name } = parseRepo(repo);
  const base = `${GITHUB_API}/repos/${owner}/${name}`;

  const json = async (method, url, body) => {
    const res = await request(method, url, {
      headers: authHeaders(token),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      let detail = '';
      try { detail = JSON.parse(res.text).message || ''; } catch { detail = res.text.slice(0, 200); }
      throw new Error(`${method} ${url.split('api.github.com')[1] || url} failed: ${res.status} ${detail}`);
    }
    return JSON.parse(res.text || '{}');
  };

  // Locate the file; if it is absent there is nothing to delete.
  const existing = await readFile(token, repo, path, branch);
  if (existing === null) return null;

  const ref = await json('GET', `${base}/git/ref/heads/${branch}`);
  const headSha = ref.object.sha;
  const commit = await json('GET', `${base}/git/commits/${headSha}`);

  // A new tree equal to the current one, minus the deleted path.
  const tree = await json('POST', `${base}/git/trees`, {
    base_tree: commit.tree.sha,
    tree: [{ path, mode: '100644', type: 'blob', sha: null }],
  });

  const newCommit = await json('POST', `${base}/git/commits`, {
    message,
    tree: tree.sha,
    parents: [headSha],
  });

  await json('PATCH', `${base}/git/refs/heads/${branch}`, {
    sha: newCommit.sha,
    force: false,
  });

  return newCommit.sha;
}

/** Get the authenticated user's login. */
export async function whoAmI(token) {
  const res = await request('GET', `${GITHUB_API}/user`, { headers: authHeaders(token) });
  if (res.status < 200 || res.status >= 300) {
    const b = JSON.parse(res.text || '{}');
    throw new Error(`auth check failed: ${b.message || res.status}`);
  }
  return JSON.parse(res.text).login;
}

export { request, requestBuffer, authHeaders, parseRepo, encodePath };
