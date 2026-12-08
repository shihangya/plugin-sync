window.__ModuleLoader__.load({
  id: 'dsh-plugin-sync-github',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'plugin-sync';
    const PANEL_ID = 'plugin-sync';
    const PANEL_ORDER = 2;

    const api = (path) => {
      const relative = path.replace(/^\/+/, '');
      if (typeof document === 'undefined') return `/${relative}`;
      return new URL(relative, document.baseURI).pathname;
    };

    async function post(path, body) {
      const res = await fetch(api(path), {
        method: 'POST',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function RailIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M21 12a9 9 0 1 1-3-6.7' }),
        h('path', { d: 'M21 3v6h-6' }),
      );
    }

    const btn = (label, onClick, { disabled, primary } = {}) => h('button', {
      disabled,
      onClick,
      style: {
        padding: '6px 14px',
        border: '1px solid var(--dsw-alias-border, #d0d5dd)',
        background: primary ? 'var(--dsw-alias-primary, #2563eb)' : 'transparent',
        color: primary ? '#fff' : 'var(--dsw-alias-text, inherit)',
        borderRadius: 6,
        cursor: disabled ? 'not-allowed' : 'pointer',
        fontSize: 13,
        opacity: disabled ? 0.5 : 1,
      },
    }, label);

    function Panel({ t }) {
      const [busy, setBusy] = React.useState(null);
      const [message, setMessage] = React.useState('');
      const [isError, setIsError] = React.useState(false);
      const [repo, setRepo] = React.useState('');
      const [auth, setAuth] = React.useState({ loggedIn: false, githubUser: null, repo: null, branch: null });
      const [scope, setScope] = React.useState('third-party');
      const [device, setDevice] = React.useState(null); // { userCode, verificationUri } while pending
      const [pull, setPull] = React.useState(null); // { total, progress: [{name,status,error}] } while pull running

      async function refreshStatus() {
        try {
          const s = await post('/plugin-sync/api/status');
          setAuth({ loggedIn: !!s.loggedIn, githubUser: s.githubUser, repo: s.repo, branch: s.branch });
          if (!repo && s.repo) setRepo(s.repo);
          if (s.scope) setScope(s.scope);
        } catch { /* ignore background refresh errors */ }
      }

      React.useEffect(() => { refreshStatus(); }, []);

      // Poll login status while a device flow is pending.
      React.useEffect(() => {
        if (!device) return;
        const timer = setInterval(async () => {
          try {
            const ls = await post('/plugin-sync/api/login-status');
            if (!ls.active) {
              clearInterval(timer);
              setDevice(null);
              setBusy(null);
              await refreshStatus();
              if (ls.error) {
                setMessage(ls.error);
                setIsError(true);
              } else {
                setMessage(t('loginDone'));
                setIsError(false);
              }
            }
          } catch { /* keep polling */ }
        }, 1500);
        return () => clearInterval(timer);
      }, [device]);

      // Poll pull status while a pull job is running.
      React.useEffect(() => {
        if (!pull) return;
        const timer = setInterval(async () => {
          try {
            const ps = await post('/plugin-sync/api/pull-status');
            if (!ps.active) {
              clearInterval(timer);
              setPull(null);
              setBusy(null);
              await refreshStatus();
              if (ps.error) {
                setMessage(ps.error);
                setIsError(true);
              } else if (ps.done) {
                const results = ps.results || [];
                const okCount = results.filter((r) => r.status === 'installed').length;
                const failCount = results.length - okCount;
                const summary = `${t('pullDone')} ${t('pullSummary').replace('{ok}', okCount).replace('{fail}', failCount)}`;
                const detail = results.map((r) => `${r.status === 'installed' ? '✓' : '✗'} ${r.name}${r.error ? ` — ${r.error}` : ''}`).join('\n');
                setMessage(detail ? `${summary}\n${detail}` : summary);
                setIsError(failCount > 0);
              }
            } else if (ps.progress) {
              setPull({ total: ps.total, progress: ps.progress });
            }
          } catch { /* keep polling */ }
        }, 1000);
        return () => clearInterval(timer);
      }, [pull]);

      async function run(action, payload) {
        setBusy(action);
        setMessage('');
        setIsError(false);
        try {
          const body = await post(`/plugin-sync/api/${action}`, payload);
          if (action === 'login') {
            // Device flow started: show the user code + verification URL and auto-open it.
            const ls = await post('/plugin-sync/api/login-status');
            if (ls.active) {
              setDevice({ userCode: ls.userCode, verificationUri: ls.verificationUri });
              try { window.open(ls.verificationUri, '_blank', 'noopener'); } catch { /* popup blocked */ }
            } else {
              setMessage(JSON.stringify(body, null, 2));
              setBusy(null);
            }
          } else if (action === 'save-repo') {
            // Config saved; the plugin restarts. Show success and refresh shortly.
            setRepo(body.repo || repo);
            setMessage(`${t('repoSaved')} ${body.repo || ''}`);
            setBusy(null);
            const timer = setInterval(async () => {
              try {
                const s = await post('/plugin-sync/api/status');
                if (s.repo) {
                  clearInterval(timer);
                  setAuth({ loggedIn: !!s.loggedIn, githubUser: s.githubUser, repo: s.repo, branch: s.branch });
                  setMessage(`${t('repoSaved')} ${s.repo}`);
                }
              } catch { /* keep polling */ }
            }, 1000);
            setTimeout(() => clearInterval(timer), 30000);
          } else if (action === 'status') {
            setAuth({ loggedIn: !!body.loggedIn, githubUser: body.githubUser, repo: body.repo, branch: body.branch });
            if (body.scope) setScope(body.scope);
            const list = body.syncList || [];
            const shown = list.map((b) => `• ${b.name} @ ${b.version || '?'}`).join('\n');
            setMessage(`${t('syncScope').replace('{count}', list.length)}${shown ? `\n\n${t('willSync')}\n${shown}` : ''}`);
          } else if (action === 'push') {
            const excluded = typeof body.excluded === 'number' ? body.excluded : 0;
            setMessage(`${t('pushDone')}${excluded > 0 ? ` ${t('pushExcluded').replace('{count}', excluded)}` : ''}`);
          } else if (action === 'pull') {
            // Pull is now a background job; start it and poll pull-status.
            const ps = await post('/plugin-sync/api/pull-status');
            if (ps.active) {
              setPull({ total: ps.total || 0, progress: ps.progress || [] });
            } else {
              setMessage(t('pullDone'));
              setBusy(null);
            }
          } else {
            setMessage(JSON.stringify(body, null, 2));
          }
        } catch (e) {
          setIsError(true);
          setMessage(String(e?.message || e));
        } finally {
          if (action !== 'login' && action !== 'pull') setBusy(null);
        }
      }

      const field = { padding: '6px 10px', border: '1px solid var(--dsw-alias-border, #d0d5dd)', borderRadius: 6, fontSize: 13, background: 'transparent', color: 'var(--dsw-alias-text, inherit)', flex: 1 };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, padding: 16, maxWidth: 720, minHeight: 0, height: '100%', overflow: 'auto' } },
        h('div', { style: { fontSize: 15, fontWeight: 600 } }, t('title')),
        h('div', { style: { fontSize: 13, opacity: 0.72 } }, t('subtitle')),

        // Auth status line
        h('div', { style: { fontSize: 13, display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 } },
          h('span', { style: { color: auth.loggedIn ? 'var(--dsw-alias-success, #16a34a)' : 'var(--dsw-alias-warning, #d97706)' } },
            auth.loggedIn ? `${t('loggedInAs')} ${auth.githubUser}` : t('notLoggedIn')),
          !auth.loggedIn ? btn(t('login'), () => run('login'), { primary: true, disabled: !!busy }) : null,
        ),

        // Device flow pending overlay
        device ? h('div', { style: { padding: 12, borderRadius: 6, border: '1px solid var(--dsw-alias-border, #d0d5dd)', fontSize: 13, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', {}, t('openAndEnter')),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('a', { href: device.verificationUri, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-primary, #2563eb)' } }, device.verificationUri),
          ),
          h('div', { style: { fontSize: 18, fontWeight: 700, letterSpacing: 2 } }, device.userCode),
          h('div', { style: { opacity: 0.72 } }, t('waitingForAuth')),
        ) : null,

        // Repo input + save
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 } },
          h('input', {
            value: repo,
            onChange: (e) => setRepo(e.target.value),
            placeholder: t('repoPlaceholder'),
            style: field,
          }),
          btn(t('saveRepo'), () => run('save-repo', { repo }), { disabled: !!busy || !repo.trim() }),
        ),

        // Sync scope toggle: third-party only (default) or all bundles.
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, flexShrink: 0 } },
          h('span', { style: { opacity: 0.72 } }, t('scopeLabel')),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
            h('input', {
              type: 'radio',
              name: 'plugin-sync-scope',
              checked: scope === 'third-party',
              onChange: () => setScope('third-party'),
            }),
            h('span', {}, t('scopeThirdParty')),
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
            h('input', {
              type: 'radio',
              name: 'plugin-sync-scope',
              checked: scope === 'all',
              onChange: () => setScope('all'),
            }),
            h('span', {}, t('scopeAll')),
          ),
        ),

        // Actions
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 } },
          !auth.repo && !repo.trim() ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-warning, #d97706)' } }, t('repoNeeded')) : null,
          h('div', { style: { display: 'flex', gap: 8 } },
            btn(busy === 'push' ? t('pushing') : t('push'), () => run('push', { repo: repo || undefined, scope }), { disabled: !!busy || (!repo.trim() && !auth.repo) }),
            btn(busy === 'pull' ? t('pulling') : t('pull'), () => run('pull', { repo: repo || undefined }), { disabled: !!busy || (!repo.trim() && !auth.repo) }),
            btn(busy === 'status' ? t('checking') : t('status'), () => run('status'), { disabled: !!busy }),
          ),
        ),

        // Per-plugin pull progress list (shown while a pull is running).
        pull ? (() => {
          const items = pull.progress || [];
          const doneCount = items.filter((p) => p.status === 'installed' || p.status === 'failed').length;
          const total = pull.total || items.length;
          const statusIcon = (st) => (st === 'installed' ? '✓' : st === 'failed' ? '✗' : st === 'installing' ? '…' : '·');
          const statusColor = (st) => (st === 'installed' ? 'var(--dsw-alias-success, #16a34a)' : st === 'failed' ? 'var(--dsw-alias-danger, #d92d20)' : 'var(--dsw-alias-text, inherit)');
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0, fontSize: 12, border: '1px solid var(--dsw-alias-border, #d0d5dd)', borderRadius: 6, padding: 12 } },
            h('div', { style: { fontWeight: 600, marginBottom: 4 } }, `${t('pulling')} ${doneCount}/${total}`),
            items.length === 0 ? h('div', { style: { opacity: 0.72 } }, t('loadingList')) : null,
            items.map((p) => h('div', {
              key: p.name,
              style: { display: 'flex', alignItems: 'center', gap: 8, lineHeight: '1.5', wordBreak: 'break-word' },
            },
              h('span', { style: { width: 14, textAlign: 'center', color: statusColor(p.status), flexShrink: 0 } }, statusIcon(p.status)),
              h('span', { style: { flex: 1, color: p.status === 'failed' ? 'var(--dsw-alias-danger, #d92d20)' : 'var(--dsw-alias-text, inherit)' } }, p.name),
              p.error ? h('span', { style: { color: 'var(--dsw-alias-danger, #d92d20)', opacity: 0.8 } }, p.error) : null,
            )),
          );
        })() : null,

        message ? h('pre', {
          style: {
            whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12, margin: 0,
            padding: 12, borderRadius: 6, border: '1px solid var(--dsw-alias-border, #d0d5dd)',
            color: isError ? 'var(--dsw-alias-danger, #d92d20)' : 'var(--dsw-alias-success, #16a34a)',
            maxHeight: 420, overflow: 'auto',
          },
        }, message) : null,
      );
    }

    const en = {
      nav: 'Plugin sync',
      title: 'Plugin sync',
      subtitle: 'Sign in with GitHub, then sync installed DSH plugins to a repository. Push includes third-party plugins only by default.',
      login: 'Sign in with GitHub',
      loggedInAs: 'Signed in as',
      notLoggedIn: 'Not signed in',
      openAndEnter: 'Open this URL in your browser and enter the code:',
      waitingForAuth: 'Waiting for authorization…',
      loginDone: 'Signed in successfully.',
      pushDone: 'Pushed successfully ✓',
      pullDone: 'Pulled successfully ✓',
      pullSummary: 'installed {ok}, failed {fail}',
      pushExcluded: '({count} non-third-party bundles excluded)',
      repoNeeded: 'Set the repository first (owner/repo).',
      saveRepo: 'Save',
      repoSaved: 'Repository saved:',
      scopeLabel: 'Sync scope:',
      scopeThirdParty: 'Third-party only',
      scopeAll: 'All bundles',
      syncScope: 'Push would include {count} third-party plugin(s)',
      willSync: 'To be synced:',
      repoPlaceholder: 'owner/repo (e.g. someone/my-plugin-sync)',
      push: 'Push',
      pull: 'Pull',
      status: 'Status',
      pushing: 'Pushing…',
      pulling: 'Pulling…',
      checking: 'Checking…',
      loadingList: 'Reading manifest…',
    };
    const zh = {
      nav: '插件同步',
      title: '插件同步',
      subtitle: '登录 GitHub，把已安装的 DSH 插件同步到仓库。',
      login: '登录 GitHub',
      loggedInAs: '已登录',
      notLoggedIn: '未登录',
      openAndEnter: '在浏览器打开以下网址并输入代码：',
      waitingForAuth: '等待授权…',
      loginDone: '登录成功。',
      pushDone: '上传成功 ✓',
      pullDone: '拉取成功 ✓',
      pullSummary: '安装成功 {ok} 个，失败 {fail} 个',
      pushExcluded: '（已排除 {count} 个非第三方 bundle）',
      repoNeeded: '请先设置仓库（owner/repo）。',
      saveRepo: '保存',
      repoSaved: '仓库已保存：',
      scopeLabel: '同步范围：',
      scopeThirdParty: '仅第三方插件',
      scopeAll: '全部 bundle',
      syncScope: '本次上传将包含 {count} 个第三方插件',
      willSync: '将同步：',
      repoPlaceholder: 'owner/repo（例如 someone/my-plugin-sync）',
      push: '上传',
      pull: '拉取',
      status: '状态',
      pushing: '上传中…',
      pulling: '拉取中…',
      checking: '检查中…',
      loadingList: '正在读取清单…',
    };

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'plugin-sync: dictionaries');
        const t = ctx.locale.bind(NS);

        ctx.slots.inject('sidebar.panellist', () => {
          let layout;
          ctx.inject(['layout'], (scoped) => { layout = scoped.layout; });

          const offPanel = ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: () => ({ t }),
          }, () => h('div', {}, h(Panel, { t })));

          const offRow = ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: PANEL_ORDER,
            label: () => t('nav'),
            locale: NS,
          }, (owner = {}) => h(RailIcon, { size: owner.size ?? 16 }));

          return () => {
            if (layout && layout.panelInfo && layout.panelInfo.getSnapshot().activePanelId === PANEL_ID) {
              layout.selectPanel(null);
            }
            if (typeof offRow === 'function') offRow();
            if (typeof offPanel === 'function') offPanel();
          };
        });

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-plugin-sync-github',
          locale: NS,
          inject: () => ({ t }),
        }, (ownerProps = {}) => (ownerProps.view === 'summary'
          ? null
          : h(Panel, { t }))));
      },
    };
  },
});
