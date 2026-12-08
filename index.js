// plugin-sync — Host half.
// One operation (push/pull/status/login) implemented once as a service, exposed to both
// the agent tool and the Client UI through the host webServer. Sync goes through the
// GitHub REST API (no local git binary required).

import { buildManifest } from './lib/manifest.js';
import * as gh from './lib/github.js';
import z from '@deepseek-ai/schemastery';

export const inject = ['credentials', 'configEditor', 'tools'];

export const Config = z.object({
  clientId: z.string().description('GitHub OAuth App Client ID (Device Flow).').default('Ov23liVKXv4qbiPX4tIz'),
  repo: z.string().description('GitHub repository as owner/name, e.g. someone/my-plugin-sync').default(''),
  branch: z.string().description('Branch to sync against').default('main'),
  scope: z.union(['third-party', 'all']).description('Which bundles push includes: only third-party plugins (bundles installed from a registry or Git spec) or all bundles including official ones').default('third-party'),
});

export function apply(ctx, config) {
  const { credentials } = ctx;

  // --- credential helpers (OAuth access token, stored via the credentials service) ---
  // CredentialKey must be "<scope>/<id>", each segment a lowercase hyphenated
  // identifier. Use "plugin-sync/github".
  const TOKEN_KEY = 'plugin-sync/github';

  async function readToken() {
    const rec = await credentials.readRecord(TOKEN_KEY);
    if (rec?.kind === 'api-key') return rec.key ?? null;
    return null;
  }

  async function saveToken(token) {
    await credentials.modifyRecord(TOKEN_KEY, () => ({ kind: 'api-key', key: token }));
  }

  async function clearToken() {
    await credentials.deleteRecord(TOKEN_KEY);
  }

  // Import an existing access token directly (used when the device flow was
  // completed out-of-band, e.g. by the agent). Writes through modifyRecord so
  // the in-memory snapshot and the on-disk document update together.
  async function importToken({ token } = {}) {
    if (!token || typeof token !== 'string') throw new Error('A non-empty token string is required.');
    await saveToken(token.trim());
    const loginName = await gh.whoAmI(token.trim()).catch(() => null);
    return { ok: true, login: loginName };
  }

  function repo() {
    return config.repo;
  }

  // Accept `owner/repo`, a full GitHub URL, or a git remote; always produce `owner/repo`.
  function normalizeRepo(value) {
    const v = String(value || '').trim();
    if (!v) return '';
    let m = v.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
    if (m) return `${m[1]}/${m[2]}`;
    m = v.match(/^(?:git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
    if (m) return `${m[1]}/${m[2]}`;
    return v.replace(/\.git$/, '');
  }

  // Persist the repository to the plugin config via the config editor. Restarts
  // this plugin so `config.repo` takes effect.
  async function saveRepo({ repo: value } = {}) {
    const normalized = normalizeRepo(value);
    if (!normalized) throw new Error('Repository is required, e.g. owner/repo.');
    const editor = ctx.get('configEditor');
    const entry = ctx.fiber?.entry;
    if (!editor || !entry) throw new Error('Configuration cannot be saved in this profile.');
    const saved = await editor.edit(entry, (current) => ({ ...current, repo: normalized }));
    return { ok: true, repo: saved?.repo ?? normalized };
  }

  function branch() {
    return config.branch || 'main';
  }

  function clientId() {
    return config.clientId;
  }

  // --- GitHub OAuth Device Flow login ---
  // Poll state is kept in module scope so the client can query progress.
  const deviceState = { active: false, deviceCode: null, userCode: null, verificationUri: null, interval: 5000, done: null, error: null };

  // Start the device flow and poll in the background. Returns immediately with the
  // user_code + verification_uri so the UI can display them while polling continues.
  async function login() {
    const cid = clientId();
    if (!cid) throw new Error('No GitHub OAuth Client ID configured. Set it in the plugin config.');
    if (deviceState.active) {
      // Already in progress — return the current pending codes.
      return {
        ok: false,
        active: true,
        userCode: deviceState.userCode,
        verificationUri: deviceState.verificationUri,
      };
    }

    const flow = await gh.startDeviceFlow(cid);
    deviceState.active = true;
    deviceState.deviceCode = flow.device_code;
    deviceState.userCode = flow.user_code;
    deviceState.verificationUri = flow.verification_uri || 'https://github.com/login/device';
    deviceState.interval = (flow.interval ?? 5) * 1000;
    deviceState.done = null;
    deviceState.error = null;

    // Poll in the background (do not block the HTTP response).
    (async () => {
      try {
        const accessToken = await gh.pollForToken(cid, flow.device_code, deviceState.interval, () => {});
        await saveToken(accessToken);
        const loginName = await gh.whoAmI(accessToken).catch(() => null);
        deviceState.done = loginName;
      } catch (e) {
        deviceState.error = String(e?.message || e);
      } finally {
        deviceState.active = false;
      }
    })();

    return {
      ok: true,
      active: true,
      userCode: deviceState.userCode,
      verificationUri: deviceState.verificationUri,
    };
  }

  function loginStatus() {
    if (deviceState.active) {
      return {
        active: true,
        userCode: deviceState.userCode,
        verificationUri: deviceState.verificationUri,
      };
    }
    // Flow finished: report success or failure so the client can stop polling.
    if (deviceState.done != null) {
      return { active: false, done: true, login: deviceState.done };
    }
    if (deviceState.error != null) {
      const err = deviceState.error;
      deviceState.error = null; // consume once
      return { active: false, done: false, error: err };
    }
    return { active: false };
  }

  // --- service methods ---
  async function push({ repo: repoOverride, scope: scopeOverride } = {}) {
    const targetRepo = normalizeRepo(repoOverride || repo());
    const token = await readToken();
    if (!targetRepo) throw new Error('No repository configured. Set owner/name in the plugin config.');
    if (!token) throw new Error('Not logged in to GitHub. Sign in first.');

    const scope = scopeOverride || config.scope;
    const bundles = await listBundleInfos();
    const filtered = scope === 'all' ? bundles : filterBundles(bundles);
    const manifest = buildManifest(filtered, [], scope);

    await gh.ensureRepo(token, targetRepo);
    await gh.writeFile(token, targetRepo, 'manifest.json', JSON.stringify(manifest, null, 2) + '\n', branch());

    return { ok: true, manifest, scope, excluded: bundles.length - filtered.length };
  }

  async function pull({ repo: repoOverride } = {}) {
    const targetRepo = normalizeRepo(repoOverride || repo());
    const token = await readToken();
    if (!targetRepo) throw new Error('No repository configured.');
    if (!token) throw new Error('Not logged in to GitHub. Sign in first.');

    const raw = await gh.readFile(token, targetRepo, 'manifest.json', branch());
    if (raw === null) throw new Error('No manifest.json in the repository. Push from another machine first.');

    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      throw new Error('manifest.json is not valid JSON.');
    }
    if (typeof manifest.scope !== 'string') throw new Error('manifest.json is in an unrecognized format.');
    if (!Array.isArray(manifest.bundles)) throw new Error('manifest.json is missing its bundle list.');

    const pluginManager = ctx.get('pluginManager');
    const results = [];
    for (const b of manifest.bundles || []) {
      const spec = typeof b.source === 'string' && b.source !== ''
        ? b.source
        : b.version ? `${b.name}@${b.version}` : b.name;
      try {
        await pluginManager.installBundle(spec);
        results.push({ name: b.name, status: 'installed' });
      } catch (e) {
        results.push({ name: b.name, status: 'failed', error: String(e?.message || e) });
      }
    }
    return { ok: true, results };
  }

  // --- background pull job (polled by the client) ---
  const PULL_BUNDLE_TIMEOUT_MS = 10 * 60 * 1000; // per-bundle install timeout (10 min)
  const pullState = { active: false, done: null, error: null, progress: [], total: 0 };

  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)),
    ]);
  }

  async function pullStart({ repo: repoOverride } = {}) {
    if (pullState.active) return { ok: false, active: true };
    pullState.active = true;
    pullState.done = null;
    pullState.error = null;
    pullState.progress = [];
    pullState.total = 0;

    (async () => {
      const pluginManager = ctx.get('pluginManager');
      const results = [];
      try {
        const targetRepo = normalizeRepo(repoOverride || repo());
        const token = await readToken();
        if (!targetRepo) throw new Error('No repository configured.');
        if (!token) throw new Error('Not logged in to GitHub. Sign in first.');

        const raw = await gh.readFile(token, targetRepo, 'manifest.json', branch());
        if (raw === null) throw new Error('No manifest.json in the repository. Push from another machine first.');

        let manifest;
        try { manifest = JSON.parse(raw); } catch { throw new Error('manifest.json is not valid JSON.'); }
        if (typeof manifest.scope !== 'string') throw new Error('manifest.json is in an unrecognized format.');
        if (!Array.isArray(manifest.bundles)) throw new Error('manifest.json is missing its bundle list.');

        const bundles = manifest.bundles || [];
        // Seed the full list up front so the UI can show every plugin and a
        // "current / total" counter before any install starts.
        pullState.total = bundles.length;
        pullState.progress = bundles.map((b) => ({ name: b.name, status: 'pending' }));

        for (let i = 0; i < bundles.length; i++) {
          const b = bundles[i];
          const spec = typeof b.source === 'string' && b.source !== ''
            ? b.source
            : b.version ? `${b.name}@${b.version}` : b.name;
          pullState.progress[i].status = 'installing';
          try {
            await withTimeout(pluginManager.installBundle(spec), PULL_BUNDLE_TIMEOUT_MS, `install ${b.name}`);
            results.push({ name: b.name, status: 'installed' });
            pullState.progress[i].status = 'installed';
          } catch (e) {
            const msg = String(e?.message || e);
            results.push({ name: b.name, status: 'failed', error: msg });
            pullState.progress[i].status = 'failed';
            pullState.progress[i].error = msg;
          }
        }
        pullState.done = { ok: true, results };
      } catch (e) {
        pullState.error = String(e?.message || e);
      } finally {
        pullState.active = false;
      }
    })();

    return { ok: true, active: true };
  }

  function pullStatus() {
    if (pullState.active) {
      return { active: true, total: pullState.total, progress: pullState.progress };
    }
    if (pullState.done != null) {
      return { active: false, done: true, results: pullState.done.results };
    }
    if (pullState.error != null) {
      const err = pullState.error;
      pullState.error = null; // consume once
      return { active: false, done: false, error: err, total: pullState.total, progress: pullState.progress };
    }
    return { active: false };
  }

  async function status() {
    const local = await listBundleInfos();
    const token = await readToken();
    let githubUser = null;
    if (token) githubUser = await gh.whoAmI(token).catch(() => null);
    return {
      local: local.map((b) => ({ name: b.name, version: b.version })),
      syncList: filterBundles(local).map((b) => ({ name: b.name, version: b.version })),
      scope: config.scope,
      loggedIn: !!githubUser,
      githubUser,
      repo: repo() || null,
      branch: branch(),
    };
  }

  async function listBundleInfos() {
    const pluginManager = ctx.get('pluginManager');
    const bundles = await pluginManager.listBundles();
    return bundles.map((b) => ({ name: b.name, version: b.version, official: b.official === true, source: b.source ?? null }));
  }

  /**
   * Keep only third-party plugins. DSH's pluginManager marks official bundles
   * with `official: true`; additionally, `@local/*` and `@deepseek-ai/dsh-*`
   * names are treated as non-third-party so the local development link of this
   * plugin itself never lands in the manifest.
   */
  function filterBundles(bundles) {
    return bundles.filter((b) => {
      if (b.official === true) return false;
      if (/^@local\//.test(b.name)) return false;
      if (b.name === 'dsh-plugin-sync-github') return false;
      if (/^@deepseek-ai\/dsh-/.test(b.name)) return false;
      return true;
    });
  }

  // Register the service under a stable key (used by the agent tool).
  ctx.provide('pluginSync', { push, pull, status, login, loginStatus, readToken, saveToken, clearToken, importToken, repo, branch, clientId, pullStart, pullStatus, saveRepo });

  // Read a size-capped JSON body from an HTTP request ({} when absent/GET).
  function readJsonBody(request) {
    return new Promise((resolve, reject) => {
      if (request.method !== 'POST' && request.method !== 'PUT') return resolve({});
      const chunks = [];
      let size = 0;
      request.on('data', (c) => {
        size += c.length;
        if (size > 1_000_000) { reject(new Error('request body too large')); request.destroy(); return; }
        chunks.push(c);
      });
      request.on('end', () => {
        if (chunks.length === 0) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('invalid JSON body')); }
      });
      request.on('error', reject);
    });
  }

  // Expose the operations to the Client UI through the host webServer.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer');
    const sendJson = (response, status, payload) => {
      response.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
      });
      response.end(JSON.stringify(payload));
    };

    const makeHandler = (fn, { body = true } = {}) => async (request, response) => {
      if (request.method !== 'POST' && request.method !== 'GET') {
        sendJson(response, 405, { error: 'method not allowed' });
        return;
      }
      try {
        const overrides = body ? await readJsonBody(request) : {};
        const result = await fn(overrides);
        sendJson(response, 200, result);
      } catch (e) {
        sendJson(response, 500, { error: String(e?.message || e) });
      }
    };

    const dispose = [];
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/push', handler: makeHandler(push) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/pull', handler: makeHandler(pullStart) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/pull-start', handler: makeHandler(pullStart) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/pull-status', handler: makeHandler(() => pullStatus(), { body: false }) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/status', handler: makeHandler(status) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/login', handler: makeHandler(login) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/login-status', handler: makeHandler(() => loginStatus(), { body: false }) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/import-token', handler: makeHandler(importToken) }));
    dispose.push(webServer.register({ kind: 'exact', path: '/plugin-sync/api/save-repo', handler: makeHandler(saveRepo) }));
    return () => dispose.forEach((d) => typeof d === 'function' && d());
  });

  // Register the agent tool.
  ctx.tools.register({
    name: 'plugin_sync',
    description: 'Synchronize this machine\'s installed DSH plugins with a GitHub repository via OAuth. login starts GitHub device-flow sign-in; push uploads a manifest of installed bundles (third-party plugins only unless scope is set to "all"); pull installs bundles listed in the repository manifest (never uninstalls); status lists local bundles, the bundles push would include, and auth state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['push', 'pull', 'status', 'login', 'save-repo'], description: 'Which operation to run. login starts the GitHub device flow; push uploads the manifest; pull installs plugins from the repository manifest; status lists what push would include; save-repo persists a repository to the plugin config.' },
        repo: { type: 'string', description: 'GitHub repository as owner/name (overrides config). For save-repo, the repository to persist.' },
        scope: { type: 'string', enum: ['third-party', 'all'], description: 'Optional override for this push: "third-party" uploads only third-party plugins (default), "all" uploads every installed bundle.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      }],
    },
    async execute({ action, repo: repoOverride, scope: scopeOverride }) {
      if (action === 'push') return push({ repo: repoOverride, scope: scopeOverride });
      if (action === 'pull') return pullStart({ repo: repoOverride });
      if (action === 'login') return login();
      if (action === 'save-repo') return saveRepo({ repo: repoOverride });
      return status();
    },
  });
}
