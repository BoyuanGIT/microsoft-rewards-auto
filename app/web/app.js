'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const fmtInt = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN'));
  const pad2 = (n) => String(n).padStart(2, '0');

  function fmtTime(v) {
    if (!v) return '—';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v).slice(11, 16) || '—';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtShortTime(v) {
    if (!v) return '—';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v).slice(0, 16);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDateTime(v) {
    if (!v) return '—';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtShortTime(v)}`;
  }

  function localDateKey(v) {
    const d = v ? new Date(v) : new Date();
    if (Number.isNaN(d.getTime())) return String(v || '').slice(0, 10);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function fmtDayLabel(key) {
    const today = localDateKey();
    const yest = localDateKey(Date.now() - 86400000);
    if (key === today) return `今天（${key}）`;
    if (key === yest) return `昨天（${key}）`;
    return key;
  }

  function fmtDuration(ms) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    return `${m} 分 ${s % 60} 秒`;
  }

  function fmtBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
    return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function deepClone(v) {
    return v == null ? v : JSON.parse(JSON.stringify(v));
  }

  function deepMerge(base, patch) {
    if (patch === undefined) return deepClone(base);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return deepClone(patch);
    const out = (base && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch)) {
      out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v) : deepClone(v);
    }
    return out;
  }

  function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /* ---------------- 全局状态 ---------------- */

  const VIEW_TITLES = {
    autopilot: '自动托管',
    dashboard: '账号详情',
    accounts: '账号管理',
    settings: '设置',
    history: '历史记录',
    logs: '运行日志',
  };

  const S = {
    view: 'dashboard',
    status: null,
    currentAccountId: localStorage.getItem('mr.currentAccountId') || '',
    history: [],
    historyCacheKey: null,
    historyPage: 1,
    logs: [],
    logsLoaded: false,
    sse: null,
    sseOk: false,
    sseTimer: null,
    pollTimer: null,
    inFlight: new Map(),          // `${kind}:${accId}` -> { kind, startedAt, note }
    pendingStart: new Map(),      // `${kind}:${accId}` -> timer（点击执行到 status.running 同步前的过渡）
    accErrors: new Map(),         // accId -> { title, detail, retryKind }
    globalAlertExtra: new Map(),  // key -> html
    menus: [],
    settings: {
      scope: 'global',
      scopeAccId: null,
      dirty: false,
      snapshot: null,             // 表单初始序列化快照，用于脏检测
      opened: new Set(['autopilot', 'search', 'browser']),
      initialized: false,
      saving: false,
    },
    autopilotBusy: false,
    backup: {
      defs: [
        { cat: 'settings', label: '设置与账号列表', desc: '全局与账号设置，不含登录 Cookie', sensitive: false },
        { cat: 'history', label: '运行历史与统计', desc: '各账号执行记录与积分统计', sensitive: false },
        { cat: 'queries', label: '自定义搜索词库', desc: '各账号 queries.txt 关键词', sensitive: false },
        { cat: 'screenshots', label: '失败截图', desc: '异常时保存的页面截图', sensitive: false },
        { cat: 'logs', label: '运行日志', desc: 'data/logs 下的日志文件', sensitive: false },
        { cat: 'profiles', label: '浏览器登录态（敏感）', desc: '含 Cookie，外发备份请注意安全', sensitive: true },
      ],
      selected: new Set(['settings', 'history', 'queries']),
      scan: [],
      exportTimer: null,
      restore: null,              // { name, size, preview, mode, cats }
      uploading: false,
    },
    storage: {
      data: null,
      targets: new Set(['logs', 'screenshots']),
      includeToday: false,
      busy: false,
    },
    skipUndo: null,               // { items:[{key,title,points}], timer, label }
    ui: {
      taskOpenGroups: new Set(['g-streaks', 'g-daily']),
      renamingId: null,
      renameDraft: '',
      histCache: {},              // accId 或 '__all__' -> 数组
      histCacheTime: {},          // 同上 -> 拉取时间戳
    },
    acTimers: new Map(),          // `${kind}:${accId}` -> interval
  };

  /* ---------------- 服务连接与请求封装 ---------------- */

  function setServerOnline(ok) {
    const dot = $('srvDot');
    const txt = $('srvText');
    if (dot) dot.className = 'dot ' + (ok ? 'ok' : 'err');
    if (txt) txt.textContent = ok ? '本地服务已连接' : '服务未连接（自动重试中）';
    const mdot = $('connDotMobile');
    if (mdot) mdot.className = 'dot ' + (ok ? 'ok' : 'err');
    if (ok) {
      S.globalAlertExtra.delete('srv-offline');
    } else {
      S.globalAlertExtra.set('srv-offline', {
        type: 'is-error',
        title: '无法连接本地服务',
        body: '界面数据暂时不会更新。请确认主程序（node app/main.js 或启动脚本）正在运行。',
        actions: [{ label: '立即重连', primary: true, act: 'retry-all' }],
      });
    }
    renderGlobalAlerts();
  }

  async function api(path, opts = {}) {
    const method = opts.method || 'GET';
    const timeoutMs = opts.timeoutMs || 30000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = {};
    let body;
    if (opts.raw !== undefined) {
      body = opts.raw;
      if (opts.contentType) headers['Content-Type'] = opts.contentType;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    let res;
    let text;
    try {
      res = await fetch(path, { method, headers, body, signal: ctrl.signal, cache: 'no-store' });
      text = await res.text();
    } catch (err) {
      setServerOnline(false);
      const e = new Error(err && err.name === 'AbortError' ? '请求超时，服务可能正忙，请稍后在日志或状态里确认结果' : '网络请求失败：' + (err.message || '无法连接服务'));
      e.network = true;
      throw e;
    } finally {
      clearTimeout(timer);
    }
    setServerOnline(true);
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, error: text || `HTTP ${res.status}` }; }
    if (!res.ok) {
      const e = new Error(data.error || data.message || `请求失败（HTTP ${res.status}）`);
      e.status = res.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  /* ---------------- Toast 通知 ---------------- */

  const TOAST_META = {
    ok: { tag: '成功', icon: '✓', cls: 'is-ok', duration: 4500 },
    info: { tag: '提示', icon: 'i', cls: 'is-info', duration: 6000 },
    error: { tag: '出错', icon: '!', cls: 'is-err', duration: 0 },
  };

  function toast(message, type = 'info', opts = {}) {
    const region = $('toastRegion');
    if (!region) return { close() {} };
    const meta = TOAST_META[type] || TOAST_META.info;
    const item = document.createElement('div');
    item.className = `toast-item ${meta.cls}`;
    item.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const icon = document.createElement('div');
    icon.className = 'toast-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = meta.icon;

    const body = document.createElement('div');
    body.className = 'toast-body';
    const head = document.createElement('span');
    head.className = 'toast-tag';
    head.textContent = opts.tag || meta.tag;
    body.appendChild(head);
    const span = document.createElement('span');
    span.textContent = String(message || '');
    body.appendChild(span);

    if (Array.isArray(opts.actions) && opts.actions.length) {
      const row = document.createElement('div');
      row.className = 'toast-actions';
      opts.actions.forEach((a) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn sm' + (a.primary ? ' primary' : '');
        btn.textContent = a.label;
        btn.addEventListener('click', () => {
          if (typeof a.onClick === 'function') a.onClick();
          if (a.keepOpen !== true) close();
        });
        row.appendChild(btn);
      });
      body.appendChild(row);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', '关闭这条通知');
    closeBtn.textContent = '✕';

    item.appendChild(icon);
    item.appendChild(body);
    item.appendChild(closeBtn);
    region.appendChild(item);

    while (region.children.length > 4) region.firstElementChild.remove();

    let closed = false;
    let timer = null;
    function close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      item.remove();
    }
    closeBtn.addEventListener('click', close);
    const dur = opts.duration !== undefined ? opts.duration : meta.duration;
    if (dur > 0) timer = setTimeout(close, dur);
    return { close, el: item };
  }

  /* ---------------- 模态框（焦点圈 + Esc 取消 + 焦点归还） ---------------- */

  let modalState = null;

  function isModalOpen() {
    const m = $('modalBackdrop');
    return !!(m && !m.hidden);
  }

  function closeModal(result = null) {
    if (!modalState) {
      const m = $('modalBackdrop');
      if (m) m.hidden = true;
      return;
    }
    const { resolve, prevFocus, keyHandler } = modalState;
    modalState = null;
    document.removeEventListener('keydown', keyHandler, true);
    const m = $('modalBackdrop');
    if (m) m.hidden = true;
    const foot = $('modalFoot');
    const extra = $('modalExtra');
    if (foot) foot.innerHTML = '';
    if (extra) extra.innerHTML = '';
    if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* 忽略 */ }
    }
    resolve(result);
  }

  function openModal(opts) {
    if (modalState) closeModal(null);
    const prevFocus = document.activeElement;
    const m = $('modalBackdrop');
    $('modalTitle').textContent = opts.title || '确认操作';
    const descEl = $('modalDesc');
    descEl.textContent = opts.desc || '';
    descEl.hidden = !opts.desc;
    $('modalExtra').innerHTML = opts.extraHTML || '';
    const foot = $('modalFoot');
    foot.innerHTML = '';

    const buttons = (opts.buttons && opts.buttons.length) ? opts.buttons : [
      { label: '取消', value: null, cls: '' },
      { label: '确认', value: true, cls: 'primary' },
    ];
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ' + (b.cls || '');
      btn.textContent = b.label;
      btn.addEventListener('click', async () => {
        if (typeof b.onClick === 'function') {
          const r = await b.onClick(btn);
          if (r === false) return;
        }
        if (b.stay !== true) closeModal(typeof b.value === 'function' ? b.value() : (b.value ?? null));
      });
      foot.appendChild(btn);
    });

    m.hidden = false;
    if (typeof opts.onMount === 'function') opts.onMount($('modalBox'));

    const keyHandler = (e) => {
      if (!isModalOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal(opts.escValue !== undefined ? opts.escValue : null);
        return;
      }
      if (e.key === 'Tab') {
        const focusables = $$('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])', $('modalBox'))
          .filter((el) => el.offsetParent !== null);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !$('modalBox').contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !$('modalBox').contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', keyHandler, true);
    modalState = { resolve: null, prevFocus, keyHandler };
    return new Promise((resolve) => {
      if (!modalState) { resolve(null); return; }
      modalState.resolve = resolve;
      const autofocus = $('modalBox').querySelector('[data-autofocus]') || foot.querySelector('button:not(.danger)') || foot.querySelector('button') || $('modalClose');
      if (autofocus) setTimeout(() => autofocus.focus(), 20);
    });
  }

  function confirmDialog(opts = {}) {
    const checkboxHTML = opts.checkboxLabel
      ? `<label class="modal-check"><input type="checkbox" id="confirmCheckBox" ${opts.checkboxChecked ? 'checked' : ''} /><span class="modal-check-text"><strong>${esc(opts.checkboxLabel)}</strong>${esc(opts.checkboxDesc || '')}</span></label>`
      : '';
    return openModal({
      title: opts.title || '确认操作',
      desc: opts.desc || '',
      extraHTML: checkboxHTML + (opts.extraHTML || ''),
      escValue: null,
      buttons: [
        { label: opts.cancelText || '取消', value: null, cls: '' },
        {
          label: opts.confirmText || '确认',
          cls: opts.danger ? 'danger-solid' : 'primary',
          value: () => ({ checked: !!($('confirmCheckBox') && $('confirmCheckBox').checked) }),
        },
      ],
    });
  }

  /* ---------------- 全局内联告警与账号卡片错误持久区 ---------------- */

  function renderGlobalAlerts() {
    const host = $('globalAlertRegion');
    if (!host) return;
    const items = Array.from(S.globalAlertExtra.values());
    if (!items.length) {
      if (!host.dataset.manual) host.innerHTML = '';
      return;
    }
    delete host.dataset.manual;
    host.innerHTML = items.map((it, idx) => `
      <div class="inline-alert ${it.type || 'is-error'}" data-alert-idx="${idx}">
        <div class="alert-body">
          <div class="alert-title">${esc(it.title || '提示')}</div>
          <div>${esc(it.body || '')}</div>
        </div>
        ${(it.actions || []).length ? `<div class="btn-row">${it.actions.map((a, ai) => `<button type="button" class="btn sm ${a.primary ? 'primary' : ''}" data-alert-act="${ai}">${esc(a.label)}</button>`).join('')}</div>` : ''}
      </div>
    `).join('');
    $$('[data-alert-act]', host).forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('[data-alert-idx]');
        const it = items[Number(row?.dataset.alertIdx || 0)];
        const act = it?.actions?.[Number(btn.dataset.alertAct)];
        if (act && typeof act.run === 'function') act.run();
        else if (act && act.act === 'retry-all') bootRefresh();
      });
    });
  }

  /* ---------------- 菜单可访问性 ---------------- */

  function closeAllMenus(except = null) {
    $$('.menu-wrap').forEach((wrap) => {
      if (wrap === except) return;
      const pop = wrap.querySelector('.menu-pop');
      const toggle = wrap.querySelector('[aria-haspopup="true"]');
      if (pop && !pop.hidden) {
        pop.hidden = true;
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function setupMenus() {
    document.addEventListener('click', (e) => {
      const toggle = e.target.closest('.menu-wrap [aria-haspopup="true"]');
      if (toggle) {
        const wrap = toggle.closest('.menu-wrap');
        const pop = wrap.querySelector('.menu-pop');
        if (!pop) return;
        const willOpen = pop.hidden;
        closeAllMenus(wrap);
        pop.hidden = !willOpen;
        toggle.setAttribute('aria-expanded', String(willOpen));
        if (willOpen) {
          const first = pop.querySelector('button:not(:disabled)');
          if (first) first.focus();
        }
        return;
      }
      if (e.target.closest('.menu-pop button')) {
        closeAllMenus();
        return;
      }
      if (!e.target.closest('.menu-pop')) closeAllMenus();
    });

    document.addEventListener('keydown', (e) => {
      const inMenu = e.target.closest && e.target.closest('.menu-pop');
      if (inMenu) {
        const pop = inMenu;
        const items = $$('button:not(:disabled)', pop);
        const idx = items.indexOf(e.target);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const next = e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
          if (items[next]) items[next].focus();
        } else if (e.key === 'Home') {
          e.preventDefault();
          if (items[0]) items[0].focus();
        } else if (e.key === 'End') {
          e.preventDefault();
          if (items[items.length - 1]) items[items.length - 1].focus();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeAllMenus();
          const toggle = pop.closest('.menu-wrap')?.querySelector('[aria-haspopup="true"]');
          if (toggle) toggle.focus();
        }
      } else if (e.key === 'Escape') {
        closeAllMenus();
      }
    });
  }

  /* ---------------- 视图导航与移动抽屉 ---------------- */

  function openMobileNav(open) {
    const body = document.body;
    body.classList.toggle('nav-open', open);
    const bd = $('navBackdrop');
    if (bd) bd.hidden = !open;
    const btn = $('btnNavToggle');
    if (btn) {
      btn.setAttribute('aria-expanded', String(open));
      btn.setAttribute('aria-label', open ? '关闭导航菜单' : '打开导航菜单');
    }
  }

  function switchView(name, opts = {}) {
    if (!VIEW_TITLES[name]) name = 'dashboard';
    const doSwitch = () => {
      if (typeof opts.beforeSwitch === 'function') opts.beforeSwitch();
      S.view = name;
      $$('.nav-btn[data-view]').forEach((btn) => {
        const active = btn.dataset.view === name;
        btn.classList.toggle('active', active);
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      });
      $$('.view').forEach((sec) => {
        const on = sec.id === `view-${name}`;
        sec.hidden = !on;
        sec.classList.toggle('active', on);
      });
      if ($('mobileViewTitle')) $('mobileViewTitle').textContent = VIEW_TITLES[name];
      openMobileNav(false);
      closeAllMenus();
      try { history.replaceState(null, '', '#' + name); } catch { /* 忽略 */ }

      renderAccountTabs();
      if (name === 'autopilot') renderAutopilot();
      if (name === 'dashboard') renderDashboard();
      if (name === 'accounts') renderAccounts();
      if (name === 'settings') enterSettingsView();
      if (name === 'history') { loadHistory(S.historyPage > 1).then(() => renderHistory()); }
      if (name === 'logs') { if (!S.logsLoaded) loadLogs(); renderLogs(); }
      window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
    };

    if (S.view === 'settings' && name !== 'settings' && S.settings.dirty && !opts.force) {
      confirmDialog({
        title: '放弃未保存的设置更改？',
        desc: '设置页还有未保存的修改。离开后这些未保存内容不会写入配置。',
        confirmText: '放弃并离开',
        cancelText: '继续编辑',
        danger: true,
      }).then((r) => {
        if (!r) return;
        S.settings.dirty = false;
        updateDirtyUI();
        doSwitch();
      });
      return;
    }
    doSwitch();
  }

  /* ---------------- 账号与选中项 ---------------- */

  function accountsList() {
    return (S.status && Array.isArray(S.status.accounts)) ? S.status.accounts : [];
  }

  function currentAccount() {
    const list = accountsList();
    if (!list.length) return null;
    return list.find((a) => a.id === S.currentAccountId) || list[0];
  }

  function countOverrideFields(ov) {
    if (!ov || typeof ov !== 'object') return 0;
    return Object.values(ov).reduce((acc, sec) => acc + (sec && typeof sec === 'object' && !Array.isArray(sec) ? Object.keys(sec).length : 0), 0);
  }

  function ensureCurrentAccount() {
    const list = accountsList();
    if (!list.length) { S.currentAccountId = ''; return; }
    if (!list.some((a) => a.id === S.currentAccountId)) {
      S.currentAccountId = list[0].id;
      localStorage.setItem('mr.currentAccountId', S.currentAccountId);
    }
  }

  function selectAccount(id) {
    if (!id) return;
    if (S.currentAccountId !== id) {
      S.currentAccountId = id;
      localStorage.setItem('mr.currentAccountId', id);
      renderAccountTabs();
      updateMobileAccountLabel();
      renderDashboard();
      if (S.view === 'accounts') renderAccounts();
      if (S.view === 'history') { S.historyPage = 1; loadHistory(true).then(renderHistory); }
    }
    if (S.view !== 'dashboard') switchView('dashboard');
  }

  function goAccountDashboard(accId) {
    if (!accId) return;
    switchView('dashboard', {
      beforeSwitch: () => {
        S.currentAccountId = accId;
        localStorage.setItem('mr.currentAccountId', accId);
      },
    });
  }

  async function openAccountSettings(accId) {
    const list = accountsList();
    const target = list.find((a) => a.id === accId) || list[0];
    if (!target) { toast('还没有账号，请先添加账号', 'info'); return; }
    if (S.view === 'settings' && S.settings.dirty) {
      const r = await confirmDialog({
        title: '放弃未保存的设置更改？',
        desc: `切换到「仅 ${target.label}」设置范围会重新载入该账号已保存的参数，当前未保存修改不会保留。`,
        confirmText: '放弃并打开', cancelText: '取消',
      });
      if (!r) return;
    }
    S.settings.scope = 'account';
    S.settings.scopeAccId = target.id;
    S.settings.dirty = false;
    switchView('settings', { force: true });
  }

  function updateMobileAccountLabel() {
    const cur = currentAccount();
    if ($('mobileAccName')) $('mobileAccName').textContent = cur ? `当前：${cur.label}` : '';
  }

  function scopeAccount() {
    const list = accountsList();
    return list.find((a) => a.id === S.settings.scopeAccId) || currentAccount();
  }

  function scopeSelectValue() {
    return S.settings.scope === 'account' ? `acc:${scopeAccount()?.id || ''}` : 'global';
  }

  function updateScopeSelectLabel() {
    const sel = $('scopeSelect');
    if (!sel) return;
    const list = accountsList();
    const sig = list.map((a) => `${a.id}:${a.label}`).join('|');
    if (sel.dataset.optSig !== sig) {
      sel.dataset.optSig = sig;
      sel.innerHTML = `<option value="global">全局默认（所有账号共享）</option>` +
        list.map((a) => `<option value="acc:${esc(a.id)}">仅账号「${esc(a.label)}」</option>`).join('');
    }
    sel.value = scopeSelectValue();
  }

  function renderAccountTabs() {
    const host = $('accountTabs');
    if (!host) return;
    const cur = currentAccount();
    const onDash = S.view === 'dashboard';
    const list = accountsList();
    host.innerHTML = list.map((a) => {
      const active = onDash && cur && a.id === cur.id;
      const dayState = a.today?.state;
      const dotCls = !a.enabled ? '' : (dayState === 'done' ? ' ok' : (a.sessionMismatch ? ' err' : (dayState === 'pending' ? ' warn' : '')));
      return `<button type="button" class="acc-tab" data-acc-id="${esc(a.id)}" aria-current="${active ? 'true' : 'false'}" ${a.enabled ? '' : 'title="该账号已停用"'}>
        <span class="dot${dotCls}" aria-hidden="true"></span>
        <span class="acc-tab-name">${esc(a.label)}</span>
        ${!a.enabled ? '<span class="acc-tab-tag">停用</span>' : (a.id === (S.status?.runningAccount) && S.status?.running ? '<span class="acc-tab-tag">执行中</span>' : '')}
      </button>`;
    }).join('');
    $$('[data-acc-id]', host).forEach((btn) => {
      btn.addEventListener('click', () => goAccountDashboard(btn.dataset.accId));
    });
    updateMobileAccountLabel();
    updateScopeSelectLabel();
  }

  /* ---------------- 执行结果的真实口径 ---------------- */

  function classifyRun(h) {
    if (!h) return { key: 'none', label: '无记录', badge: 'idle' };
    if (h.status === 'failed') return { key: 'failed', label: '失败', badge: 'err' };
    if (h.status === 'cancelled') return { key: 'cancelled', label: '已取消', badge: 'warn' };
    if (h.status === 'running') return { key: 'running', label: '执行中', badge: 'info' };
    const failedTasks = Number(h.dailySet?.failed || 0);
    const hasPair = h.pointsBefore != null && h.pointsAfter != null;
    const gain = hasPair ? Number(h.pointsAfter) - Number(h.pointsBefore) : null;
    if (failedTasks > 0) return { key: 'partial', label: `部分完成（${failedTasks} 项未生效）`, badge: 'warn' };
    if (h.incomplete || h.searchIncomplete || (h.searchDetail?.panel?.cap && h.searchDetail.panel.earned < h.searchDetail.panel.cap)) {
      return { key: 'partial', label: '部分完成（搜索未拿满）', badge: 'warn' };
    }
    if (gain != null && gain <= 0) return { key: 'partial', label: '未加分（可能今日已做过）', badge: 'warn' };
    if (gain == null && !h.claimed && !h.searches) return { key: 'partial', label: '完成（积分未读到）', badge: 'idle' };
    return { key: 'success', label: '成功', badge: 'ok' };
  }

  function runGainText(h) {
    if (h.pointsBefore != null && h.pointsAfter != null) {
      const g = Number(h.pointsAfter) - Number(h.pointsBefore);
      return (g >= 0 ? '+' : '') + fmtInt(g);
    }
    if (h.pointsAfter != null) return `${fmtInt(h.pointsAfter)}（起点未读）`;
    return '—';
  }

  /* ---------------- 任务耗时/进行中计时与轮询合并 ---------------- */

  function beginInFlight(kind, accId, note = '', expectedSec = 90) {
    const key = `${kind}:${accId}`;
    S.inFlight.set(key, { kind, accId, startedAt: Date.now(), note, expectedSec });
    if (!S.acTimers.has(key)) {
      const t = setInterval(() => {
        if (!S.inFlight.has(key)) { clearInterval(t); S.acTimers.delete(key); return; }
        if (S.view === 'accounts') updateAccountLiveRows(accId);
        if (S.view === 'dashboard') renderRunLiveBanner();
      }, 1000);
      S.acTimers.set(key, t);
    }
  }

  function endInFlight(kind, accId) {
    const key = `${kind}:${accId}`;
    S.inFlight.delete(key);
    const t = S.acTimers.get(key);
    if (t) { clearInterval(t); S.acTimers.delete(key); }
  }

  function isRefreshing(accId) {
    return (S.status?.refreshing || []).includes(accId);
  }

  function isRefreshQueued(accId) {
    return (S.status?.refreshQueued || []).includes(accId);
  }

  function isRunningAccount(accId) {
    return !!(S.status?.running && S.status.runningAccount === accId);
  }

  function isPendingRunClick(accId) {
    return !!(S.pendingStart.get(`run:${accId}`));
  }

  /* ---------------- 自动化托管卡 ---------------- */

  function autopilotInfo() {
    return S.status?.autopilot || null;
  }

  function renderAutopilot() {
    const ap = autopilotInfo();
    const cb = $('autoEnabled');
    if (cb) cb.disabled = S.autopilotBusy;
    if (cb && !S.autopilotBusy) cb.checked = !!(ap ? ap.enabled : true);
    if ($('autoEnabledText')) $('autoEnabledText').textContent = ap && ap.enabled !== false ? '已开启' : '已关闭';
    if (!ap) {
      if ($('autoOverview')) $('autoOverview').innerHTML = '<p class="muted-sm">正在读取后台托管状态…</p>';
      if ($('autoList')) $('autoList').innerHTML = '';
      const navBadge = $('navApBadge');
      if (navBadge) { navBadge.textContent = ''; navBadge.className = 'nav-ap-badge is-idle'; }
      return;
    }
    const enabled = ap.enabled !== false;
    const checkedMin = ap.lastCheckAt ? `${fmtShortTime(ap.lastCheckAt)} 上次检查` : '尚未开始首轮巡检';
    const statusLine = !enabled
      ? '<span class="badge warn">自动补跑已暂停</span> 后台不会自动补做，你仍可随时手动执行。'
      : ap.paused
        ? `<span class="badge warn">已暂停自动补跑</span> 因手动停止，剩余约 ${ap.holdMinutesLeft || 0} 分钟后恢复（手动补跑不受此限制）。`
        : ap.allComplete
          ? '<span class="badge ok">今日全部完成</span> 所有启用的账号今日均已确认完成。'
          : `<span class="badge info">托管中</span> 启用账号完成 ${fmtInt(ap.complete)} / ${fmtInt(ap.total)}${ap.needCount ? `，待完成 ${fmtInt(ap.needCount)} 个` : ''}${ap.verifyCount ? `，待核验 ${fmtInt(ap.verifyCount)} 个` : ''}。`;

    const net = ap.network;
    const netNotice = net && net.online === false
      ? `<div class="ap-net-notice ${net.recovering ? 'is-warn' : 'is-err'}">${esc(net.message || (net.recovering ? '网络恢复观察中，自动补跑暂缓' : '网络连接不可用，自动补跑暂缓'))}</div>`
      : '';
    $('autoOverview').innerHTML = `${netNotice}
      <div class="auto-progress-line"><span>${statusLine}</span><span class="muted-sm">每 ${fmtInt(ap.checkMinutes)} 分钟检查 · ${esc(checkedMin)}</span></div>
      <div class="auto-meta-line">
        <span>重试间隔 ${fmtInt(ap.retryMinutes)} 分钟</span>
        <span>单号每日最多自动尝试 ${fmtInt(ap.maxAttemptsPerDay)} 次</span>
        ${ap.sweeping ? '<span class="badge info">正在巡检补跑</span>' : ''}
      </div>
    `;

    const tailQueue = Array.isArray(ap.tailQueue) ? ap.tailQueue : [];
    const tailHost = $('autoTailSummary');
    if (tailHost) {
      tailHost.innerHTML = tailQueue.length ? `<div class="tail-summary">
        <div class="tail-summary-title">待自动收尾（${tailQueue.length} 个账号）</div>
        <ul class="tail-summary-list">${tailQueue.map((t) => {
          const dueNum = t.dueAt != null && t.dueAt !== '' ? Number(t.dueAt) : NaN;
          const dueMs = Number.isFinite(dueNum) ? dueNum : new Date(t.dueAt || '').getTime();
          const diffMs = dueMs - Date.now();
          const eta = Number.isFinite(diffMs) && diffMs >= 60000 ? `约 ${Math.ceil(diffMs / 60000)} 分钟后收尾` : '即将收尾';
          return `<li>
            <span class="tail-acc">${esc(t.label || t.accountId || '未命名账号')}</span>
            <span class="tail-lack">差 ${fmtInt(t.lack)} 分</span>
            <span class="tail-attempts">已用 ${t.attempts ?? 0}/${t.maxAttempts ?? '—'} 次</span>
            <span class="tail-eta">${eta}</span>
            ${t.reason ? `<span class="tail-reason">${esc(t.reason)}</span>` : ''}
          </li>`;
        }).join('')}</ul>
      </div>` : '';
    }

    const rows = ap.accounts || [];
    $('autoList').innerHTML = rows.length ? rows.map((r) => {
      const acc = accountsList().find((a) => a.id === r.id);
      const unlogged = acc && acc.account && acc.account.signedIn === false;
      let badge;
      if (r.running) badge = '<span class="badge info">执行中</span>';
      else if (r.complete) badge = '<span class="badge ok">今日已完成</span>';
      else if (r.tailPending) badge = `<span class="badge info">待收尾${r.tailLack ? `（差 ${r.tailLack} 分）` : ''}</span>`;
      else if (!acc || acc.enabled === false) badge = '<span class="badge idle">未启用</span>';
      else if (unlogged || r.blocked) badge = `<span class="badge warn">${unlogged ? '需登录' : '需处理'}</span>`;
      else if (r.verify) badge = '<span class="badge info">待核验</span>';
      else badge = '<span class="badge warn">待补跑</span>';

      let btnHtml = '';
      const accDisabled = !acc || acc.enabled === false;
      const actDisabled = r.running || isRefreshing(r.id) || !enabled || accDisabled;
      if (!r.complete && !accDisabled) {
        const isRetry = !!(ap.paused || r.blocked || (ap.maxAttemptsPerDay && r.attempts >= ap.maxAttemptsPerDay) || (acc?.today?.attempts || 0) > 0);
        const label = isRetry ? '立即重试' : '立即补跑';
        const tip = isRetry
          ? '立即手动补跑此账号一次（不受间隔与自动尝试次数上限限制，不计入自动次数）'
          : '立即手动补跑此账号尚未完成的项目（后台无窗口运行）';
        btnHtml = `<button type="button" class="btn sm" data-ap-sweep="${esc(r.id)}" ${actDisabled ? 'disabled' : ''} title="${esc(tip)}">${label}</button>`;
      }
      const reason = r.running
        ? '正在后台执行该账号任务'
        : (unlogged ? '当前 Rewards 未登录，需要先点「登录」授权' : (r.reason || (r.issues || []).slice(0, 2).join('、') || (r.complete ? '今日积分与任务已确认完成' : '等待下一轮巡检')));
      return `<div class="auto-row">
        <div class="auto-row-main">
          <span class="auto-row-name">${esc(r.label)}</span>
          ${badge}
          <span class="auto-row-reason">${esc(reason)}</span>
        </div>
        <div class="task-actions">${btnHtml}</div>
      </div>`;
    }).join('') : '<p class="muted-sm">尚未添加账号。可前往「账号管理」添加。</p>';

    $$('[data-ap-sweep]', $('autoList')).forEach((btn) => {
      btn.addEventListener('click', () => sweepAccount(btn.dataset.apSweep, btn));
    });

    const navBadge = $('navApBadge');
    const navBtn = document.querySelector('.nav-btn[data-view="autopilot"]');
    if (navBadge) {
      const apRows = Array.isArray(ap.accounts) ? ap.accounts : [];
      const blockedCount = apRows.filter((a) => a && a.blocked).length;
      const pendingCount = apRows.filter((a) => a && !a.complete).length;
      let text = '';
      let cls = 'nav-ap-badge is-idle';
      let title = '';
      if (ap.network && ap.network.online === false) {
        text = '!';
        cls = 'nav-ap-badge is-offline';
        title = '网络断开或恢复观察中，点击查看详情';
      } else if (blockedCount > 0) {
        text = String(blockedCount);
        cls = 'nav-ap-badge is-alert';
        title = '有账号需要人工处理（如重新登录），点击查看';
      } else if (pendingCount > 0) {
        text = String(pendingCount);
        cls = 'nav-ap-badge is-pending';
        title = `今日还有 ${pendingCount} 个账号未完成（点击查看）`;
      } else if (enabled) {
        text = '✓';
        cls = 'nav-ap-badge is-ok';
        title = '今日账号已全部完成，点击查看托管详情';
      } else {
        text = '';
        cls = 'nav-ap-badge is-idle';
        title = '自动托管已关闭，点击查看详情';
      }
      navBadge.textContent = text;
      navBadge.className = cls;
      if (navBtn) navBtn.title = title;
    }
  }

  async function toggleAutopilot(enabled, sourceEl) {
    if (S.autopilotBusy) return;
    S.autopilotBusy = true;
    const cb1 = $('autoEnabled');
    const cb2 = $('auto_enabled');
    if (cb1) cb1.disabled = true;
    if (sourceEl) sourceEl.disabled = true;
    try {
      const r = await api('/api/autopilot', { method: 'POST', body: { enabled: !!enabled }, timeoutMs: 45000 });
      if (r.ok === false) throw new Error(r.error || '切换失败');
      toast(enabled ? '已开启后台自动补跑' : '已关闭后台自动补跑', 'ok');
      if (cb2) cb2.checked = !!enabled;
      if (S.settings.dirty) { /* 保留设置页其它未保存项，但同步这一开关 */ }
      await fetchStatus();
    } catch (e) {
      toast('切换自动补跑失败：' + e.message, 'error');
      if (cb1) cb1.checked = !(enabled);
      if (cb2) cb2.checked = !(enabled);
    } finally {
      S.autopilotBusy = false;
      if (cb1) cb1.disabled = false;
      if (sourceEl) sourceEl.disabled = false;
      renderAutopilot();
    }
  }

  async function sweepAccount(id, btnEl) {
    const acc = accountsList().find((a) => a.id === id);
    if (isRunningAccount(id) || S.status?.running) {
      toast(`当前已有账号正在执行，请等本轮结束后再补跑（${acc ? acc.label : ''}）`, 'info');
      return;
    }
    if (btnEl) btnEl.disabled = true;
    beginInFlight('run', id, '手动补跑已启动', 420);
    try {
      const r = await api('/api/autopilot', { method: 'POST', body: { action: 'sweep', account: id } });
      if (r.ok === false) {
        endInFlight('run', id);
        toast(r.error || r.message || '无法启动补跑', 'error');
      } else {
        toast(r.message || `已开始补跑 ${acc ? acc.label : '该账号'}`, 'ok');
        markPendingRun(id);
      }
      await fetchStatus();
    } catch (e) {
      endInFlight('run', id);
      toast('补跑失败：' + e.message, 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
      renderAutopilot();
      renderRunLiveBanner();
    }
  }

  function markPendingRun(accId) {
    const key = `run:${accId}`;
    if (S.pendingStart.get(key)) clearTimeout(S.pendingStart.get(key));
    const t = setTimeout(() => S.pendingStart.delete(key), 25000);
    S.pendingStart.set(key, t);
  }

  /* ---------------- 总览渲染 ---------------- */

  function renderDashboard() {
    ensureCurrentAccount();
    const cur = currentAccount();
    if ($('headAccount')) $('headAccount').textContent = cur ? cur.label : '';
    renderDashboardAlerts(cur);
    renderDashboardKpis(cur);
    renderRunLiveBanner();
    renderSnapshotCard(cur);
    renderLastRunCard(cur);
    renderRecentList(cur);
    renderDashActionStates(cur);
    updateMobileAccountLabel();
  }

  function renderDashActionStates(cur) {
    const running = !!S.status?.running;
    const runCur = cur && isRunningAccount(cur.id);
    const btnRun = $('btnRun');
    if (btnRun) {
      btnRun.disabled = running || !cur || cur.enabled === false || isRefreshing(cur?.id);
      btnRun.textContent = runCur || (cur && isPendingRunClick(cur.id)) ? '正在执行…' : '执行本账号';
    }
    const btnRunAll = $('btnRunAll');
    if (btnRunAll) btnRunAll.disabled = running;
    const btnCancel = $('btnCancel');
    if (btnCancel) btnCancel.hidden = !running;
  }

  function renderRunLiveBanner() {
    const host = $('runLiveMount');
    if (!host) return;
    const running = !!S.status?.running;
    if (!running) { host.innerHTML = ''; return; }
    const id = S.status.runningAccount;
    const acc = accountsList().find((a) => a.id === id);
    const isCur = currentAccount() && currentAccount().id === id;
    const serial = S.status.serial;
    let serialText = '';
    if (serial) {
      if (typeof serial === 'string') serialText = serial;
      else if (typeof serial === 'object') {
        serialText = serial.label || serial.name || serial.title || serial.current || serial.active || '';
      }
    }
    host.innerHTML = `<div class="run-banner" role="status">
      <div class="run-banner-main">
        <div class="run-banner-title"><span class="pulse-dot" aria-hidden="true"></span> 正在执行${acc ? `：${esc(acc.label)}` : ''} ${isCur ? '<span class="badge info">当前账号</span>' : '<span class="badge idle">非当前选中账号</span>'}</div>
        <div class="run-banner-sub">${esc(serialText ? `当前步骤：${serialText}` : '程序正在后台浏览器里依次完成任务，可随时点此停止本轮及后续批次。')}</div>
      </div>
      <div class="btn-row"><button type="button" class="btn danger" id="btnBannerCancel">停止任务</button></div>
    </div>`;
    const b = $('btnBannerCancel');
    if (b) b.addEventListener('click', confirmCancelRun);
  }

  async function confirmCancelRun() {
    const r = await confirmDialog({
      title: '停止当前执行任务？',
      desc: '将停止当前正在执行的账号及本次排队的后续批次（已完成的积分与进度保留）。后续自动巡检会按正常间隔继续未完成部分。',
      confirmText: '停止任务',
      cancelText: '继续执行',
      danger: true,
    });
    if (!r) return;
    try {
      const res = await api('/api/cancel', { method: 'POST', body: {} });
      toast(res.message || '已请求停止任务', res.ok === false ? 'info' : 'ok', { duration: 7000 });
      await fetchStatus();
    } catch (e) {
      toast('停止请求失败：' + e.message, 'error');
    }
  }

  function renderDashboardAlerts(cur) {
    const host = $('dashAlerts');
    if (!host) return;
    const alerts = [];
    if (cur) {
      if (cur.enabled === false) {
        alerts.push({
          type: 'is-info', title: `当前账号「${cur.label}」已停用`,
          body: '停用状态下不会参与批量执行与自动补跑，但仍可单独执行。',
          actions: [{ label: '重新启用', act: 'enable', primary: true }],
        });
      }
      if (cur.sessionMismatch) {
        alerts.push({
          type: 'is-error', title: '必应登录会话与当前 Rewards 账号不一致',
          body: (cur.sessionMismatchReason || '当前搜索可能计入另一个微软账号。建议重新登录并用「验证」确认一致。'),
          actions: [{ label: '登录本账号', act: 'login', primary: true }, { label: '重新验证', act: 'verify' }],
        });
      } else if (cur.account && cur.account.signedIn === false) {
        alerts.push({
          type: 'is-warn', title: `「${cur.label}」当前未登录 Rewards`,
          body: '登录后才能读取积分并执行任务。',
          actions: [{ label: '打开登录窗口', act: 'login', primary: true }],
        });
      }
      if (cur.today && cur.today.state === 'pending' && !isRunningAccount(cur.id)) {
        alerts.push({
          type: 'is-warn', title: '本账号今日尚未确认全部完成',
          body: '今日任务或搜索额度还有未完成项，可手动执行本账号，或交给后台自动补跑。',
          actions: [{ label: '执行本账号', act: 'run', primary: true }],
        });
      }
    }
    host.innerHTML = alerts.map((a, i) => `
      <div class="inline-alert ${a.type}">
        <div class="alert-body"><div class="alert-title">${esc(a.title)}</div><div>${esc(a.body)}</div></div>
        <div class="btn-row">${a.actions.map((b) => `<button type="button" class="btn sm ${b.primary ? 'primary' : ''}" data-dash-alert="${i}:${esc(b.act)}">${esc(b.label)}</button>`).join('')}</div>
      </div>`).join('');
    $$('[data-dash-alert]', host).forEach((btn) => {
      const [idxStr, act] = btn.dataset.dashAlert.split(':');
      const alert = alerts[Number(idxStr)];
      const found = alert?.actions.find((x) => x.act === act);
      btn.addEventListener('click', () => handleDashAlertAction(act, cur));
      void found;
    });
  }

  function handleDashAlertAction(act, cur) {
    if (!cur) return;
    if (act === 'enable') updateAccountEnabled(cur.id, true);
    else if (act === 'login') doLogin(cur.id);
    else if (act === 'verify') doVerifySession(cur.id);
    else if (act === 'run') doRunAccount(cur.id);
  }

  function renderDashboardKpis(cur) {
    const lvlEl = $('levelBadge');
    if (!cur) {
      if ($('dashSummaryLine')) $('dashSummaryLine').textContent = '尚未添加账号';
      ['stPoints', 'stTodayGain', 'stSearchQuota', 'stTotals'].forEach((id) => { if ($(id)) $(id).textContent = '—'; });
      if (lvlEl) lvlEl.hidden = true;
      return;
    }
    const snap = cur.snapshot || {};
    const today = cur.today || {};
    const points = snap.points != null ? snap.points : (cur.account?.points ?? null);
    $('stPoints').textContent = points != null ? fmtInt(points) : '—';
    const tier = String(cur.levelTier || '').toLowerCase();
    if (lvlEl) {
      if (cur.levelLabel || snap.level) {
        lvlEl.hidden = false;
        lvlEl.textContent = cur.levelLabel || snap.level;
        lvlEl.style.background = tier === 'gold' ? 'rgba(250,204,21,0.16)' : tier === 'silver' ? 'rgba(203,213,225,0.15)' : '';
      } else lvlEl.hidden = true;
    }
    $('stLevel').textContent = `${cur.account?.signedIn === false ? '未登录' : '已登录'}${snap.at ? ' · 更新于 ' + fmtShortTime(snap.at) : ' · 尚未拉取账户信息'}`;
    const gain = today.gain;
    $('stTodayGain').textContent = gain == null ? '—' : (gain >= 0 ? `+${fmtInt(gain)}` : String(gain));
    const runsToday = (cur.last && cur.last.date === today.date) ? null : null;
    void runsToday;
    $('stTodayRuns').textContent = gain == null ? '积分明细未读到今日读数，暂不显示估算值' : `微软积分明细口径 · 今日已跑 ${fmtInt(today.runs || 0)} 次`;

    const sp = snap.searchProgress || null;
    const sCap = sp ? sp.cap : (today.searchCap?.points || 0);
    const sEarn = sp ? sp.earned : (today.searchGain ?? 0);
    if (sCap) {
      $('stSearchQuota').textContent = `${fmtInt(sEarn)} / ${fmtInt(sCap)}`;
      $('searchQuotaBar').style.width = `${Math.min(100, Math.round((sEarn / sCap) * 100))}%`;
    } else {
      $('stSearchQuota').textContent = `${fmtInt(today.searchesToday ?? today.searches ?? 0)} 次`;
      $('searchQuotaBar').style.width = '0%';
    }
    $('stTotals').textContent = `${fmtInt(cur.totals?.runs || 0)} 次`;
    $('stAccount').textContent = `累计入账积分 ${fmtInt(cur.totals?.earned || 0)}`;

    const stateText = today.state === 'done' ? '今日已完成' : today.state === 'pending' ? '今日未完成' : '今日状态待核验';
    const badgeCls = today.state === 'done' ? 'ok' : today.state === 'pending' ? 'warn' : 'idle';
    const sumLine = $('dashSummaryLine');
    if (sumLine) {
      sumLine.innerHTML = `<span class="badge ${badgeCls}">${stateText}</span><span>· ${esc(cur.label)}${countOverrideFields(cur.overrides) ? '（有账号覆盖设置）' : '（跟随全局设置）'}</span>`;
    }
  }

  /* ---------------- 账户与任务快照卡片 ---------------- */

  function isSkippedTitle(title, skipList) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').replace(/\d+/g, '');
    const t = norm(title);
    if (!t) return false;
    return (skipList || []).some((s) => {
      const sk = norm(s.title || s.key);
      return sk && (sk === t || t.includes(sk.slice(0, Math.min(sk.length, 10))));
    });
  }

  function streakItemDone(t) {
    if (typeof t.done === 'boolean') return t.done;
    const now = Number(t.now);
    const max = Number(t.max);
    if (t.now != null && t.max != null && Number.isFinite(now) && Number.isFinite(max) && max > 0) return now >= max;
    const m = String(t.text || '').match(/(\d+)\s*\/\s*(\d+)/);
    if (m) return Number(m[1]) >= Number(m[2]);
    return false;
  }

  function sortTaskItems(items, skipList) {
    const rank = (t) => (t.done ? 2 : (isSkippedTitle(t.title, skipList) ? 1 : 0));
    return [...items].sort((a, b) => rank(a) - rank(b));
  }

  function taskGroupsFor(cur, skipList = S.status?.taskSkips || []) {
    const snap = cur?.snapshot || {};
    const dailyItems = (snap.dailyTasks?.tasks || []).map((t) => ({ ...t, originType: 'daily' }));
    const dailyTitles = new Set(dailyItems.map((t) => String(t.title || '').trim()));
    const dashTasks = (snap.tasks || [])
      .filter((t) => !dailyTitles.has(String(t.title || '').trim()))
      .map((t) => ({ ...t, originType: 'task' }));
    const dashOnly = dashTasks.length > 0 && dashTasks.every((t) => t.origin === 'dailyset');
    const groups = [
      {
        key: 'g-streaks', title: '每日签到与连续奖励',
        items: (snap.streaks || []).map((t) => ({ ...t, done: streakItemDone(t), originType: 'streak' })),
        hint: (snap.earnStreaks || []).length ? `${snap.earnStreaks.length} 项连签活动` : '',
      },
      {
        key: 'g-daily', title: '日常任务（积分赚取页）',
        items: dailyItems,
        hint: snap.dailyTasks?.counter ? `进度 ${snap.dailyTasks.counter}` : '',
      },
      {
        key: 'g-quests', title: '探索与拼图任务',
        items: (snap.quests || []).map((t) => ({ ...t, originType: 'quest' })),
        hint: '',
      },
      {
        key: 'g-other', title: dashOnly ? '仪表盘每日活动卡' : '其他奖励卡与活动',
        items: dashTasks,
        hint: '',
      },
    ];
    for (const g of groups) g.items = sortTaskItems(g.items, skipList);
    return groups.filter((g) => g.items.length > 0);
  }

  function renderSnapshotCard(cur) {
    const tag = $('snapCacheTag');
    const hint = $('snapHint');
    const sum = $('snapSummary');
    const host = $('taskList');
    if (!cur || !cur.snapshot) {
      if (tag) tag.hidden = true;
      if (hint) hint.textContent = cur ? '' : '';
      if (sum) sum.innerHTML = '';
      if (host) host.innerHTML = `<div class="empty-box"><div>还没有账户任务快照。点击「只读刷新账户与任务」拉取最新数据。</div><div class="btn-row"><button type="button" class="btn sm primary" data-snap-act="refresh">只读刷新账户与任务</button></div></div>`;
      const b = host?.querySelector('[data-snap-act="refresh"]');
      if (b) b.addEventListener('click', () => doRefresh(cur?.id));
      renderSkipUndo();
      return;
    }
    const snap = cur.snapshot;
    const ageMs = snap.at ? Date.now() - new Date(snap.at).getTime() : Infinity;
    const stale = !Number.isFinite(ageMs) || ageMs > 15 * 60 * 1000;
    if (tag) {
      tag.hidden = !stale;
      tag.textContent = '缓存数据（非实时）';
    }
    const refreshing = cur.id ? isRefreshing(cur.id) : false;
    const queued = cur.id ? isRefreshQueued(cur.id) : false;
    if (hint) {
      hint.textContent = refreshing ? '正在后台只读刷新…' : queued ? '已排队等待刷新（前面有任务占用该账号通道）' : (snap.at ? `快照读取于 ${fmtDateTime(snap.at)}` : '快照时间未知');
    }
    const day = cur.today || {};
    const stateBadge = day.state === 'done'
      ? '<span class="badge ok">今日已完成</span>'
      : day.state === 'pending' ? '<span class="badge warn">今日未完成</span>' : '<span class="badge idle">状态待核验</span>';
    sum.innerHTML = `
      <div>${stateBadge} <span style="margin-left:6px">${esc(cur.label)}</span> · 搜索子额度 ${snap.searchProgress ? `${fmtInt(snap.searchProgress.earned)}/${fmtInt(snap.searchProgress.cap)}` : '未读取'}</div>
      <div class="muted-sm">任务清单来自最近一次快照${stale ? '（距现在较久，仅供参考；可点「更多 → 只读刷新」更新）' : ''}，不影响手动操作。</div>
    `;
    const skipList = S.status?.taskSkips || [];
    const groups = taskGroupsFor(cur);
    if (!groups.length) {
      host.innerHTML = '<div class="empty-box"><div>本次快照里没有可展示的卡片任务。</div></div>';
      renderSkipUndo();
      return;
    }
    host.innerHTML = groups.map((g) => {
      const open = S.ui.taskOpenGroups.has(g.key);
      const doneCount = g.items.filter((t) => t.done).length;
      const skipCount = g.items.filter((t) => !t.done && isSkippedTitle(t.title, skipList)).length;
      const todoCount = g.items.length - doneCount - skipCount;
      const countBadges = [
        doneCount ? `<span class="badge ok">${doneCount} 已完成</span>` : '',
        todoCount ? `<span class="badge warn">${todoCount} 待做</span>` : '',
        skipCount ? `<span class="badge idle">${skipCount} 已跳过</span>` : '',
      ].filter(Boolean).join('');
      return `<details class="task-group" data-tgroup="${esc(g.key)}" ${open ? 'open' : ''}>
        <summary>
          <span class="tg-left"><span class="tg-chevron" aria-hidden="true"></span><span>${esc(g.title)}</span><span class="tg-badges">${countBadges}</span></span>
          <span class="tg-meta">${esc(g.hint || '')}</span>
        </summary>
        <div class="task-rows">${g.items.map((t) => taskRowHTML(t, cur, skipList)).join('')}</div>
      </details>`;
    }).join('');

    $$('[data-tgroup]', host).forEach((det) => {
      det.addEventListener('toggle', () => {
        if (det.open) S.ui.taskOpenGroups.add(det.dataset.tgroup);
        else S.ui.taskOpenGroups.delete(det.dataset.tgroup);
      });
    });
    bindTaskRowActions(host, cur);
    renderSkipUndo();
  }

  function taskRowHTML(t, cur, skipList) {
    const isDone = !!t.done;
    const skipped = !isDone && isSkippedTitle(t.title, skipList);
    const rowCls = isDone ? 'is-done' : skipped ? 'is-skipped' : 'is-todo';
    const href = t.href || '';
    const isSearchBar = !isDone && (t.kind === 'searchbar' || /搜索栏/.test(t.title || ''));
    const progRaw = t.progress && t.progress !== '0/0' ? String(t.progress) : (t.text || '');
    const prog = progRaw && !/^已完成$/.test(progRaw) ? progRaw : '';
    const ptsNum = Number(t.points);
    const hasPts = Number.isFinite(ptsNum) && ptsNum > 0;

    const icons = {
      done: '<svg class="task-status-icon is-ok" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="rgba(52,211,153,0.18)" stroke="currentColor" stroke-width="1.5"/><path d="M6.5 10.2l2.3 2.3 4.7-4.9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      todo: '<svg class="task-status-icon is-todo" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/><circle cx="10" cy="10" r="2.2" fill="currentColor"/></svg>',
      skip: '<svg class="task-status-icon is-skip" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="8" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.5 2.2"/><path d="M6.5 13.5l7-7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    };
    const icon = isDone ? icons.done : skipped ? icons.skip : icons.todo;

    const stateHtml = isDone
      ? `<span class="task-state-ok">已完成${prog ? ` · ${esc(prog)}` : ''}</span>`
      : skipped
        ? `<span class="badge warn">已全局跳过 · 自动任务不做</span>${prog ? `<span class="muted-sm">${esc(prog)}</span>` : ''}`
        : `<span class="task-state-todo">待完成</span>${prog ? `<span class="muted-sm">进度 ${esc(prog)}</span>` : ''}`;

    return `<div class="task-row ${rowCls}">
      <div class="task-info">
        <div class="task-title-line">${icon}<span class="task-title-text">${esc(t.title || '未命名任务')}</span>${hasPts ? `<span class="task-pts">+${fmtInt(ptsNum)} 分</span>` : ''}</div>
        <div class="task-sub">${stateHtml}</div>
      </div>
      <div class="task-actions">
        ${isSearchBar && !skipped ? `<button type="button" class="btn sm" data-tact="searchbar" data-title="${esc(t.title)}" title="打开窗口自动代点卡片并模拟输入">代做搜索栏</button>` : ''}
        <button type="button" class="btn sm ${isDone ? 'ghost' : ''}" data-tact="open" data-href="${esc(href)}" data-title="${esc(t.title)}">打开</button>
        ${isDone ? '' : skipped
          ? `<button type="button" class="btn sm" data-tact="unskip" data-title="${esc(t.title)}">恢复自动</button>`
          : `<button type="button" class="btn sm btn-skip" data-tact="skip" data-title="${esc(t.title)}" data-pts="${hasPts ? ptsNum : ''}">全局跳过</button>`}
      </div>
    </div>`;
  }

  function bindTaskRowActions(host, cur) {
    $$('[data-tact]', host).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.tact;
        const title = btn.dataset.title || '';
        const pts = Number(btn.dataset.pts || 0) || null;
        if (act === 'open') {
          openForAccount(cur.id, btn.dataset.href || 'https://rewards.bing.com/earn');
        } else if (act === 'searchbar') {
          doSearchBarTask(cur.id, btn);
        } else if (act === 'skip') {
          await skipOneTask({ title, points: pts });
        } else if (act === 'unskip') {
          await unskipByTitle(title);
        }
      });
    });
  }

  function renderSkipUndo() {
    const host = $('skipUndoRegion');
    if (!host) return;
    if (!S.skipUndo) { host.innerHTML = ''; return; }
    host.innerHTML = `<div class="skip-undo-bar">
      <span>已把 ${esc(S.skipUndo.label)} 加入全局跳过清单（所有账号不再自动做它）。</span>
      <div class="btn-row">
        <button type="button" class="btn sm primary" id="btnSkipUndo">撤销</button>
        <button type="button" class="btn sm ghost" id="btnSkipUndoDismiss">关闭提示</button>
      </div>
    </div>`;
    $('btnSkipUndo')?.addEventListener('click', async () => {
      const items = S.skipUndo?.items || [];
      for (const it of items) {
        try { await api('/api/tasks/unskip', { method: 'POST', body: { key: it.key } }); } catch (e) { toast('撤销失败：' + e.message, 'error'); }
      }
      S.skipUndo = null;
      await fetchStatus(true);
      renderSkipListSettings();
      toast('已撤销跳过', 'ok');
    });
    $('btnSkipUndoDismiss')?.addEventListener('click', () => { S.skipUndo = null; renderSkipUndo(); });
  }

  async function skipOneTask({ title, points }) {
    if (!title) return;
    try {
      const r = await api('/api/tasks/skip', { method: 'POST', body: { title, points } });
      if (r.ok === false) { toast(r.error || '加入跳过失败', 'error'); return; }
      const data = r.data || {};
      if (data.added === false) {
        toast('该任务已在全局跳过清单里，无需重复添加', 'info');
      } else {
        toast(`已全局跳过「${title}」`, 'ok', { duration: 3500 });
        if (data.item) {
          S.skipUndo = { items: [data.item], label: `「${title}」` };
          if (S.skipUndo.timer) clearTimeout(S.skipUndo.timer);
          S.skipUndo.timer = setTimeout(() => { S.skipUndo = null; renderSkipUndo(); }, 30000);
          renderSkipUndo();
        }
      }
      await fetchStatus(true);
      renderSkipUndo();
      renderSkipListSettings();
    } catch (e) {
      toast('全局跳过失败：' + e.message, 'error');
    }
  }

  async function unskipByTitle(title) {
    const list = S.status?.taskSkips || [];
    const hit = list.find((x) => x.title === title) || list.find((x) => x.title.includes(title) || title.includes(x.title));
    if (!hit) { toast('跳过清单中未找到对应条目', 'info'); await fetchStatus(true); return; }
    try {
      const r = await api('/api/tasks/unskip', { method: 'POST', body: { key: hit.key } });
      if (r.ok === false) throw new Error(r.error || '恢复失败');
      toast(`已恢复自动处理「${hit.title}」`, 'ok');
      await fetchStatus(true);
      renderSkipListSettings();
    } catch (e) {
      toast('恢复失败：' + e.message, 'error');
    }
  }

  /* ---------------- 上次执行与最近执行 ---------------- */

  function renderLastRunCard(cur) {
    const badge = $('runBadge');
    const title = $('lastRunTitle');
    const detail = $('runDetail');
    const metrics = $('runMetrics');
    if (!cur || !cur.last) {
      if (title) title.textContent = '上次执行结果';
      if (badge) { badge.className = 'badge idle'; badge.textContent = '无记录'; }
      if (detail) detail.textContent = cur ? '本账号还没有执行记录。' : '';
      if (metrics) metrics.innerHTML = '';
      return;
    }
    const h = cur.last;
    const cls = classifyRun(h);
    if (title) title.textContent = isRunningAccount(cur.id) ? '上次执行结果（本轮执行中）' : '上次执行结果';
    if (badge) { badge.className = `badge ${cls.badge}`; badge.textContent = cls.label; }
    const durMs = h.endedAt && h.startedAt ? new Date(h.endedAt) - new Date(h.startedAt) : null;
    const trig = h.trigger === 'manual' ? '手动执行' : (h.trigger === 'autopilot' ? '自动补跑' : '触发执行');
    detail.innerHTML = `<div>${esc(fmtDateTime(h.startedAt))} 开始 · ${esc(trig)}${durMs != null ? ' · 用时 ' + esc(fmtDuration(durMs)) : ''}</div>`;
    const dailyDone = h.dailySet && Number.isFinite(Number(h.dailySet.completed)) ? `${fmtInt(h.dailySet.completed)} 项` : null;
    const rows = [
      ['积分变化', `${runGainText(h)}${h.pointsBefore != null && h.pointsAfter != null ? `（${fmtInt(h.pointsBefore)} → ${fmtInt(h.pointsAfter)}）` : ''}`],
      ['搜索次数', `${fmtInt(h.searches || 0)} 次`],
    ];
    if (dailyDone) rows.push(['每日活动完成', `${dailyDone}${h.dailySet.failed ? `（未生效 ${fmtInt(h.dailySet.failed)} 项）` : ''}`]);
    if (h.claimed != null) rows.push(['领取积分', typeof h.claimed === 'number' ? `+${fmtInt(h.claimed)}` : String(h.claimed).slice(0, 40)]);
    if (Array.isArray(h.manualTasks) && h.manualTasks.length) rows.push(['待手动处理', `${h.manualTasks.length} 项（${esc(h.manualTasks.slice(0, 2).map((t) => t.title).join('、'))}${h.manualTasks.length > 2 ? ' 等' : ''}）`]);
    if (h.message) rows.push(['结果说明', esc(String(h.message).slice(0, 200))]);
    metrics.innerHTML = rows.map(([k, v]) => `<div class="metric-row"><span class="m-label">${esc(k)}</span><span class="m-val">${v}</span></div>`).join('');
  }

  function renderRecentList(cur) {
    const host = $('recentList');
    if (!host) return;
    const items = ((cur && Array.isArray(cur.account) === false) ? (curHistoryForAccount(cur) || []) : [])
      .filter((h) => h.status !== 'running').slice(0, 6);
    if (!cur || !items.length) {
      const last = cur?.last && cur.last.status !== 'running' ? [cur.last] : [];
      if (!last.length) {
        host.innerHTML = '<p class="muted-sm">暂无已结束的执行记录。</p>';
        return;
      }
      renderRecentRows(host, last);
      return;
    }
    renderRecentRows(host, items);
  }

  function curHistoryForAccount(cur) {
    if (!cur) return [];
    const cached = S.ui.histCache[cur.id] || S.history.filter((h) => h.accountId === cur.id || !h.accountId);
    return (cached && cached.length) ? cached : (cur.last ? [cur.last] : []);
  }

  function renderRecentRows(host, items) {
    host.innerHTML = items.map((h) => {
      const cls = classifyRun(h);
      return `<div class="recent-row">
        <span>${esc(fmtDateTime(h.startedAt))} · <span class="muted-sm">${h.trigger === 'manual' ? '手动' : '自动'}</span></span>
        <span class="badge ${cls.badge}">${esc(cls.key === 'success' ? `成功 ${runGainText(h)}` : cls.label.split('（')[0])}</span>
      </div>`;
    }).join('');
  }

  /* ---------------- 会话状态判定与账号动作 ---------------- */

  function sessionInfo(a) {
    const sc = a?.sessionCheck;
    if (a?.sessionMismatch || sc?.status === 'mismatch' || sc?.mismatch) {
      return { state: 'mismatch', cls: 'err', label: '搜索会话不一致', dot: 'err', hint: sc?.reason || a?.sessionMismatchReason || '当前必应搜索页头身份与 Rewards 账号不是同一个，搜索积分可能记到别的号上。' };
    }
    if (sc?.status === 'ok') {
      return { state: 'ok', cls: 'ok', label: '会话归属已核验', dot: 'ok', hint: `已核对必应页头与 Rewards 属于同一账号${sc.bingName ? `（${sc.bingName}）` : ''}${sc.at ? ' · ' + fmtShortTime(sc.at) : ''}` };
    }
    if (sc?.status === 'signed-out' || (a?.account && a.account.signedIn === false)) {
      return { state: 'signed-out', cls: 'warn', label: 'Rewards 未登录', dot: 'warn', hint: sc?.reason || '当前未检测到 Rewards 登录态，请先点「登录」。' };
    }
    return { state: 'unknown', cls: 'idle', label: '会话未核验', dot: '', hint: sc?.reason || '已读取登录态，但尚未核验必应搜索页头身份是否属于本账号。点「验证」可确认。' };
  }

  function isAccRefreshing(accId) {
    return !!(S.status?.refreshing && S.status.refreshing.includes(accId)) || !!(S.accOpBusy?.[`refresh:${accId}`]);
  }

  async function updateAccountEnabled(id, enabled, sourceEl) {
    if (sourceEl) sourceEl.disabled = true;
    try {
      const r = await api('/api/accounts/update', { method: 'POST', body: { id, patch: { enabled: !!enabled } } });
      if (r.ok === false) throw new Error(r.error || '更新失败');
      toast(enabled ? '已启用该账号：会参与「执行全部」与后台自动补跑' : '已停用该账号：不参与「执行全部」与自动补跑，仍可单独手动执行', enabled ? 'ok' : 'info', { duration: 6000 });
      await fetchStatus(true);
      renderAccountTabs();
      if (S.view === 'accounts') renderAccounts();
      else renderDashboard();
    } catch (e) {
      if (sourceEl) sourceEl.checked = !enabled;
      reportAccOpError(id, '切换启用状态失败', e.message, () => updateAccountEnabled(id, enabled), '重试');
    } finally {
      if (sourceEl) sourceEl.disabled = false;
    }
  }

  async function doRunAccount(accId) {
    const acc = accountsList().find((a) => a.id === accId);
    if (!acc) return;
    if (acc.loggingIn) { toast('该账号正在登录窗口中，完成登录后再执行', 'info'); return; }
    if (isAccRefreshing(accId)) { toast('该账号正在刷新账户信息，请稍候再执行', 'info'); return; }
    markPendingRun(accId);
    beginInFlight('run', accId, '正在执行任务', 420);
    renderDashActionStates(accId ? currentAccount() : null);
    if (S.view === 'accounts') renderAccounts();
    try {
      const r = await api('/api/run', { method: 'POST', body: { account: accId } });
      if (r.ok === false) {
        endInFlight('run', accId);
        toast(r.error || '启动执行失败', 'error');
      } else {
        toast(`已开始执行 [${acc.label}]，可在总览查看实时进度`, 'ok');
      }
      await fetchStatus(true);
    } catch (e) {
      endInFlight('run', accId);
      if (!e.network) toast('执行失败：' + e.message, 'error');
    } finally {
      renderDashActionStates(currentAccount());
      if (S.view === 'accounts') renderAccounts();
      renderRunLiveBanner();
    }
  }

  async function doRunAll() {
    if (S.status?.running) { toast('已有任务正在执行，请等本轮结束', 'info'); return; }
    const enabled = accountsList().filter((a) => a.enabled !== false && !a.loggingIn);
    const todo = enabled.filter((a) => a.today?.state !== 'done');
    if (!enabled.length) { toast('没有已启用的账号可执行，请先到「账号管理」启用账号', 'warn'); return; }
    const cur = currentAccount();
    const ok = await confirmDialog({
      title: '执行全部未完成账号',
      desc: `作用范围：全部「已启用且今日未完成」的账号（共 ${todo.length} 个待执行 / ${enabled.length} 个已启用），与当前选中的「${cur ? cur.label : '—'}」无关。所有账号会在各自独立的后台窗口里依次运行；今日已确认完成的账号会自动跳过。`,
      confirmText: `开始执行 ${todo.length} 个账号`,
      cancelText: '取消',
    });
    if (!ok) return;
    try {
      const r = await api('/api/run-all', { method: 'POST', body: {} });
      if (r.ok === false) {
        toast(r.error || r.message || '没有可执行的账号', 'info');
      } else {
        toast(r.message || '已开始依次执行所有未完成账号', 'ok');
        if (todo[0]) markPendingRun(todo[0].id);
      }
      await fetchStatus(true);
    } catch (e) {
      if (!e.network) toast('执行全部失败：' + e.message, 'error');
    }
  }

  async function doCheckNow(btnEl) {
    if (btnEl) btnEl.disabled = true;
    try {
      const r = await api('/api/check-now', { method: 'POST', body: {} });
      if (r.ok === false) toast(r.error || r.message || '当前无需补跑', 'info');
      else toast(r.message || '已开始按今日计划检查并补跑未完成账号', 'ok');
      await fetchStatus(true);
    } catch (e) {
      toast('立即检查失败：' + e.message, 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  const loginTrackers = new Map();

  function trackLoginSession(accId, prevHint) {
    const old = loginTrackers.get(accId);
    if (old) { clearInterval(old.timer); clearTimeout(old.cap); }
    const startedAt = Date.now();
    const finish = (completed) => {
      clearInterval(state.timer); clearTimeout(state.cap);
      loginTrackers.delete(accId);
      if (completed) onLoginWindowSettled(accId);
      else if (S.view === 'accounts' || S.view === 'dashboard') fetchStatus(true);
    };
    const state = {
      timer: setInterval(async () => {
        await fetchStatus(true);
        const a = accountsList().find((x) => x.id === accId);
        if (a && !a.loggingIn && Date.now() - startedAt > 3500) finish(true);
      }, 3000),
      cap: setTimeout(() => finish(false), 240000),
    };
    loginTrackers.set(accId, state);
    void prevHint;
  }

  async function onLoginWindowSettled(accId, noticeOk = null) {
    await fetchStatus(true);
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    const info = sessionInfo(a);
    if (noticeOk === false || a.account?.signedIn === false) {
      toast(`[${a.label}] 本次登录未完成或未保持登录态。若是浏览器提前关闭或网络中断，请再点一次「登录」。`, 'error', {
        actions: [{ label: '重新登录', onClick: () => doLogin(accId) }],
      });
      return;
    }
    if (info.state === 'mismatch') {
      openModal({
        title: `已登录 Rewards，但搜索会话仍不一致`,
        desc: `「${a.label}」的 Rewards 登录已保存，但检测到搜索会话问题：${info.hint}\n\n这通常是因为浏览器里同时挂着另一个微软账号。建议在下方选择「清除身份 Cookie 后重登」，用本账号重新授权一次。`,
        buttons: [
          { label: '知道了', value: 'close', cls: '' },
          { label: '验证会话归属', value: 'verify', cls: '', onClick: () => { doVerifySession(accId); } },
          { label: '清除 Cookie 后重新登录', value: 'relogin', cls: 'primary', onClick: () => { doForceRelogin(accId); } },
        ],
      });
      return;
    }
    toast(`[${a.label}] 登录成功，登录状态已保存`, 'ok', {
      actions: info.state === 'unknown' ? [{ label: '验证会话归属', onClick: () => doVerifySession(accId), primary: true }] : [],
    });
  }

  function reportAccOpError(accId, title, msg, retryFn, retryLabel = '重试') {
    if (S.view === 'accounts') showCardError(accId, title, msg, retryFn, retryLabel);
    else toast(`${title}：${msg}`, 'error');
  }

  async function doLogin(accId, force = false) {
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    if (a.loggingIn) {
      toast(`[${a.label}] 登录窗口已打开，请在浏览器窗口中完成登录（不要重复点击）`, 'info');
      return;
    }
    beginInFlight('login', accId, '正在启动登录窗口…', 180);
    clearCardError(accId);
    try {
      const r = await api('/api/login', { method: 'POST', body: { account: accId }, timeoutMs: 90000 });
      endInFlight('login', accId);
      if (r.ok === false) {
        reportAccOpError(accId, '打开登录窗口失败', r.error || '无法打开登录窗口', () => doLogin(accId, force), '重试登录');
        return;
      }
      if (r.alreadySignedIn) {
        if (r.identity === 'different' || force) {
          const ok = await confirmDialog({
            title: `当前浏览器登录的是「${r.name || '另一个账号'}」`,
            desc: `检测到浏览器当前身份与「${a.label}」不一致。继续会先清除本账号浏览器里的身份 Cookie（不会删除其它数据），再打开登录窗口供你登录正确账号。`,
            confirmText: '清除后重新登录',
            cancelText: '暂不处理',
            danger: true,
          });
          if (ok) await doForceRelogin(accId);
          return;
        }
        await fetchStatus(true);
        openModal({
          title: `「${a.label}」当前已经处于登录状态`,
          desc: `浏览器里已经是登录态${r.name ? `（${r.name}）` : ''}，无需重复登录。\n若你刚更换过微软密码或希望换一个账号登录，可以选择「清除 Cookie 后重新登录」。`,
          buttons: [
            { label: '关闭', value: null, cls: '' },
            { label: '打开 Rewards 页面', value: 'open', cls: '', onClick: () => { openForAccount(accId, 'https://rewards.bing.com/'); } },
            { label: '清除 Cookie 后重登', value: 'force', cls: 'danger', onClick: () => { doForceRelogin(accId); } },
          ],
        });
        return;
      }
      toast(r.message || `已打开 [${a.label}] 的登录窗口，请在窗口内登录微软账号（完成后会自动检测并关闭）`, 'info', { duration: 9000 });
      trackLoginSession(accId);
      await fetchStatus(true);
      if (S.view === 'accounts') renderAccounts();
    } catch (e) {
      endInFlight('login', accId);
      reportAccOpError(accId, '登录启动失败', e.message, () => doLogin(accId, force), '重试登录');
      if (S.view === 'accounts') renderAccounts();
    }
  }

  async function doForceRelogin(accId) {
    try {
      const r = await api('/api/signout', { method: 'POST', body: { account: accId } });
      if (r.ok === false) { reportAccOpError(accId, '重置登录失败', r.error || '重置登录失败', () => doForceRelogin(accId)); return; }
      toast(r.message || '正在清除该账号身份 Cookie，随后打开登录窗口…', 'info', { duration: 7000 });
      setTimeout(() => doLogin(accId, true), 3500);
    } catch (e) {
      reportAccOpError(accId, '重置登录失败', e.message, () => doForceRelogin(accId));
    }
  }

  async function doSignout(accId) {
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    const res = await confirmDialog({
      title: `退出「${a.label}」的登录状态？`,
      desc: '将清除该账号专属的 Rewards / 必应身份 Cookie（不影响其它账号，也不删除积分历史）。下次执行任务前需要重新登录一次。',
      confirmText: '退出并清除身份',
      cancelText: '取消',
      danger: true,
    });
    if (!res) return;
    try {
      const r = await api('/api/signout', { method: 'POST', body: { account: accId } });
      if (r.ok === false) { reportAccOpError(accId, '退出登录失败', r.error || '退出登录失败', null); return; }
      toast(r.message || '正在清除登录状态…', 'info');
      setTimeout(() => fetchStatus(true), 2500);
      setTimeout(() => fetchStatus(true), 7000);
    } catch (e) {
      reportAccOpError(accId, '退出登录失败', e.message, () => doSignout(accId));
    }
  }

  async function doVerifySession(accId, btnEl) {
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    if (a.loggingIn || isRunningAccount(accId)) {
      toast(a.loggingIn ? '请先关闭登录窗口再验证' : '正在执行该账号任务，跑完后再验证', 'info');
      return;
    }
    S.accOpBusy = S.accOpBusy || {};
    S.accOpBusy[`verify:${accId}`] = true;
    clearCardError(accId);
    if (btnEl) { btnEl.disabled = true; btnEl.dataset.prevText = btnEl.textContent; btnEl.textContent = '核验中…'; }
    renderAccountLiveState(accId);
    try {
      const r = await api('/api/verify-session', { method: 'POST', body: { account: accId }, timeoutMs: 120000 });
      if (r.ok === false) {
        reportAccOpError(accId, '会话验证未通过', r.error || '会话验证失败', () => doVerifySession(accId), '重新验证');
      } else {
        const d = r.data || {};
        if (d.status === 'ok') {
          toast(`[${a.label}] 验证通过：必应页头与 Rewards 属于同一账号`, 'ok');
        } else if (d.status === 'mismatch') {
          openModal({
            title: '会话归属核验未通过',
            desc: `${d.reason || '必应搜索页头与 Rewards 不是同一个账号。'}\n\nRewards 账号：${d.dashName || a.label}\n必应页头：${d.bingName || '未识别到'}\n\n继续搜索会把积分记到错误的账号上，建议先清除旧 Cookie 后用本账号重新登录。`,
            buttons: [
              { label: '稍后处理', value: null, cls: '' },
              { label: '清除 Cookie 后重新登录', value: 'fix', cls: 'primary', onClick: () => { doForceRelogin(accId); } },
            ],
          });
        } else if (d.status === 'signed-out') {
          toast(`[${a.label}] Rewards 当前未登录，请先登录`, 'info', { actions: [{ label: '去登录', onClick: () => doLogin(accId), primary: true }] });
        } else {
          toast(`[${a.label}] 无法完全确认会话归属：${d.reason || '页面信息不完整'}`, 'info');
        }
      }
      await fetchStatus(true);
    } catch (e) {
      reportAccOpError(accId, '验证会话出错', e.message, () => doVerifySession(accId), '重新验证');
    } finally {
      delete S.accOpBusy[`verify:${accId}`];
      renderAccountLiveState(accId);
      if (btnEl && document.body.contains(btnEl)) { btnEl.disabled = false; btnEl.textContent = btnEl.dataset.prevText || '验证'; }
    }
  }

  async function doRefresh(accId, btnEl) {
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    S.refreshClickedAt = S.refreshClickedAt || new Map();
    S.refreshClickedAt.set(accId, Date.now());
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = '刷新中…'; }
    renderAccountLiveState(accId);
    renderSnapshotCard(currentAccount());
    try {
      const r = await api('/api/refresh', { method: 'POST', body: { account: accId } });
      if (r.ok === false) {
        S.refreshClickedAt.delete(accId);
        reportAccOpError(accId, '无法刷新账户信息', r.error || '该账号暂时不可刷新（可能正在执行任务）', () => doRefresh(accId), '重试刷新');
      } else {
        toast(r.message || `已开始读取 [${a.label}] 的账户与任务信息`, 'info');
      }
      await fetchStatus(true);
      watchRefreshDone(accId);
    } catch (e) {
      S.refreshClickedAt.delete(accId);
      reportAccOpError(accId, '刷新失败', e.message, () => doRefresh(accId), '重试刷新');
      renderAccountLiveState(accId);
      renderSnapshotCard(currentAccount());
    }
  }

  function watchRefreshDone(accId) {
    const poll = setInterval(async () => {
      const still = S.status?.refreshing?.includes(accId);
      if (!still || Date.now() - (S.refreshClickedAt?.get(accId) || 0) > 90000) {
        clearInterval(poll);
        const started = S.refreshClickedAt?.get(accId) || 0;
        const recentlyFinished = started && Date.now() - started < 85000;
        S.refreshClickedAt?.delete(accId);
        await fetchStatus(true);
        if (recentlyFinished && S.status?.accounts?.find((a) => a.id === accId)) {
          const a = accountsList().find((x) => x.id === accId);
          const fresh = a?.snapshot?.at && new Date(a.snapshot.at).getTime() >= started - 5000;
          if (fresh) toast('账户与任务快照已更新', 'ok');
        }
        renderAccountLiveState(accId);
        if (S.view === 'dashboard') renderSnapshotCard(currentAccount());
      }
    }, 3000);
  }

  function renderAccountLiveState(accId) {
    if (S.view !== 'accounts') return;
    const card = document.querySelector(`.account-card[data-acc-card="${CSS.escape(accId)}"]`);
    if (!card) return;
    const a = accountsList().find((x) => x.id === accId);
    if (!a) return;
    updateAccountButtonsInCard(card, a);
  }

  async function openForAccount(accId, url = '') {
    const a = accountsList().find((x) => x.id === accId);
    try {
      const r = await api('/api/open', { method: 'POST', body: { account: accId, url: url || 'https://rewards.bing.com/dashboard' }, timeoutMs: 60000 });
      if (r.ok === false) reportAccOpError(accId, '打开页面失败', r.error || '打开页面失败', () => openForAccount(accId, url));
      else toast(r.message || `已在 [${a ? a.label : ''}] 的浏览器配置里打开页面（看完后可点「关闭窗口」或手动关闭）`, 'info');
    } catch (e) {
      reportAccOpError(accId, '打开页面失败', e.message, () => openForAccount(accId, url));
    }
  }

  async function doSearchBarTask(accId, btnEl) {
    const a = accountsList().find((x) => x.id === accId);
    const prev = btnEl ? btnEl.textContent : '';
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = '正在代点…'; }
    try {
      const r = await api('/api/searchbar', { method: 'POST', body: { account: accId }, timeoutMs: 120000 });
      if (r.ok === false) toast(r.message || r.error || '搜索栏任务未完成', 'error');
      else toast(r.message || '搜索栏任务已处理', 'ok');
      await fetchStatus(true);
    } catch (e) {
      toast('代做搜索栏失败：' + e.message, 'error');
    } finally {
      if (btnEl && document.body.contains(btnEl)) { btnEl.disabled = false; btnEl.textContent = prev; }
      void a;
    }
  }

  async function closeBrowserFor(accId) {
    try {
      const r = await api('/api/close', { method: 'POST', body: { account: accId } });
      toast(r.message || (r.ok === false ? '当前没有打开的窗口' : '已关闭该账号窗口'), r.ok === false ? 'info' : 'ok');
      await fetchStatus(true);
    } catch (e) {
      reportAccOpError(accId, '关闭窗口失败', e.message, () => closeBrowserFor(accId));
    }
  }

  /* ---------------- 账号管理页：卡片内错误反馈与重试 ---------------- */

  function cardErrorsMap() {
    if (!S.ui.cardErrors) S.ui.cardErrors = new Map();
    return S.ui.cardErrors;
  }

  function cardErrorHTML(accId) {
    const err = cardErrorsMap().get(accId);
    if (!err) return '';
    return `<div class="ac-err-box" role="alert">
      <div><strong>${esc(err.title)}</strong>${err.message ? `：${esc(err.message)}` : ''}</div>
      <div class="btn-row">
        ${err.canRetry !== false ? `<button type="button" class="btn sm primary" data-cerr="retry">${esc(err.retryLabel || '重试')}</button>` : ''}
        <button type="button" class="btn sm ghost" data-cerr="close">关闭</button>
      </div>
    </div>`;
  }

  function renderCardErrorBox(accId) {
    const card = document.querySelector(`.account-card[data-acc-card="${CSS.escape(accId)}"]`);
    const host = card?.querySelector('[data-ac-feedback]');
    if (host) host.innerHTML = cardErrorHTML(accId);
  }

  function showCardError(accId, title, message, retryFn = null, retryLabel = '重试') {
    cardErrorsMap().set(accId, { title, message: String(message || ''), canRetry: typeof retryFn === 'function', retry: retryFn, retryLabel });
    renderCardErrorBox(accId);
  }

  function clearCardError(accId) {
    if (cardErrorsMap().has(accId)) {
      cardErrorsMap().delete(accId);
      renderCardErrorBox(accId);
    }
  }

  /* ---------------- 账号管理页 ---------------- */

  function renderAccounts() {
    const host = $('accountList');
    if (!host) return;
    host.classList.add('account-cards');
    const list = accountsList();
    if (!list.length) {
      host.innerHTML = '<div class="empty-box" style="grid-column:1/-1"><div>还没有账号，点击下方「添加账号」开始。</div></div>';
      return;
    }
    host.innerHTML = list.map((a) => accountCardHTML(a)).join('');
    bindAccountCardEvents(host);
  }

  function accountCardHTML(a) {
    const curId = currentAccount()?.id;
    const isCur = a.id === curId;
    const si = sessionInfo(a);
    const runBusy = S.status?.running || isPendingRunClick(a.id);
    const refreshing = isAccRefreshing(a.id);
    const verifying = !!S.accOpBusy?.[`verify:${a.id}`];
    const h = a.last;
    const runCls = classifyRun(h);
    const sc = a.sessionCheck;
    const overridesCount = countOverrideFields(a.overrides);

    return `<section class="card account-card ${a.enabled === false ? 'is-disabled' : ''} ${isCur ? 'is-current' : ''}" data-acc-card="${esc(a.id)}" aria-label="账号 ${esc(a.label)}">
      <div class="ac-top">
        <div class="ac-title-wrap">
          <div class="ac-name">
            <span class="dot ${!a.enabled ? '' : si.dot}" aria-hidden="true"></span>
            <span data-acc-label>${esc(a.label)}</span>
            ${isCur ? '<span class="badge info">当前查看</span>' : ''}
          </div>
          <div class="ac-sub">${esc(a.emailHint || (a.account?.name || '未记录登录邮箱'))}${overridesCount ? ` · 有 ${overridesCount} 项独立设置` : ''}</div>
        </div>
        <div class="btn-row" style="gap:4px">
          ${!isCur ? `<button type="button" class="btn sm ghost" data-ac-act="select" title="设为界面当前查看的账号">设为当前</button>` : ''}
          <div class="menu-wrap">
            <button type="button" class="btn sm ghost" data-menu-btn aria-haspopup="menu" aria-expanded="false" aria-label="更多账号操作">更多 ▾</button>
            <div class="menu-pop ac-menu" role="menu" hidden>
              <button type="button" role="menuitem" data-ac-act="rename">修改显示名称</button>
              <button type="button" role="menuitem" data-ac-act="settings">调整该账号的设置</button>
              <button type="button" role="menuitem" data-ac-act="open-dash">在浏览器打开 Rewards 首页</button>
              ${sc ? `<button type="button" role="menuitem" data-ac-act="open-history">查看最近执行截图与记录</button>` : ''}
              <button type="button" role="menuitem" data-ac-act="close-window">关闭该账号打开的浏览器窗口</button>
              <div class="menu-sep"></div>
              <button type="button" role="menuitem" data-ac-act="signout">退出登录（清除身份 Cookie）</button>
              ${overridesCount ? `<button type="button" role="menuitem" data-ac-act="clear-overrides">清除该账号的独立覆盖设置</button>` : ''}
              <button type="button" role="menuitem" class="is-danger" data-ac-act="delete">删除账号…</button>
            </div>
          </div>
        </div>
      </div>

      <div class="ac-session">
        <div class="ac-session-top">
          <span class="badge ${si.cls}">${esc(si.label)}</span>
          ${a.loggingIn ? '<span class="badge info">登录窗口进行中</span>' : ''}
          <label class="switch switch-inline" style="min-height:24px"><input type="checkbox" data-ac-enabled ${a.enabled !== false ? 'checked' : ''} /><span class="track" aria-hidden="true"></span><span class="switch-label">${overridesCount ? '启用' : '参与自动任务'}</span></label>
        </div>
        <div class="ac-session-hint">${esc(a.loggingIn ? '请在弹出的 Edge 窗口里完成登录；不要重复点击登录，完成后窗口会自动关闭。' : si.hint)}</div>
      </div>

      <div class="ac-stats">
        <div class="ac-stat-cell"><span class="ac-stat-label">可用积分</span><span class="ac-stat-val">${a.account?.points != null ? fmtInt(a.account.points) : '—'}</span></div>
        <div class="ac-stat-cell"><span class="ac-stat-label">今日获得</span><span class="ac-stat-val">${a.today?.gain != null ? (a.today.gain >= 0 ? '+' : '') + fmtInt(a.today.gain) : '—'}</span></div>
        <div class="ac-stat-cell"><span class="ac-stat-label">今日状态</span><span class="ac-stat-val">${a.today?.state === 'done' ? '已完成' : a.today?.state === 'pending' ? '未完成' : '待核验'}</span></div>
      </div>

      <div class="ac-actions" data-ac-live>
        <button type="button" class="btn sm primary" data-ac-act="run" ${(runBusy || a.loggingIn || refreshing || a.enabled === false) ? 'disabled' : ''}>${isRunningAccount(a.id) || isPendingRunClick(a.id) ? '执行中…' : '执行'}</button>
        <button type="button" class="btn sm" data-ac-act="login" ${a.loggingIn ? 'disabled' : ''}>${a.loggingIn ? '登录窗口已打开' : (a.account?.signedIn === false ? '登录' : '重新登录')}</button>
        <button type="button" class="btn sm" data-ac-act="verify" ${(a.loggingIn || verifying || isRunningAccount(a.id)) ? 'disabled' : ''}>${verifying ? '核验中…' : '验证'}</button>
        <button type="button" class="btn sm" data-ac-act="refresh" ${(refreshing || isRunningAccount(a.id) || a.loggingIn) ? 'disabled' : ''}>${refreshing ? '刷新中…' : '只读刷新'}</button>
      </div>

      <div class="ac-feedback">
        ${h ? `<div class="muted-sm">上次执行：${esc(fmtDateTime(h.startedAt))} · <span class="badge ${runCls.badge}">${esc(runCls.key === 'success' ? `成功 ${runGainText(h)}` : runCls.label.split('（')[0])}</span></div>` : '<div class="muted-sm">尚未执行过任务</div>'}
        <div data-ac-feedback>${cardErrorHTML(a.id)}</div>
      </div>
    </section>`;
  }

  function updateAccountButtonsInCard(card, a) {
    const runBusy = S.status?.running || isPendingRunClick(a.id);
    const refreshing = isAccRefreshing(a.id);
    const verifying = !!S.accOpBusy?.[`verify:${a.id}`];
    const setBtn = (act, disabled, text) => {
      const b = card.querySelector(`[data-ac-live] [data-ac-act="${act}"]`);
      if (!b) return;
      b.disabled = disabled;
      if (text) b.textContent = text;
    };
    setBtn('run', runBusy || a.loggingIn || refreshing || a.enabled === false, isRunningAccount(a.id) || isPendingRunClick(a.id) ? '执行中…' : '执行');
    setBtn('login', a.loggingIn, a.loggingIn ? '登录窗口已打开' : (a.account?.signedIn === false ? '登录' : '重新登录'));
    setBtn('verify', a.loggingIn || verifying || isRunningAccount(a.id), verifying ? '核验中…' : '验证');
    setBtn('refresh', refreshing || isRunningAccount(a.id) || a.loggingIn, refreshing ? '刷新中…' : '只读刷新');
  }

  function bindAccountCardEvents(host) {
    $$('.account-card', host).forEach((card) => {
      const id = card.dataset.accCard;
      const getAcc = () => accountsList().find((x) => x.id === id);
      const enabledCb = $('[data-ac-enabled]', card);
      if (enabledCb) {
        enabledCb.addEventListener('change', () => {
          const a = getAcc();
          updateAccountEnabled(id, enabledCb.checked, enabledCb).catch(() => { enabledCb.checked = !enabledCb.checked; });
          void a;
        });
      }
      card.addEventListener('click', (e) => {
        const cerrBtn = e.target.closest('[data-cerr]');
        if (cerrBtn) {
          e.stopPropagation();
          const entry = cardErrorsMap().get(id);
          if (cerrBtn.dataset.cerr === 'close') clearCardError(id);
          else if (cerrBtn.dataset.cerr === 'retry' && entry?.retry) {
            const fn = entry.retry;
            clearCardError(id);
            Promise.resolve().then(() => fn());
          }
          return;
        }
        const mb = e.target.closest('[data-menu-btn]');
        if (mb) {
          e.stopPropagation();
          const menu = mb.parentElement.querySelector('.menu-pop');
          const open = menu.hidden;
          closeAllMenus();
          menu.hidden = !open;
          mb.setAttribute('aria-expanded', String(open));
          if (open) {
            menu.querySelector('[role="menuitem"]')?.focus();
          }
          return;
        }
        const btn = e.target.closest('[data-ac-act]');
        if (!btn) return;
        const act = btn.dataset.acAct;
        closeAllMenus();
        const a = getAcc();
        if (!a) return;
        if (act === 'select') selectAccount(id);
        else if (act === 'run') doRunAccount(id);
        else if (act === 'login') doLogin(id);
        else if (act === 'verify') doVerifySession(id, btn);
        else if (act === 'refresh') doRefresh(id, btn);
        else if (act === 'rename') startInlineRename(card, a);
        else if (act === 'settings') openAccountSettings(a.id);
        else if (act === 'open-dash') openForAccount(id, 'https://rewards.bing.com/earn');
        else if (act === 'open-history') { S.historyAcc = id; selectAccount(id); switchView('history'); }
        else if (act === 'close-window') closeBrowserFor(id);
        else if (act === 'signout') doSignout(id);
        else if (act === 'clear-overrides') clearAccountOverrides(a);
        else if (act === 'delete') confirmDeleteAccount(a);
      });
    });
  }

  function startInlineRename(card, a) {
    const wrap = card.querySelector('.ac-title-wrap');
    if (!wrap || wrap.querySelector('.inline-rename')) return;
    const div = document.createElement('div');
    div.className = 'inline-rename';
    div.innerHTML = `<input type="text" value="${esc(a.label)}" aria-label="新的账号显示名称" maxlength="40" /><button type="button" class="btn sm primary">保存</button><button type="button" class="btn sm ghost">取消</button>`;
    wrap.appendChild(div);
    const input = div.querySelector('input');
    const [saveBtn, cancelBtn] = $$('button', div);
    input.focus(); input.select();
    cancelBtn.addEventListener('click', () => { clearCardError(a.id); div.remove(); });
    const submit = async () => {
      const label = input.value.trim();
      if (!label) { input.classList.add('is-invalid'); input.focus(); return; }
      if (label === a.label) { div.remove(); return; }
      saveBtn.disabled = true;
      try {
        const r = await api('/api/accounts/update', { method: 'POST', body: { id: a.id, patch: { label } } });
        if (r.ok === false) throw new Error(r.error || '改名失败');
        clearCardError(a.id);
        toast(`已改名为「${label}」`, 'ok');
        await fetchStatus(true);
        renderAccountTabs();
        renderAccounts();
        if (S.view === 'dashboard') renderDashboard();
      } catch (e) {
        saveBtn.disabled = false;
        input.focus();
        showCardError(a.id, '修改显示名称失败', e.message, () => {
          saveBtn.disabled = false;
          submit();
        }, '重试改名');
      }
    };
    saveBtn.addEventListener('click', submit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
      if (ev.key === 'Escape') div.remove();
    });
  }

  async function clearAccountOverrides(a) {
    const r = await confirmDialog({
      title: `清除「${a.label}」的独立覆盖设置？`,
      desc: '清除后该账号的所有任务与搜索参数将恢复为跟随全局设置。不影响登录态与历史记录。',
      confirmText: '清除覆盖设置',
    });
    if (!r) return;
    try {
      const res = await api('/api/accounts/update', { method: 'POST', body: { id: a.id, patch: { overrides: {} }, replaceOverrides: true } });
      if (res.ok === false) throw new Error(res.error || '清除失败');
      toast('已恢复跟随全局设置', 'ok');
      await fetchStatus(true);
      renderAccounts();
    } catch (e) {
      toast('清除失败：' + e.message, 'error');
    }
  }

  async function fetchFullAccount(accId) {
    try {
      const r = await api('/api/accounts');
      if (r.ok !== false && Array.isArray(r.data)) return r.data.find((x) => x.id === accId) || null;
    } catch { /* 回退到摘要信息 */ }
    return null;
  }

  async function confirmDeleteAccount(a) {
    const full = (await fetchFullAccount(a.id)) || { id: a.id, label: a.label, emailHint: a.emailHint, enabled: a.enabled !== false };
    let backupName = '';
    openModal({
      title: `删除账号「${a.label}」`,
      desc: `删除后该账号将从账号列表与自动任务中移除。你可以决定要不要同时删除磁盘上的登录态目录。\n\n删除后 5 分钟内可在页面右下角的通知里点「撤销删除」立即恢复（恢复完整账号配置）。`,
      extraHTML: `
        <div style="margin-top:12px;display:flex;flex-direction:column;gap:10px">
          <label class="modal-check" style="margin-top:0">
            <input type="checkbox" id="delDataDirCheck" />
            <span class="modal-check-text"><strong>同时删除该账号的数据目录（含浏览器登录 Cookie、截图与本地历史）</strong>勾选此项将连浏览器配置目录一起删除，无法通过「撤销」找回登录 Cookie；不勾选仅移除列表中的账号（软删除）。</span>
          </label>
          <div class="btn-row">
            <button type="button" class="btn sm" id="btnDeletePreBackup">先导出一份备份（设置/历史/搜索词）</button>
            <span class="muted-sm" id="deleteBackupHint">用于恢复时从「设置 → 数据维护 → 恢复备份」导入</span>
          </div>
        </div>`,
      onMount: (box) => {
        const b = $('btnDeletePreBackup', box);
        if (b) b.addEventListener('click', async () => {
          b.disabled = true;
          $('deleteBackupHint').textContent = '正在生成备份…';
          const name = await exportQuickBackup(['settings', 'history', 'queries']);
          backupName = name || '';
          $('deleteBackupHint').textContent = name ? `已生成：${name}` : '备份未完成，可稍后在设置页手动导出';
          b.disabled = false;
        });
      },
      buttons: [
        { label: '取消', value: null, cls: '' },
        {
          label: '确认删除',
          cls: 'danger-solid',
          value: () => ({ deleteData: !!$('delDataDirCheck')?.checked, backupName }),
        },
      ],
    }).then(async (res) => {
      if (!res) return;
      await performDeleteAccount(full, !!res.deleteData);
    });
  }

  async function performDeleteAccount(savedAcc, deleteData) {
    try {
      const r = await api('/api/accounts/remove', { method: 'POST', body: { id: savedAcc.id, deleteData } });
      if (r.ok === false) throw new Error(r.error || '删除失败');
      await fetchStatus(true);
      renderAccountTabs();
      renderAccounts();
      renderDashboard();
      toast(`已删除账号「${savedAcc.label}」${deleteData ? '（含本地数据目录）' : '（数据目录仍保留在磁盘）'}`, 'info', {
        tag: '已删除', duration: 0,
        actions: [{
          label: '撤销删除',
          primary: true,
          onClick: () => undoDeleteAccount(savedAcc, deleteData),
        }],
      });
    } catch (e) {
      toast('删除失败：' + e.message, 'error');
    }
  }

  async function undoDeleteAccount(savedAcc, hadDeletedData) {
    try {
      let r = await api('/api/accounts/restore', { method: 'POST', body: { account: savedAcc } });
      if (r.ok === false) throw new Error(r.error || '直接恢复失败');
      toast(`已恢复账号「${savedAcc.label}」`, 'ok');
      await fetchStatus(true);
      selectAccount(savedAcc.id);
      renderAccountTabs();
      renderAccounts();
      return;
    } catch (e) {
      if (hadDeletedData) {
        // 数据目录已删时 restore 可能拒绝：用原配置重新建一个同名账号
        try {
          const r2 = await api('/api/accounts', { method: 'POST', body: { label: savedAcc.label, emailHint: savedAcc.emailHint || '' } });
          if (r2.ok !== false) {
            const newId = r2.data?.id || r2.account?.id;
            if (newId && savedAcc.overrides) {
              await api('/api/accounts/update', { method: 'POST', body: { id: newId, patch: { overrides: savedAcc.overrides }, replaceOverrides: true } });
            }
            toast(`已按原名称与独立设置重新添加「${savedAcc.label}」。由于原浏览器数据目录已删除，需要重新登录一次。`, 'ok', { duration: 8000 });
            await fetchStatus(true);
            if (newId) selectAccount(newId);
            renderAccounts();
            return;
          }
        } catch (e2) {
          toast(`恢复失败：${e.message}；重新添加也失败：${e2.message}。若之前导出过备份，可在「设置 → 数据维护」恢复。`, 'error');
          return;
        }
      }
      toast(`撤销删除失败：${e.message}${hadDeletedData ? '（原数据目录已删除）' : '（可在「设置 → 数据维护」导入之前导出的备份恢复）'}`, 'error');
    }
  }

  async function exportQuickBackup(cats) {
    try {
      const r = await api('/api/backup/export', { method: 'POST', body: { cats } });
      if (r.ok === false || !r.data?.taskId) return '';
      const taskId = r.data.taskId;
      const name = r.data.name;
      for (let i = 0; i < 80; i++) {
        await new Promise((res) => setTimeout(res, 1500));
        try {
          const pr = await api(`/api/backup/progress?task=${encodeURIComponent(taskId)}`);
          if (pr.data?.state === 'done') return name;
          if (pr.data?.state === 'failed') return '';
        } catch { return name; }
      }
      return name;
    } catch {
      return '';
    }
  }

  function bindAddAccountForm() {
    const btnAdd = $('btnAddAccount');
    const addRow = $('addRow');
    const form = $('addAccountForm');
    if (!btnAdd || !addRow || !form) return;
    btnAdd.addEventListener('click', () => {
      addRow.hidden = !addRow.hidden;
      btnAdd.setAttribute('aria-expanded', String(!addRow.hidden));
      if (!addRow.hidden) $('addLabel')?.focus();
    });
    $('btnCancelAdd')?.addEventListener('click', () => {
      addRow.hidden = true;
      btnAdd.setAttribute('aria-expanded', 'false');
      $('addError').textContent = '';
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const label = $('addLabel').value.trim();
      const errEl = $('addError');
      errEl.textContent = '';
      $('addLabel').classList.remove('is-invalid');
      if (!label) { errEl.textContent = '请填写账号名称（例如邮箱前缀或备注名）'; $('addLabel').classList.add('is-invalid'); $('addLabel').focus(); return; }
      const okBtn = $('btnConfirmAdd');
      okBtn.disabled = true;
      try {
        const r = await api('/api/accounts', { method: 'POST', body: { label } });
        if (r.ok === false) throw new Error(r.error || '添加失败');
        toast(`已添加账号「${label}」，下一步可点「登录」完成授权`, 'ok', {
          actions: r.data?.id ? [{ label: '立即登录', primary: true, onClick: () => doLogin(r.data.id) }] : [],
        });
        $('addLabel').value = '';
        addRow.hidden = true;
        await fetchStatus(true);
        renderAccountTabs();
        renderAccounts();
        if (r.data?.id) selectAccount(r.data.id);
      } catch (err) {
        errEl.textContent = '添加失败：' + err.message;
      } finally {
        okBtn.disabled = false;
      }
    });
  }

  /* ---------------- 设置页：表单映射、范围与保存 ---------------- */

  const SETTING_FIELDS = [
    { id: 'auto_enabled', sec: 'autopilot', key: 'enabled', kind: 'check', scope: 'global' },
    { id: 'auto_quiet', sec: 'autopilot', key: 'quiet', kind: 'check', scope: 'global' },
    { id: 'auto_notify', sec: 'autopilot', key: 'notify', kind: 'check', scope: 'global' },
    { id: 'auto_network', sec: 'autopilot', key: 'requireNetwork', kind: 'check', scope: 'global' },
    { id: 'auto_check', sec: 'autopilot', key: 'checkMinutes', kind: 'number', scope: 'global', scale: 1, min: 1 },
    { id: 'auto_retry', sec: 'autopilot', key: 'retryMinutes', kind: 'number', scope: 'global', scale: 1, min: 1 },
    { id: 'auto_max', sec: 'autopilot', key: 'maxAttemptsPerDay', kind: 'number', scope: 'global', scale: 1, min: 1 },
    { id: 'auto_deadlineHour', sec: 'autopilot', key: 'deadlineHour', kind: 'number', scope: 'global', scale: 1, min: 0, max: 23 },
    { id: 'search_enabled', sec: 'search', key: 'enabled', kind: 'check', scope: 'account' },
    { id: 'search_autoFill', sec: 'search', key: 'autoFillToCap', kind: 'check', scope: 'account' },
    { id: 'search_mobileMode', sec: 'search', key: 'mobileMode', kind: 'check', scope: 'account' },
    { id: 'search_verify', sec: 'search', key: 'verifyPoints', kind: 'check', scope: 'account' },
    { id: 'search_readNews', sec: 'search', key: 'readNews', kind: 'check', scope: 'account' },
    { id: 'search_minDelay', sec: 'search', key: 'minDelayMs', kind: 'number', scope: 'account', scale: 1000, min: 1 },
    { id: 'search_maxDelay', sec: 'search', key: 'maxDelayMs', kind: 'number', scope: 'account', scale: 1000, min: 1 },
    { id: 'search_querySource', sec: 'search', key: 'querySource', kind: 'select', scope: 'account' },
    { id: 'search_customQueries', sec: 'search', key: 'customQueries', kind: 'lines', scope: 'account' },
    { id: 'tasks_enabled', sec: 'tasks', key: 'enabled', kind: 'check', scope: 'account' },
    { id: 'tasks_dailySet', sec: 'tasks', key: 'doDailySet', kind: 'check', scope: 'account' },
    { id: 'tasks_dailyTasks', sec: 'tasks', key: 'doDailyTasks', kind: 'check', scope: 'account' },
    { id: 'tasks_quests', sec: 'tasks', key: 'doQuests', kind: 'check', scope: 'account' },
    { id: 'tasks_claim', sec: 'tasks', key: 'claimPoints', kind: 'check', scope: 'account' },
    { id: 'tasks_visitEarn', sec: 'tasks', key: 'visitEarnPage', kind: 'check', scope: 'account' },
    { id: 'tasks_mobile', sec: 'tasks', key: 'checkMobileApp', kind: 'check', scope: 'account' },
    { id: 'tasks_quizzes', sec: 'tasks', key: 'doQuizzes', kind: 'check', scope: 'account' },
    { id: 'browser_kind', sec: 'browser', key: 'kind', kind: 'select', scope: 'account' },
    { id: 'browser_headless', sec: 'browser', key: 'headless', kind: 'check', scope: 'account' },
    { id: 'advanced_keepOpen', sec: 'advanced', key: 'keepBrowserOpen', kind: 'check', scope: 'global' },
    { id: 'advanced_screenshot', sec: 'advanced', key: 'screenshotOnError', kind: 'check', scope: 'global' },
    { id: 'tray_enabled', sec: 'tray', key: 'enabled', kind: 'check', scope: 'global' },
    { id: 'tray_autostart', sec: 'tray', key: 'autostart', kind: 'check', scope: 'global' },
  ];

  function appCfg() {
    return S.status?.application || {};
  }

  function effectiveSettingsFor(scope) {
    const base = deepClone(appCfg());
    base.tray = { enabled: true, autostart: true, ...(base.tray || {}) };
    if (scope === 'account') {
      const cur = scopeAccount();
      return deepMerge(base, cur?.overrides || {});
    }
    return base;
  }

  function setFieldValue(f, raw) {
    const el = $(f.id);
    if (!el) return;
    if (f.kind === 'check') el.checked = !!raw;
    else if (f.kind === 'number') el.value = raw != null ? String(Number(raw) / (f.scale || 1)) : '';
    else if (f.kind === 'lines') el.value = Array.isArray(raw) ? raw.join('\n') : String(raw || '');
    else el.value = raw == null ? '' : String(raw);
  }

  function getFieldValue(f) {
    const el = $(f.id);
    if (!el) return undefined;
    if (f.kind === 'check') return el.checked;
    if (f.kind === 'number') {
      const v = parseFloat(el.value);
      return Number.isFinite(v) ? Math.round(v * (f.scale || 1) * 100) / 100 : NaN;
    }
    if (f.kind === 'lines') return el.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return el.value;
  }

  function readSettingsForm() {
    const obj = {};
    for (const f of SETTING_FIELDS) {
      if (!obj[f.sec]) obj[f.sec] = {};
      obj[f.sec][f.key] = getFieldValue(f);
    }
    return obj;
  }

  function enterSettingsView() {
    updateScopeSelectLabel();
    if (!S.settings.dirty || !S.settings.initialized) populateSettingsForm();
    else { applyScopeRules(); updateDirtyUI(); }
    renderSkipListSettings();
    renderTrayState();
    loadBackupSection();
    loadStorageSection();
  }

  function populateSettingsForm(forceDefaults = false) {
    const src = forceDefaults ? deepClone(S.status?.defaults?.application || {}) : effectiveSettingsFor(S.settings.scope);
    src.tray = src.tray || {};
    for (const f of SETTING_FIELDS) setFieldValue(f, src[f.sec]?.[f.key]);
    if (src.tray.autostart === undefined) $('tray_autostart').checked = false;
    S.settings.dirty = false;
    S.settings.initialized = true;
    S.settings.snapshot = JSON.stringify(readSettingsForm());
    S.settings.opened = new Set($$('details.settings-group[open]').map((d) => d.dataset.group));
    applyScopeRules();
    updateDirtyUI();
    updateScopeBanner();
    if ($('settingsSaveError')) $('settingsSaveError').hidden = true;
  }

  function applyScopeRules() {
    const accScope = S.settings.scope === 'account';
    const cur = scopeAccount();
    const scopedOff = accScope && (!cur || cur.enabled === false);
    for (const f of SETTING_FIELDS) {
      const el = $(f.id);
      if (!el) continue;
      const off = (f.scope === 'global' && accScope) || scopedOff;
      el.disabled = off;
      const wrap = el.closest('.switch-item') || el.closest('.field');
      if (wrap) wrap.style.opacity = off ? '0.58' : '';
    }
    updateTasksEnabledUI();
    updateCustomQueriesVisibility();
    updateScopeTags(accScope);
    renderSkipListSettings();
    renderTrayState();
  }

  function updateScopeTags(accScope) {
    const cur = scopeAccount();
    const setTag = (id, text, cls) => {
      const el = $(id);
      if (!el) return;
      el.textContent = text;
      el.className = 'scope-tag ' + cls;
    };
    setTag('scopeTagSearch', accScope ? `仅「${cur ? cur.label : '该账号'}」` : '全局默认（可被账号覆盖）', accScope ? '' : 'global');
    setTag('scopeTagTasks', accScope ? `任务开关仅「${cur ? cur.label : '该账号'}」` : '任务开关（全局）', accScope ? '' : 'global');
    setTag('scopeTagBrowser', accScope ? `内核仅「${cur ? cur.label : '该账号'}」` : '浏览器内核（全局）', accScope ? '' : 'global');
    setTag('scopeTagBrowserLocal', accScope ? `仅「${cur ? cur.label : '该账号'}」` : '账号级（此处改全局默认）', accScope ? '' : 'global');
  }

  function updateScopeBanner() {
    const host = $('scopeTip');
    if (!host) return;
    const cur = scopeAccount();
    if (S.settings.scope === 'global') {
      host.innerHTML = `<div>正在修改<strong>全局默认设置</strong>。未设置独立覆盖的账号都会使用这里的值；在「仅账号…」范围保存过的覆盖项不受影响。</div>`;
    } else if (!cur) {
      host.innerHTML = `<div>还没有可用账号。请先在「账号管理」添加账号后再使用「仅账号…」范围。</div>`;
    } else {
      const ov = cur.overrides || {};
      const n = Object.values(ov).reduce((acc, sec) => acc + (sec && typeof sec === 'object' ? Object.keys(sec).length : 0), 0);
      host.innerHTML = `<div>正在修改<strong>仅账号「${esc(cur.label)}」</strong>：只会把与全局不同的搜索、任务、浏览器参数存为该账号的独立覆盖（当前已有 ${n} 项覆盖）。<br><span class="muted-sm">标有「全局」的灰色项在此范围不可编辑，避免误改其它账号。立即生效的全局开关与数据维护仍在「全局默认」范围修改。</span></div>
        ${n ? `<button type="button" class="btn sm" id="btnClearAccOverridesHere">清空本账号覆盖</button>` : ''}`;
      $('btnClearAccOverridesHere')?.addEventListener('click', async () => {
        const r = await confirmDialog({ title: `清空「${cur.label}」的全部独立覆盖？`, desc: '该账号将完全跟随全局默认设置。', confirmText: '清空覆盖' });
        if (!r) return;
        try {
          await api('/api/accounts/update', { method: 'POST', body: { id: cur.id, patch: { overrides: {} }, replaceOverrides: true } });
          toast('已清空本账号覆盖，恢复跟随全局', 'ok');
          await fetchStatus(true);
          populateSettingsForm();
          renderAccountTabs();
        } catch (e) { toast('操作失败：' + e.message, 'error'); }
      });
    }
  }

  function updateTasksEnabledUI() {
    const on = !!$('tasks_enabled')?.checked;
    const box = $('tasksSubFields');
    if (!box) return;
    box.classList.toggle('is-disabled', !on);
    if ($('tasksDisabledTip')) $('tasksDisabledTip').hidden = on;
    $$('input[type="checkbox"]', box).forEach((cb) => {
      const f = SETTING_FIELDS.find((x) => x.id === cb.id);
      const globalOff = f && f.scope === 'global' && S.settings.scope === 'account';
      cb.disabled = !on || globalOff;
    });
  }

  function updateCustomQueriesVisibility() {
    const show = $('search_querySource')?.value === 'custom';
    if ($('customQueriesWrap')) $('customQueriesWrap').hidden = false;
    const ta = $('search_customQueries');
    if (ta) ta.placeholder = show ? '每行输入一个搜索词；留空则无法从自定义词库取词' : '当前词库为「' + ($('search_querySource')?.selectedOptions?.[0]?.textContent || '') + '」，此处仅在切到自定义词库时使用';
  }

  function validateSettingsForm() {
    let firstBad = null;
    for (const f of SETTING_FIELDS) {
      const el = $(f.id);
      if (!el || el.disabled || f.kind !== 'number') continue;
      const v = parseFloat(el.value);
      const bad = el.value === '' || !Number.isFinite(v) || (f.min != null && v < f.min);
      el.classList.toggle('is-invalid', bad);
      if (bad && !firstBad) firstBad = el;
    }
    const minMs = getFieldValue(SETTING_FIELDS.find((f) => f.id === 'search_minDelay'));
    const maxMs = getFieldValue(SETTING_FIELDS.find((f) => f.id === 'search_maxDelay'));
    let delayErr = '';
    if (Number.isFinite(minMs) && Number.isFinite(maxMs) && minMs > maxMs) {
      delayErr = `最短间隔（${minMs / 1000} 秒）不能大于最长间隔（${maxMs / 1000} 秒），请调整后重试。`;
      $('search_minDelay').classList.add('is-invalid');
      $('search_maxDelay').classList.add('is-invalid');
      if (!firstBad) firstBad = $('search_minDelay');
    }
    if ($('searchDelayError')) $('searchDelayError').textContent = delayErr;
    if (firstBad) {
      const group = firstBad.closest('details.settings-group');
      if (group && !group.open) group.open = true;
    }
    return { ok: !firstBad, firstBad };
  }

  function updateDirtyUI() {
    const dirty = !!S.settings.dirty;
    const scopeText = S.settings.scope === 'global' ? '全局默认' : `仅账号「${scopeAccount()?.label || '—'}」`;
    if ($('dirtyHint')) $('dirtyHint').hidden = !dirty;
    if ($('dirtyHintText')) $('dirtyHintText').textContent = `保存范围：${scopeText} · 有未保存的修改`;
    if ($('savebarInfo')) {
      $('savebarInfo').textContent = dirty ? `保存范围：${scopeText} · 有未保存更改，点「保存设置」后生效` : `当前保存范围：${scopeText} · 暂无未保存更改`;
      $('savebarInfo').classList.toggle('is-dirty', dirty);
    }
    if ($('btnDiscard')) $('btnDiscard').disabled = !dirty || S.settings.saving;
    if ($('btnDiscardBar')) $('btnDiscardBar').disabled = !dirty || S.settings.saving;
  }

  async function saveSettingsForm() {
    if (S.settings.saving) return;
    const errBox = $('settingsSaveError');
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
    const v = validateSettingsForm();
    if (!v.ok) {
      if (v.firstBad) v.firstBad.focus();
      if (errBox) {
        errBox.hidden = false;
        errBox.innerHTML = '<div class="alert-body"><div class="alert-title">设置中有数值填写有误</div><div>请检查标红的输入框（例如间隔范围、最短间隔不大于最长间隔）。</div></div>';
      }
      return;
    }
    const scope = S.settings.scope;
    const cur = scopeAccount();
    if (scope === 'account' && !cur) { toast('当前没有可保存的目标账号', 'error'); return; }

    const vals = readSettingsForm();
    S.settings.saving = true;
    $('btnSave').disabled = true;
    $('btnSave').textContent = '正在保存…';
    try {
      if (scope === 'global') {
        const patch = { autopilot: vals.autopilot, search: vals.search, tasks: vals.tasks, browser: vals.browser, advanced: vals.advanced, tray: vals.tray };
        const r = await api('/api/settings', { method: 'POST', body: patch, timeoutMs: 60000 });
        if (r.ok === false) throw new Error(r.error || '保存全局设置失败');
        const trayNotes = [];
        try {
          const tr = await api('/api/tray', { method: 'POST', body: { enabled: !!vals.tray.enabled } });
          if (tr.ok === false) trayNotes.push('托盘开关未能切换');
          const ar = await api('/api/tray', { method: 'POST', body: { action: 'autostart', enabled: !!vals.tray.autostart } });
          if (ar.ok === false) trayNotes.push('开机自启设置未完成：' + (ar.error || ar.data?.error || '系统未确认'));
        } catch (e) {
          trayNotes.push('托盘/自启应用提示：' + e.message);
        }
        toast(trayNotes.length ? `设置已保存（${trayNotes.join('；')}）` : '全局设置已保存并生效', trayNotes.length ? 'info' : 'ok');
        await fetchStatus(true);
        S.settings.snapshot = JSON.stringify(readSettingsForm());
        S.settings.dirty = false;
      } else {
        const globalVals = effectiveSettingsFor('global');
        const overrides = {};
        let diffCount = 0;
        for (const f of SETTING_FIELDS) {
          if (f.scope !== 'account') continue;
          const vNew = vals[f.sec][f.key];
          const vGlob = globalVals[f.sec]?.[f.key];
          const same = Array.isArray(vNew) ? JSON.stringify(vNew || []) === JSON.stringify(vGlob || []) : vNew === vGlob;
          if (!same) {
            if (!overrides[f.sec]) overrides[f.sec] = {};
            overrides[f.sec][f.key] = vNew;
            diffCount++;
          }
        }
        const r = await api('/api/accounts/update', {
          method: 'POST',
          body: { id: cur.id, patch: { overrides }, replaceOverrides: true },
        });
        if (r.ok === false) throw new Error(r.error || '保存账号覆盖失败');
        toast(diffCount ? `已保存「${cur.label}」的 ${diffCount} 项独立覆盖，其它账号不受影响` : `已清除「${cur.label}」的差异项，现在与全局设置一致`, 'ok');
        await fetchStatus(true);
        S.settings.snapshot = JSON.stringify(readSettingsForm());
        S.settings.dirty = false;
      }
      applyScopeRules();
      updateDirtyUI();
      renderAutopilot();
    } catch (e) {
      if (errBox) {
        errBox.hidden = false;
        errBox.innerHTML = `<div class="alert-body"><div class="alert-title">保存失败（你的修改仍在表单中）</div><div>${esc(e.message)}</div></div>`;
      }
      toast('保存设置失败：' + e.message, 'error');
    } finally {
      S.settings.saving = false;
      $('btnSave').disabled = false;
      $('btnSave').textContent = '保存设置';
    }
  }

  function renderSkipListSettings() {
    const host = $('skipList');
    if (!host) return;
    const list = S.status?.taskSkips || [];
    const btnClear = $('btnSkipClear');
    if (btnClear) btnClear.disabled = !list.length || S.settings.scope !== 'global';
    if (!list.length) {
      host.innerHTML = `<span class="muted-sm">当前没有全局跳过的任务${S.settings.scope !== 'global' ? '（跳过清单对所有账号统一生效，请到「全局默认」范围管理）' : ''}。</span>`;
      return;
    }
    host.innerHTML = list.map((it) => `<span class="skip-chip"><span>${esc(it.title)}${it.points ? `（+${fmtInt(it.points)}）` : ''}</span><button type="button" data-unskip-key="${esc(it.key)}" title="从全局跳过清单移除，恢复自动处理">恢复</button></span>`).join('');
    $$('[data-unskip-key]', host).forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const r = await api('/api/tasks/unskip', { method: 'POST', body: { key: btn.dataset.unskipKey } });
          if (r.ok === false) throw new Error(r.error || '恢复失败');
          toast('已恢复该任务的自动处理', 'ok');
          await fetchStatus(true);
          renderSkipListSettings();
        } catch (e) {
          btn.disabled = false;
          toast('恢复失败：' + e.message, 'error');
        }
      });
    });
  }

  function renderTrayState() {
    const host = $('trayState');
    if (!host) return;
    const tr = S.status?.tray;
    if (S.settings.scope !== 'global') {
      host.textContent = '托盘与开机自启属于整机全局设置，切换到「全局默认」范围后可修改。';
      return;
    }
    if (!tr || typeof tr !== 'object') { host.textContent = '正在读取托盘进程状态…'; return; }
    const alive = tr.alive || tr.running;
    const parts = [
      `托盘进程：${alive ? '运行中' : (tr.wanted ? '已启用但未检测到运行' : '未启用')}${tr.pid ? `（PID ${tr.pid}）` : ''}`,
      `开机自启注册：${tr.autostartReg ? '已注册' : '未确认或已失效'}`,
    ];
    if (tr.iconError) parts.push(`提示：${tr.iconError}`);
    host.textContent = parts.join(' · ');
  }

  /* ---------------- 备份与存储维护 ---------------- */

  async function loadBackupSection() {
    renderBackupCats();
    renderBackupList();
    if (S.backup.loading) return;
    S.backup.loading = true;
    try {
      const r = await api('/api/backup/list');
      if (r.ok !== false) S.backup.list = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.files) ? r.data.files : []);
      const scan = await api('/api/backup/scan');
      if (scan.ok !== false && Array.isArray(scan.data)) {
        S.backup.defs = scan.data.map((d) => ({ cat: d.cat, label: d.label, desc: d.desc, sensitive: d.sensitive, fileCount: d.fileCount, bytes: d.bytes }));
      }
      renderBackupCats();
      renderBackupList();
    } catch (e) {
      const st = $('backupStatus');
      if (st) { st.className = 'inline-status is-err'; st.textContent = '读取备份列表失败：' + e.message; }
    } finally {
      S.backup.loading = false;
    }
  }

  function renderBackupCats() {
    const host = $('catList');
    if (!host) return;
    const defs = S.backup.defs || [];
    if (!defs.length) {
      host.innerHTML = '<span class="muted-sm">正在读取备份目录分类…</span>';
      return;
    }
    host.innerHTML = defs.map((d) => `
      <label class="cat-item">
        <input type="checkbox" data-bk-cat="${esc(d.cat)}" ${S.backup.selected.has(d.cat) ? 'checked' : ''} />
        <span><div class="cat-item-title">${esc(d.label)}${d.sensitive ? ' <span class="badge warn sm-badge">含 Cookie</span>' : ''}</div>
        <div class="cat-item-sub">${esc(d.desc || '')}${d.fileCount != null ? ` · ${fmtInt(d.fileCount)} 项` : ''}${d.bytes ? ` · ${fmtBytes(d.bytes)}` : ''}</div></span>
      </label>`).join('');
    $$('[data-bk-cat]', host).forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) S.backup.selected.add(cb.dataset.bkCat);
        else S.backup.selected.delete(cb.dataset.bkCat);
        updateBackupTotal();
      });
    });
    updateBackupTotal();
  }

  function updateBackupTotal() {
    const totalBytes = [...S.backup.selected].reduce((sum, c) => sum + (S.backup.defs.find((d) => d.cat === c)?.bytes || 0), 0);
    if ($('catTotal')) $('catTotal').textContent = `已选 ${S.backup.selected.size} 类内容（预估约 ${fmtBytes(totalBytes)}，登录态压缩后体积以实际为准）`;
    const exp = $('btnExport');
    if (exp && !S.backup.exporting) exp.disabled = S.backup.selected.size === 0;
  }

  function renderBackupList() {
    const host = $('backupList');
    if (!host) return;
    const list = S.backup.list || [];
    if (!list.length) {
      host.innerHTML = '<p class="muted-sm">还没有本地备份文件。建议勾选默认项导出一个备份。</p>';
      return;
    }
    host.innerHTML = list.slice(0, 12).map((b) => {
      const name = b.name || b.file || b;
      const size = b.size || 0;
      const mtime = b.mtime || b.createdAt || b.time || '';
      return `<div class="backup-row">
        <div><strong>${esc(name)}</strong> <span class="muted-sm">${size ? fmtBytes(size) : ''} ${mtime ? '· ' + fmtShortTime(mtime) : ''}</span></div>
        <div class="btn-row">
          <button type="button" class="btn sm" data-bk-restore="${esc(name)}">恢复</button>
          <a class="btn sm ghost" href="/api/backup/download?name=${encodeURIComponent(name)}" download>下载</a>
          <button type="button" class="btn sm danger" data-bk-del="${esc(name)}">删除</button>
        </div>
      </div>`;
    }).join('');
    $$('[data-bk-restore]', host).forEach((btn) => btn.addEventListener('click', () => inspectBackupByName(btn.dataset.bkRestore)));
    $$('[data-bk-del]', host).forEach((btn) => btn.addEventListener('click', async () => {
      const name = btn.dataset.bkDel;
      const ok = await confirmDialog({ title: '删除备份文件', desc: `确定删除服务器上的备份文件「${name}」？此操作不影响当前账号与数据。`, confirmText: '删除备份', danger: true });
      if (!ok) return;
      try {
        const r = await api('/api/backup/delete', { method: 'POST', body: { name } });
        if (r.ok === false) throw new Error(r.error || '删除失败');
        toast('备份文件已删除', 'ok');
        loadBackupSection();
      } catch (e) { toast('删除失败：' + e.message, 'error'); }
    }));
  }

  async function startBackupExport(cats = null) {
    if (S.backup.exporting) return;
    const useCats = cats || [...S.backup.selected];
    if (!useCats.length) { toast('请至少勾选一类备份内容', 'info'); return; }
    S.backup.exporting = true;
    $('btnExport').disabled = true;
    $('btnExport').textContent = '正在导出…';
    const wrap = $('backupProgressWrap');
    const bar = $('backupProgressBar');
    if (wrap) wrap.hidden = false;
    if (bar) bar.style.width = '4%';
    const st = $('backupStatus');
    if (st) { st.className = 'inline-status'; st.textContent = '正在打包备份，浏览器登录目录较大时可能需要几分钟，请不要关闭服务…'; }
    try {
      const r = await api('/api/backup/export', { method: 'POST', body: { name: $('backupName')?.value.trim() || '', cats: useCats }, timeoutMs: 60000 });
      if (r.ok === false || !r.data?.taskId) throw new Error(r.error || '无法启动导出任务');
      const taskId = r.data.taskId;
      const startedAt = Date.now();
      let finished = false;
      while (!finished && Date.now() - startedAt < 10 * 60 * 1000) {
        await new Promise((res) => setTimeout(res, 1500));
        const pr = await api(`/api/backup/progress?task=${encodeURIComponent(taskId)}`);
        const d = pr.data || {};
        if (bar && d.total) bar.style.width = `${Math.min(98, Math.max(4, Math.round((d.done / d.total) * 100)))}%`;
        if (st) st.textContent = `导出中：${d.stage || ''}${d.current ? ' · ' + d.current : ''}${d.total ? `（${d.done || 0}/${d.total}）` : ''}`;
        if (d.state === 'done') {
          finished = true;
          if (bar) bar.style.width = '100%';
          if (st) { st.className = 'inline-status is-ok'; st.innerHTML = `备份已生成：<strong>${esc(d.name)}</strong>（${fmtBytes(d.size)}） · <a href="/api/backup/download?name=${encodeURIComponent(d.name)}" download>点击下载到电脑</a>`; }
          toast(`备份已生成：${d.name}`, 'ok');
        } else if (d.state === 'failed') {
          finished = true;
          throw new Error(d.error || '备份打包失败');
        }
      }
      if (!finished) throw new Error('导出超时未完成，可在备份列表稍后查看');
      await loadBackupSection();
    } catch (e) {
      if (st) { st.className = 'inline-status is-err'; st.textContent = '备份导出失败：' + e.message; }
      toast('备份失败：' + e.message, 'error');
    } finally {
      S.backup.exporting = false;
      $('btnExport').disabled = S.backup.selected.size === 0;
      $('btnExport').textContent = '导出备份';
      setTimeout(() => { if (wrap) wrap.hidden = true; }, 4000);
    }
  }

  async function handleBackupFileUpload(file) {
    if (!file) return;
    const st = $('backupStatus');
    if (st) { st.className = 'inline-status'; st.textContent = `正在上传并校验「${file.name}」…`; }
    try {
      const r = await api(`/api/backup/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', raw: file, contentType: 'application/octet-stream', timeoutMs: 300000,
      });
      if (r.ok === false) throw new Error(r.error || '备份文件校验失败');
      toast('备份上传成功，请核对下方预览后确认恢复', 'ok');
      showBackupRestorePreview(r.data.name, r.data.preview, r.data.size);
      await loadBackupSection();
    } catch (e) {
      if (st) { st.className = 'inline-status is-err'; st.textContent = '导入失败：' + e.message + '（请确认文件是由本工具导出的 .zip 备份）'; }
      toast('导入备份失败：' + e.message, 'error');
    }
  }

  async function inspectBackupByName(name) {
    try {
      const r = await api(`/api/backup/inspect?name=${encodeURIComponent(name)}`);
      if (r.ok === false) throw new Error(r.error || '读取备份失败');
      showBackupRestorePreview(name, r.data?.preview || r.data, null);
      const box = $('backupRestoreBox');
      if (box) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (e) {
      toast('读取备份预览失败：' + e.message, 'error');
    }
  }

  function showBackupRestorePreview(name, preview, size) {
    const box = $('backupRestoreBox');
    if (!box) return;
    box.hidden = false;
    const m = preview?.manifest || {};
    const availCats = Array.isArray(m.categories) && m.categories.length ? m.categories : Object.keys(preview?.counts || {});
    const labelMap = Object.fromEntries(S.backup.defs.map((d) => [d.cat, d.label]));
    const catChoices = availCats.length ? availCats : Object.keys(labelMap);
    box.innerHTML = `
      <h4>备份恢复预览：${esc(name)}</h4>
      <div class="muted-sm">创建时间：${m.createdAt ? esc(fmtDateTime(m.createdAt)) : '未知'}${size ? ` · 大小 ${fmtBytes(size)}` : ''} · 格式版本 ${esc(m.version || '—')}</div>
      <div class="sub-title" style="margin-top:10px">选择要恢复的内容类别（未勾选的不受影响）</div>
      <div class="cat-list">${catChoices.map((c) => `
        <label class="cat-item"><input type="checkbox" data-restore-cat="${esc(c)}" checked /><span><div class="cat-item-title">${esc(labelMap[c] || c)}</div><div class="cat-item-sub">包内相关条目：${preview?.counts?.[c] != null ? preview.counts[c] : '—'}</div></span></label>`).join('')}</div>
      <div class="form-row" style="margin-top:8px">
        <span class="form-label">恢复方式</span>
        <div class="field-stack">
          <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer"><input type="radio" name="restoreModeRadio" value="merge" checked style="position:static;opacity:1;width:16px;height:16px;min-height:0;margin-top:3px" /><span class="switch-label"><strong>合并恢复（推荐）</strong>：保留现有账号，把备份里的账号与记录合进来</span></label>
          <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer"><input type="radio" name="restoreModeRadio" value="overwrite" style="position:static;opacity:1;width:16px;height:16px;min-height:0;margin-top:3px" /><span class="switch-label"><strong>覆盖恢复</strong>：用备份中的设置/状态覆盖同名内容（更彻底，请谨慎）</span></label>
          <div class="btn-row" style="margin-top:8px"><button type="button" class="btn primary" id="btnDoRestore">执行恢复</button><button type="button" class="btn ghost" id="btnCancelRestore">取消预览</button></div>
          <div id="restoreResultMsg" class="inline-status"></div>
        </div>
      </div>`;
    $('btnCancelRestore')?.addEventListener('click', () => { box.hidden = true; });
    $('btnDoRestore')?.addEventListener('click', async () => {
      const cats = $$('[data-restore-cat]', box).filter((cb) => cb.checked).map((cb) => cb.dataset.restoreCat);
      if (!cats.length) { toast('请至少勾选一类要恢复的内容', 'info'); return; }
      const mode = box.querySelector('input[name="restoreModeRadio"]:checked')?.value || 'merge';
      const ok = await confirmDialog({
        title: mode === 'overwrite' ? '确认覆盖恢复？' : '确认合并恢复？',
        desc: `将从「${name}」恢复 ${cats.length} 类内容。${mode === 'overwrite' ? '同名账号设置与记录可能被备份内容覆盖。' : '已有同名账号会保留并合并配置。'}${cats.includes('profiles') ? '包含浏览器登录态（Cookie），恢复后请重新验证登录状态。' : ''}`,
        confirmText: '开始恢复',
      });
      if (!ok) return;
      const btn = $('btnDoRestore');
      btn.disabled = true; btn.textContent = '恢复中…';
      const msg = $('restoreResultMsg');
      try {
        const r = await api('/api/backup/restore', { method: 'POST', body: { name, mode, cats }, timeoutMs: 300000 });
        if (r.ok === false) throw new Error(r.error || '恢复失败');
        if (msg) { msg.className = 'inline-status is-ok'; msg.textContent = '恢复完成！账号列表与状态已刷新。'; }
        toast('备份恢复完成', 'ok');
        await fetchStatus(true);
        renderAccountTabs();
        renderDashboard();
        populateSettingsForm();
        loadBackupSection();
      } catch (e) {
        if (msg) { msg.className = 'inline-status is-err'; msg.textContent = '恢复失败：' + e.message; }
        toast('恢复失败：' + e.message, 'error');
      } finally {
        btn.disabled = false; btn.textContent = '执行恢复';
      }
    });
  }

  async function loadStorageSection() {
    const host = $('storageList');
    if (!host) return;
    try {
      const r = await api('/api/storage');
      const d = r.data || {};
      const logs = d.logs || {};
      const shots = d.screenshots || {};
      const hist = d.history || {};
      const items = [
        { key: 'logs', label: `运行日志文件（${logs.files || 0} 个，约 ${fmtBytes(logs.bytes || 0)}）` },
        { key: 'screenshots', label: `异常截图文件（${shots.files || 0} 张，约 ${fmtBytes(shots.bytes || 0)}）` },
        { key: 'history', label: `历史执行记录（共 ${hist.entries || 0} 条，约 ${fmtBytes(hist.bytes || 0)}）` },
      ];
      host.innerHTML = items.map((it) => `
        <div class="storage-row">
          <label><input type="checkbox" data-storage-target="${it.key}" /><span><strong>${esc(it.label)}</strong></span></label>
        </div>`).join('') + `
        <div class="btn-row" style="margin-top:10px">
          <label class="switch switch-inline" style="min-height:28px"><input type="checkbox" id="storageIncludeToday" /><span class="track" aria-hidden="true"></span><span class="switch-label">连今天产生的记录也一起清理（默认保留今天）</span></label>
          <button type="button" class="btn sm danger" id="btnClearStorage">清理勾选项</button>
        </div>`;
      $('btnClearStorage')?.addEventListener('click', async () => {
        const targets = $$('[data-storage-target]:checked', host).map((cb) => cb.dataset.storageTarget);
        if (!targets.length) { toast('请先勾选要清理的存储类别', 'info'); return; }
        const includeToday = !!$('storageIncludeToday')?.checked;
        const ok = await confirmDialog({
          title: '确认清理本地存储？',
          desc: `将永久删除勾选的：${targets.map((t) => ({ logs: '日志文件', screenshots: '截图文件', history: '历史执行记录' })[t]).join('、')}。${includeToday ? '（已勾选连今天一起清理）' : ''}建议先导出备份。`,
          confirmText: '永久删除',
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await api('/api/storage/clear', { method: 'POST', body: { targets, includeToday } });
          if (res.ok === false) throw new Error(res.error || '清理失败');
          toast('本地存储清理完成', 'ok');
          loadStorageSection();
        } catch (e) { toast('清理失败：' + e.message, 'error'); }
      });
    } catch (e) {
      host.innerHTML = `<p class="muted-sm">读取存储信息失败：${esc(e.message)}</p>`;
    }
  }

  /* ---------------- 历史记录页 ---------------- */

  async function loadHistory(append = false) {
    if (!append) { S.historyPage = 1; S.history = []; }
    const all = !!$('historyAll')?.checked;
    const targetIds = all ? accountsList().map((a) => a.id) : (currentAccount() ? [currentAccount().id] : []);
    const key = targetIds.join(',');
    S.historyCacheKey = key;
    if (!targetIds.length) { S.history = []; return; }
    try {
      const fetched = await Promise.all(targetIds.map(async (id) => {
        try {
          const r = await api(`/api/history?account=${encodeURIComponent(id)}`);
          const arr = Array.isArray(r.data) ? r.data : [];
          S.ui.histCache[id] = arr;
          return arr;
        } catch { return S.ui.histCache[id] || []; }
      }));
      if (key !== S.historyCacheKey) return;
      const merged = fetched.flat().filter(Boolean);
      merged.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
      S.history = merged;
    } catch (e) {
      toast('加载历史记录失败：' + e.message, 'error');
    }
  }

  function filteredHistory() {
    const status = $('historyStatus')?.value || 'all';
    const range = $('historyRange')?.value || 'all';
    const kw = ($('historyKeyword')?.value || '').trim().toLowerCase();
    const sortAsc = $('historySort')?.value === 'asc';
    const now = Date.now();
    const rangeMs = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }[range] || Infinity;
    const list = S.history.filter((h) => {
      const cls = classifyRun(h).key;
      if (status !== 'all' && cls !== status) return false;
      if (rangeMs !== Infinity && now - new Date(h.startedAt || 0).getTime() > rangeMs) return false;
      if (kw) {
        const hay = `${h.accountLabel || ''} ${h.message || ''} ${(h.manualTasks || []).map((t) => t.title).join(' ')} ${localDateKey(h.startedAt)}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    if (sortAsc) list.reverse();
    return list;
  }

  function renderHistory() {
    const all = !!$('historyAll')?.checked;
    const cur = currentAccount();
    if ($('historyAccount')) $('historyAccount').textContent = all ? `正在显示全部 ${accountsList().length} 个账号的记录` : `仅显示当前选中账号：${cur ? cur.label : '—'}`;
    const list = filteredHistory();
    const perPage = 30;
    const pageCount = Math.max(1, S.historyPage || 1);
    const shown = list.slice(0, pageCount * perPage);
    if ($('historySummary')) {
      const succ = list.filter((h) => classifyRun(h).key === 'success').length;
      const part = list.filter((h) => classifyRun(h).key === 'partial').length;
      const fail = list.filter((h) => classifyRun(h).key === 'failed').length;
      $('historySummary').textContent = `筛选出 ${list.length} 条：成功加分 ${succ} · 部分完成/未加分 ${part} · 失败 ${fail}${shown.length < list.length ? ` · 当前显示前 ${shown.length} 条` : ''}`;
    }
    const host = $('historyList');
    if (!host) return;
    if (!shown.length) {
      host.innerHTML = `<div class="empty-box"><div>没有符合当前筛选条件的历史记录。</div><div class="btn-row"><button type="button" class="btn sm" id="btnResetEmpty">清空筛选条件</button></div></div>`;
      $('btnResetEmpty')?.addEventListener('click', resetHistoryFilters);
      if ($('btnHistoryMore')) $('btnHistoryMore').hidden = true;
      return;
    }
    const groups = new Map();
    for (const h of shown) {
      const key = localDateKey(h.startedAt);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(h);
    }
    if (!S.ui.openHistDays) {
      S.ui.openHistDays = new Set([...groups.keys()].slice(0, 2));
    }
    host.innerHTML = [...groups.entries()].map(([key, items]) => {
      const open = S.ui.openHistDays.has(key);
      return `<details class="hist-day" data-hday="${esc(key)}" ${open ? 'open' : ''}>
        <summary><span>${esc(fmtDayLabel(key))}（${items.length} 条）</span><span class="muted-sm">${esc(key)}</span></summary>
        <div class="hist-day-body">${items.map((h) => historyItemHTML(h, list.indexOf(h))).join('')}</div>
      </details>`;
    }).join('');
    $$('[data-hday]', host).forEach((det) => {
      det.addEventListener('toggle', () => {
        if (det.open) S.ui.openHistDays.add(det.dataset.hday);
        else S.ui.openHistDays.delete(det.dataset.hday);
      });
    });
    $$('[data-hact]', host).forEach((btn) => btn.addEventListener('click', () => {
      const [act, idx] = btn.dataset.hact.split(':');
      const h = list[Number(idx)];
      if (!h) return;
      if (act === 'shot') openScreenshotModal(h);
      else if (act === 'acc') {
        const acc = accountsList().find((a) => a.id === h.accountId || a.label === h.accountLabel);
        if (acc) selectAccount(acc.id);
      }
    }));
    if ($('btnHistoryMore')) $('btnHistoryMore').hidden = shown.length >= list.length;
  }

  function historyItemHTML(h, idx) {
    const cls = classifyRun(h);
    const trig = h.trigger === 'manual' ? '手动' : (h.trigger === 'autopilot' ? '自动补跑' : esc(h.trigger || '任务'));
    const dur = h.endedAt && h.startedAt ? fmtDuration(new Date(h.endedAt) - new Date(h.startedAt)) : '';
    return `<div class="hist-item">
      <div class="hist-top">
        <span class="hist-time">${esc(fmtTime(h.startedAt))}</span>
        <span class="hist-acc">${esc(h.accountLabel || '未知账号')}</span>
        <span class="muted-sm">${trig}${dur ? ' · 用时 ' + dur : ''}</span>
        <span class="badge ${cls.badge}" title="${esc(cls.label)}">${esc(cls.label)}</span>
      </div>
      <div class="hist-nums">
        <span>积分变化：<strong>${esc(runGainText(h))}</strong>${h.pointsBefore != null && h.pointsAfter != null ? `（${fmtInt(h.pointsBefore)} → ${fmtInt(h.pointsAfter)}）` : ''}</span>
        <span>搜索 ${fmtInt(h.searches || 0)} 次</span>
        ${h.dailySet ? `<span>每日任务完成 ${fmtInt(h.dailySet.completed || 0)}${h.dailySet.failed ? ` / 未生效 ${fmtInt(h.dailySet.failed)}` : ''}</span>` : ''}
      </div>
      ${h.message ? `<div class="hist-sub">${esc(String(h.message).slice(0, 300))}</div>` : ''}
      <div class="hist-actions">
        ${h.screenshot ? `<button type="button" class="btn sm" data-hact="shot:${idx}">查看失败截图</button>` : ''}
        ${$('historyAll')?.checked ? `<button type="button" class="btn sm ghost" data-hact="acc:${idx}">切到此账号</button>` : ''}
      </div>
    </div>`;
  }

  function openScreenshotModal(h) {
    const url = `/api/screenshot?account=${encodeURIComponent(h.accountId || '')}&file=${encodeURIComponent(h.screenshot)}`;
    openModal({
      title: `执行截图 · ${h.accountLabel || ''} ${fmtTime(h.startedAt)}`,
      desc: '截图由后端按账号目录严格校验后提供。如果截图文件已被清理，图片将无法显示。',
      extraHTML: `<div style="margin-top:12px;background:#0b1020;border-radius:8px;padding:8px;text-align:center"><img id="shotModalImg" src="${url}" alt="执行时的页面截图" style="max-width:100%;height:auto;border-radius:6px;display:block;margin:0 auto" /><p id="shotLoadErr" class="inline-status is-err" hidden style="margin-top:8px">截图加载失败：文件可能已被清理或路径失效。</p></div>`,
      onMount: () => {
        const img = $('shotModalImg');
        if (img) img.addEventListener('error', () => { img.style.display = 'none'; if ($('shotLoadErr')) $('shotLoadErr').hidden = false; });
      },
      buttons: [
        { label: '关闭', value: null, cls: '' },
        { label: '在新窗口打开原图', value: 'open', cls: 'primary', stay: true, onClick: () => { window.open(url, '_blank'); } },
      ],
    });
  }

  function resetHistoryFilters() {
    if ($('historyStatus')) $('historyStatus').value = 'all';
    if ($('historyRange')) $('historyRange').value = 'all';
    if ($('historyKeyword')) $('historyKeyword').value = '';
    if ($('historySort')) $('historySort').value = 'desc';
    S.historyPage = 1;
    renderHistory();
  }

  /* ---------------- 运行日志页 ---------------- */

  async function loadLogs() {
    try {
      const r = await api('/api/logs');
      const arr = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.logs) ? r.data.logs : []);
      S.logs = arr.map(normalizeLogEntry);
      S.logsLoaded = true;
      if (S.logs.length > 800) S.logs = S.logs.slice(-800);
    } catch (e) {
      if (!e.network) toast('读取日志失败：' + e.message, 'error');
    }
    renderLogs();
  }

  function normalizeLogEntry(entry) {
    const msg = entry.message ?? entry.msg ?? entry.text ?? '';
    const level = entry.level || 'info';
    const time = entry.time || (entry.at ? fmtDateTime(entry.at) : fmtDateTime(Date.now()));
    return { time, level, message: String(msg) };
  }

  function renderLogs(appendOnly = false) {
    const box = $('logBox');
    if (!box) return;
    if (appendOnly) {
      const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      const startIdx = Math.max(0, S.logs.length - 40);
      let html = '';
      for (let i = startIdx; i < S.logs.length; i++) {
        const l = S.logs[i];
        if (logMatchesFilter(l) && l._idx !== undefined && Number(box.dataset.renderedCount || 0) < l._idx + 1) {
          html += logLineHTML(l);
          box.dataset.renderedCount = String(l._idx + 1);
        }
      }
      if (html) box.insertAdjacentHTML('beforeend', html);
      while (box.children.length > 700) box.removeChild(box.firstChild);
      if (wasBottom) box.scrollTop = box.scrollHeight;
      return;
    }
    const filtered = S.logs.filter(logMatchesFilter);
    S.logs.forEach((l, i) => { l._idx = i; });
    box.dataset.renderedCount = String(S.logs.length);
    box.innerHTML = filtered.length ? filtered.map(logLineHTML).join('') : '<div class="muted-sm" style="padding:14px">当前筛选条件下暂无日志。</div>';
    if ($('logMeta')) $('logMeta').textContent = `共 ${S.logs.length} 条缓冲日志 · 当前显示 ${filtered.length} 条 · 完整日志保存在 data/logs/`;
    box.scrollTop = box.scrollHeight;
  }

  function logMatchesFilter(l) {
    const lv = $('logLevel')?.value || '';
    if (lv === 'warn+' && !(l.level === 'warn' || l.level === 'error')) return false;
    if (lv === 'error' && l.level !== 'error') return false;
    const kw = ($('logKeyword')?.value || '').trim().toLowerCase();
    if (kw && !String(l.message).toLowerCase().includes(kw) && !String(l.level).toLowerCase().includes(kw)) return false;
    return true;
  }

  function logLineHTML(l) {
    const tagMap = { info: 'INFO', warn: 'WARN', error: 'ERROR', success: 'OK', step: 'STEP', debug: 'DEBUG' };
    const cls = l.level === 'error' ? 'error' : (l.level === 'warn' ? 'warn' : (l.level === 'success' ? 'success' : 'info'));
    return `<div class="log-line ${cls}"><span class="log-time">${esc(l.time)}</span><span class="log-tag">${esc(tagMap[l.level] || l.level.toUpperCase())}</span><span class="log-msg">${esc(l.message)}</span></div>`;
  }

  /* ---------------- 状态同步、SSE 实时推送与断线兜底轮询 ---------------- */

  function applyIncomingStatus(next) {
    if (!next || typeof next !== 'object') return;
    if (!next.accounts && next.data && next.data.accounts) next = next.data;
    if (!Array.isArray(next.accounts)) return;
    const prev = S.status;
    S.status = next;
    setServerOnline(true);
    ensureCurrentAccount();
    populateBrowserSelect(next);

    if (prev?.running && !next.running) {
      for (const [k, t] of S.pendingStart.entries()) {
        if (k.startsWith('run:')) { clearTimeout(t); S.pendingStart.delete(k); }
      }
      S.ui.histCache = {};
      if (S.view === 'history') loadHistory().then(renderHistory);
    }
    renderAccountTabs();

    if (S.view === 'dashboard') {
      const cur = currentAccount();
      renderDashboardAlerts(cur);
      renderDashboardKpis(cur);
      renderRunLiveBanner();
      renderSnapshotCard(cur);
      renderLastRunCard(cur);
      renderRecentList(cur);
      renderDashActionStates(cur);
    } else if (S.view === 'accounts') {
      const busyUi = $('accountList')?.querySelector('.inline-rename') || $('accountList')?.querySelector('.menu-pop:not([hidden])');
      if (!busyUi) renderAccounts();
      else {
        for (const a of next.accounts) {
          const card = $('accountList')?.querySelector(`[data-acc-card="${CSS.escape(a.id)}"]`);
          if (card) updateAccountButtonsInCard(card, a);
        }
      }
    } else if (S.view === 'settings') {
      const typing = $('settingsForm')?.contains(document.activeElement);
      if (!S.settings.dirty && !typing && !S.settings.saving && !S.backup.exporting) populateSettingsForm();
      else if (!S.settings.dirty) renderTrayState();
    }
    if (!(S.view === 'autopilot' && $('autoCard')?.contains(document.activeElement))) renderAutopilot();
  }

  function populateBrowserSelect(st) {
    const sel = $('browser_kind');
    const tip = $('browserTip');
    const list = st?.browsers;
    if (Array.isArray(list) && list.length && sel) {
      const prevVal = sel.value;
      const items = list.map((b) => typeof b === 'string' ? { kind: b, label: b, available: true } : b);
      const keepSelected = items.filter((b) => b.kind === prevVal || b.available !== false || b.installed !== false);
      sel.innerHTML = keepSelected.map((b) => {
        const val = b.kind || b.id || b.value;
        const label = b.label || b.name || val;
        return `<option value="${esc(val)}">${esc(label)}</option>`;
      }).join('');
      if (prevVal && items.some((b) => (b.kind || b.id) === prevVal)) sel.value = prevVal;
      if (tip) {
        const names = items.filter((b) => b.available !== false && b.installed !== false).map((b) => b.label || b.name || b.kind);
        tip.textContent = names.length ? `本机检测到可用浏览器：${names.join('、')}。修改后下次启动浏览器时生效。` : '未检测到列表中的第三方浏览器时，将自动回退使用系统自带 Edge。';
      }
    } else if (tip) {
      tip.textContent = '默认使用系统自带的 Microsoft Edge，也可在列表中选择 Chrome 或 Chromium。';
    }
  }

  async function fetchStatus(silent = true) {
    try {
      const r = await api('/api/status', { timeoutMs: 25000 });
      applyIncomingStatus(r.data || r);
      return S.status;
    } catch (e) {
      if (!silent && !e.network) toast('刷新状态失败：' + e.message, 'error');
      return null;
    }
  }

  async function bootRefresh() {
    await fetchStatus(true);
    if (S.view === 'history') { await loadHistory(); renderHistory(); }
  }

  function setSseIndicators(ok) {
    S.sseOk = ok;
    const btn = $('btnReconnectSse');
    if (btn) btn.hidden = ok;
    const warn = $('logSseWarn');
    if (warn) warn.hidden = ok || !S.sseEverConnected;
  }

  function connectSse() {
    if (S.sse) { try { S.sse.close(); } catch { /* 忽略 */ } S.sse = null; }
    if (S.sseTimer) { clearTimeout(S.sseTimer); S.sseTimer = null; }
    if (typeof EventSource !== 'function') { startPollingFallback(); return; }
    let es;
    try { es = new EventSource('/api/events'); } catch { startPollingFallback(); return; }
    S.sse = es;

    es.onopen = () => {
      S.sseEverConnected = true;
      setSseIndicators(true);
      setServerOnline(true);
      fetchStatus(true);
    };
    es.onerror = () => {
      setSseIndicators(false);
      startPollingFallback();
      if (es.readyState === EventSource.CLOSED && S.sse === es) {
        S.sseTimer = setTimeout(() => connectSse(), 5000);
      }
    };
    es.addEventListener('status', (ev) => {
      setSseIndicators(true);
      try { applyIncomingStatus(JSON.parse(ev.data)); } catch { /* 忽略坏包 */ }
    });
    es.addEventListener('log', (ev) => {
      setSseIndicators(true);
      try {
        const entry = JSON.parse(ev.data);
        const norm = normalizeLogEntry(entry);
        norm._idx = S.logs.length;
        S.logs.push(norm);
        if (S.logs.length > 900) S.logs.splice(0, S.logs.length - 900);
        if (S.logsLoaded && S.view === 'logs') {
          const box = $('logBox');
          if (logMatchesFilter(norm) && box) {
            if (!box.querySelector('.log-line')) box.innerHTML = '';
            const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
            box.insertAdjacentHTML('beforeend', logLineHTML(norm));
            while (box.children.length > 700) box.removeChild(box.firstChild);
            if (wasBottom) box.scrollTop = box.scrollHeight;
            box.dataset.renderedCount = String(S.logs.length);
          }
          if ($('logMeta')) $('logMeta').textContent = `共 ${S.logs.length} 条缓冲日志 · 实时推送已连接 · 完整日志保存在 data/logs/`;
        }
      } catch { /* 忽略 */ }
    });
    es.addEventListener('notice', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const t = Date.now();
        if (S._lastNotice && S._lastNotice.msg === d.message && t - S._lastNotice.at < 4000) return;
        S._lastNotice = { msg: d.message, at: t };
        toast(d.message, d.level === 'error' ? 'error' : (d.level === 'success' ? 'ok' : 'info'));
      } catch { /* 忽略 */ }
    });
  }

  function startPollingFallback() {
    if (S.pollTimer) return;
    S.pollTimer = setInterval(async () => {
      if (S.sseOk) { clearInterval(S.pollTimer); S.pollTimer = null; return; }
      if (!document.hidden) {
        await fetchStatus(true);
        if (S.view === 'logs' && !S.sseOk) loadLogs();
      }
    }, 8000);
  }

  /* ---------------- 事件绑定与启动 ---------------- */

  async function changeSettingsScope(rawVal) {
    const val = String(rawVal || 'global');
    const nextScope = val.startsWith('acc:') ? 'account' : 'global';
    const nextAccId = nextScope === 'account' ? val.slice(4) : null;
    const curTargetId = S.settings.scope === 'account' ? scopeAccount()?.id : null;
    if (nextScope === S.settings.scope && nextAccId === curTargetId) return;
    if (S.settings.dirty) {
      const r = await confirmDialog({
        title: '切换保存范围并放弃未保存修改？',
        desc: '全局与账号覆盖相互独立，切换后会重新载入目标范围已保存的设置值。',
        confirmText: '放弃并切换', cancelText: '留在当前范围',
      });
      if (!r) { updateScopeSelectLabel(); return; }
    }
    S.settings.scope = nextScope;
    S.settings.scopeAccId = nextAccId;
    S.settings.dirty = false;
    updateScopeSelectLabel();
    populateSettingsForm();
  }

  function bindSettingsEvents() {
    $('scopeSelect')?.addEventListener('change', (e) => changeSettingsScope(e.target.value));
    $('btnAccountSettings')?.addEventListener('click', () => {
      const cur = currentAccount();
      if (cur) openAccountSettings(cur.id);
      else toast('还没有账号，请先添加账号', 'info');
    });
    $('settingsForm')?.addEventListener('submit', (e) => { e.preventDefault(); saveSettingsForm(); });
    $('btnDirtySave')?.addEventListener('click', () => saveSettingsForm());
    const discard = () => { populateSettingsForm(); toast('已放弃未保存的修改，恢复到最近保存的值', 'info', { duration: 3500 }); };
    $('btnDiscard')?.addEventListener('click', discard);
    $('btnDiscardBar')?.addEventListener('click', discard);

    const form = $('settingsForm');
    if (form) {
      form.addEventListener('input', (e) => {
        if (e.target.closest('[data-ignore-dirty]')) return;
        S.settings.dirty = true;
        updateDirtyUI();
      });
      form.addEventListener('change', (e) => {
        const id = e.target.id;
        if (e.target.closest('[data-ignore-dirty]')) return;
        if (id === 'browser_headless' && e.target.checked) {
          const keep = $('advanced_keepOpen');
          if (keep && !keep.disabled && keep.checked) {
            keep.checked = false;
            if ($('browserMutexHint')) $('browserMutexHint').textContent = '已按互斥规则自动取消「执行后保留浏览器窗口」（后台隐藏窗口与执行后保留可见窗口不会同时开启）。';
          } else if (keep && keep.disabled && keep.checked && $('browserMutexHint')) {
            $('browserMutexHint').textContent = '注意：全局「执行后保留窗口」当前为开启状态，请在「全局默认」范围关闭后再使用无头模式，二者不会同时生效。';
          }
        } else if (id === 'advanced_keepOpen' && e.target.checked) {
          const hl = $('browser_headless');
          if (hl && !hl.disabled && hl.checked) {
            hl.checked = false;
            if ($('browserMutexHint')) $('browserMutexHint').textContent = '已按互斥规则自动取消「后台无窗口运行」。';
          } else if (hl && hl.disabled && hl.checked && $('browserMutexHint')) {
            $('browserMutexHint').textContent = '注意：当前账号覆盖了「后台无窗口运行」，开启全局保留窗口对该账号不会同时生效。';
          }
        }
        if (id === 'tasks_enabled') updateTasksEnabledUI();
        if (id === 'search_querySource') updateCustomQueriesVisibility();
        e.target.classList.remove('is-invalid');
        S.settings.dirty = true;
        updateDirtyUI();
      });
    }

    // summary 内的主开关点击不折叠 details
    const swWrap = $('summarySwitchWrap');
    if (swWrap) {
      swWrap.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        e.preventDefault();
        e.stopPropagation();
        const cb = $('tasks_enabled');
        if (cb && !cb.disabled) {
          cb.checked = !cb.checked;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      swWrap.addEventListener('keydown', (e) => e.stopPropagation());
    }

    $('btnReset')?.addEventListener('click', async () => {
      const isAcc = S.settings.scope === 'account';
      const r = await confirmDialog({
        title: '把表单恢复为出厂默认值？',
        desc: `点击「填入默认值」后，表单中的 autopilot 参数、搜索参数、任务开关和浏览器设置会替换为本工具出厂默认值并标记为未保存${isAcc ? '（仅当前账号范围保存时只会写入与全局不同的覆盖项）' : ''}。不会删除账号、不会清空全局跳过清单。你需要再点击「保存设置」才会真正写入生效，也可以点「放弃更改」还原。`,
        confirmText: '填入默认值', cancelText: '取消',
      });
      if (!r) return;
      populateSettingsForm(true);
      S.settings.dirty = true;
      updateDirtyUI();
      toast('已把出厂默认值填入表单（尚未写入，请点击「保存设置」生效）', 'info', { duration: 7000 });
    });

    $('btnSkipClear')?.addEventListener('click', async () => {
      const list = S.status?.taskSkips || [];
      if (!list.length) return;
      const r = await confirmDialog({ title: '清空全局跳过清单？', desc: `将把全部 ${list.length} 项全局跳过的任务恢复为自动处理（对所有账号生效）。`, confirmText: '清空清单' });
      if (!r) return;
      for (const it of list) {
        try { await api('/api/tasks/unskip', { method: 'POST', body: { key: it.key } }); } catch { /* 单项失败继续 */ }
      }
      await fetchStatus(true);
      renderSkipListSettings();
      toast('全局跳过清单已清空', 'ok');
    });

    const trayStatusMsg = (txt, isErr = false) => {
      const el = $('trayActionStatus');
      if (el) { el.textContent = txt; el.style.color = isErr ? '#ff8585' : ''; }
    };
    $('btnTrayRestart')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      trayStatusMsg('正在重启托盘进程…');
      try {
        const r = await api('/api/tray', { method: 'POST', body: { action: 'restart' }, timeoutMs: 60000 });
        const d = r.data || {};
        trayStatusMsg(r.ok === false ? (r.error || '重启托盘失败') : (d.alive ? `托盘已重启（PID ${d.pid || '—'}）` : (d.iconError || '托盘尚未拉起，可稍后再看')));
        await fetchStatus(true);
      } catch (err) { trayStatusMsg('重启托盘失败：' + err.message, true); }
      finally { btn.disabled = false; }
    });
    $('btnTrayAutostart')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      trayStatusMsg('正在重新注册开机自启…');
      try {
        const r = await api('/api/tray', { method: 'POST', body: { action: 'autostart', enabled: true } });
        trayStatusMsg(r.ok === false ? (r.error || '注册未生效') : '开机自启已重新注册');
        if ($('tray_autostart') && r.ok !== false) { $('tray_autostart').checked = true; }
        await fetchStatus(true);
      } catch (err) { trayStatusMsg('注册失败：' + err.message, true); }
      finally { btn.disabled = false; }
    });

    $('btnExport')?.addEventListener('click', () => startBackupExport());
    $('backupFileInput')?.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      handleBackupFileUpload(f);
      e.target.value = '';
    });
    $('btnRefreshStorage')?.addEventListener('click', () => loadStorageSection());
  }

  function bindGlobalEvents() {
    $$('.nav-btn[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    $('btnApSweepAll')?.addEventListener('click', (e) => doCheckNow(e.currentTarget));
    $('btnApGoSettings')?.addEventListener('click', () => {
      switchView('settings');
      const det = document.querySelector('details[data-group="autopilot"]');
      if (det) {
        det.open = true;
        S.settings.opened.add(det.dataset.group);
        setTimeout(() => det.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
      }
    });
    $('btnNavToggle')?.addEventListener('click', () => openMobileNav(!document.body.classList.contains('nav-open')));
    $('navBackdrop')?.addEventListener('click', () => openMobileNav(false));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.body.classList.contains('nav-open')) openMobileNav(false);
    });

    $('btnRun')?.addEventListener('click', () => { const cur = currentAccount(); if (cur) doRunAccount(cur.id); });
    $('btnRunAll')?.addEventListener('click', () => doRunAll());
    $('btnCancel')?.addEventListener('click', () => confirmCancelRun());
    $('autoEnabled')?.addEventListener('change', (e) => toggleAutopilot(e.target.checked, e.target));

    $$('#view-dashboard [data-dash-act]').forEach((item) => {
      item.addEventListener('click', () => {
        const act = item.dataset.dashAct;
        const cur = currentAccount();
        if (act === 'check-now') doCheckNow(item);
        else if (act === 'login') { if (cur) doLogin(cur.id, true); else toast('还没有可登录的账号', 'info'); }
        else if (act === 'refresh') { if (cur) doRefresh(cur.id, item); else toast('还没有可刷新的账号', 'info'); }
        else if (act === 'open') { if (cur) openForAccount(cur.id, 'https://rewards.bing.com/earn'); }
      });
    });
    $('btnMoreHistory')?.addEventListener('click', () => switchView('history'));

    $('btnReconnectSse')?.addEventListener('click', () => {
      connectSse();
      fetchStatus(true);
      toast('正在尝试重新连接实时推送…', 'info', { duration: 3000 });
    });
    $('btnReconnectLogsInline')?.addEventListener('click', () => {
      connectSse();
      loadLogs();
    });

    // 历史筛选
    ['historyStatus', 'historyRange', 'historySort'].forEach((id) => {
      $(id)?.addEventListener('change', () => { S.historyPage = 1; renderHistory(); });
    });
    $('historyKeyword')?.addEventListener('input', () => {
      clearTimeout(S.ui._histKwTimer);
      S.ui._histKwTimer = setTimeout(() => { S.historyPage = 1; renderHistory(); }, 180);
    });
    $('historyAll')?.addEventListener('change', () => {
      S.historyPage = 1;
      loadHistory(true).then(() => renderHistory());
    });
    $('btnResetHistoryFilter')?.addEventListener('click', () => resetHistoryFilters());
    $('btnHistoryMore')?.addEventListener('click', () => { S.historyPage += 1; renderHistory(); });

    // 日志筛选与控制
    $('logLevel')?.addEventListener('change', () => renderLogs(false));
    $('logKeyword')?.addEventListener('input', () => {
      clearTimeout(S.ui._logKwTimer);
      S.ui._logKwTimer = setTimeout(() => renderLogs(false), 150);
    });
    $('btnClearHistory')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        let total = S.history.length;
        try {
          const st = await api('/api/storage');
          total = st.data?.history?.entries ?? total;
        } catch { /* 统计接口失败则用当前列表条数兜底 */ }
        const ok = await confirmDialog({
          title: '清空历史记录？',
          desc: `将永久删除全部账号的历史执行记录（当前共 ${total} 条，正在执行中的记录会保留）。不会删除账号、设置和今日任务进度。`,
          confirmText: '确认删除',
          danger: true,
        });
        if (!ok) return;
        const res = await api('/api/history/clear', { method: 'POST', body: {} });
        if (res.ok === false) throw new Error(res.error || '清空失败');
        const removed = Number(res.data?.removed || 0);
        S.ui.histCache = {};
        await loadHistory(false);
        renderHistory();
        toast(`已删除 ${removed} 条历史记录`, 'ok');
      } catch (err) {
        toast('清空历史记录失败：' + (err?.message || String(err)), 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('btnReloadLogs')?.addEventListener('click', () => loadLogs());
    $('btnClearLogs')?.addEventListener('click', () => {
      S.logs = [];
      renderLogs(false);
      if ($('logMeta')) $('logMeta').textContent = '当前显示已清空（后端缓冲与磁盘日志文件未受影响）';
    });
    $('btnClearLogFiles')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const ok = await confirmDialog({
          title: '删除日志文件？',
          desc: '将永久删除磁盘上保存的全部运行日志文件（含今天正在写入的日志文件），并同时清空后端内存中的日志缓冲。删除后刷新页面也不会恢复。不影响历史执行记录、账号与设置。',
          confirmText: '确认删除',
          danger: true,
        });
        if (!ok) return;
        const res = await api('/api/logs/clear', { method: 'POST', body: { includeToday: true } });
        if (res.ok === false) throw new Error(res.error || '删除失败');
        const d = res.data || {};
        S.logs = [];
        await loadLogs();
        const sizeTip = d.freedBytes > 0 ? `，释放约 ${fmtBytes(d.freedBytes)}` : '';
        toast(`已删除 ${d.deletedFiles || 0} 个日志文件并清空内存缓冲${sizeTip}`, 'ok');
      } catch (err) {
        toast('删除日志文件失败：' + (err?.message || String(err)), 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // 设置折叠分组状态记忆
    $$('details[data-group]').forEach((det) => {
      det.addEventListener('toggle', () => {
        const key = det.dataset.group;
        if (det.open) S.settings.opened.add(key);
        else S.settings.opened.delete(key);
      });
    });

    $('modalClose')?.addEventListener('click', () => closeModal(null));
    $('modalBackdrop')?.addEventListener('click', (e) => {
      if (e.target === $('modalBackdrop')) closeModal(null);
    });

    window.addEventListener('beforeunload', (e) => {
      if (S.settings.dirty) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('hashchange', () => {
      const name = location.hash.replace(/^#/, '');
      if (VIEW_TITLES[name] && name !== S.view) switchView(name);
    });
  }

  async function init() {
    S.accOpBusy = S.accOpBusy || {};
    bindSettingsEvents();
    bindGlobalEvents();
    bindAddAccountForm();
    setupMenus();
    $$('details[data-group]').forEach((det) => {
      det.open = S.settings.opened.has(det.dataset.group);
    });
    await bootRefresh();
    const hashView = location.hash.replace(/^#/, '');
    switchView(VIEW_TITLES[hashView] ? hashView : 'autopilot', { force: true });
    connectSse();
  }

  init().catch((err) => {
    console.error('初始化失败：', err);
    toast('面板初始化出现异常：' + (err?.message || err), 'error', { duration: 12000 });
  });
})();
