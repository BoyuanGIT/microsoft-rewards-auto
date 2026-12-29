/* Microsoft Rewards 自动签到 - 控制台前端（多账号） */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const api = async (path, opts) => {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    return res.json();
  };

  let status = null;          // /api/status 返回
  let current = null;         // 当前选中账号快照
  let currentId = localStorage.getItem('dsh-rewards-account') || null;
  let saving = false;

  /* ---------------- 视图切换 ----------------
   * 「总览」不再是导航项：左侧账号列表就是入口，点哪个账号右侧就是哪个账号的总览。
   * 侧栏只分两块：账号（列表 + 管理账号）与软件（设置 / 历史 / 日志）。
   */
  const VIEWS = ['dashboard', 'accounts', 'settings', 'history', 'logs'];

  /*
   * 当前视图。侧栏的账号高亮只在「总览」下才亮：
   * 停在历史/日志/设置时，账号列表本来就不是当前页面的内容，
   * 亮着会让用户以为「已经在这个账号页了」，于是点它没反应（见下面 tab 的点击逻辑）。
   */
  let currentView = 'dashboard';

  function showView(name) {
    if (!VIEWS.includes(name)) return;
    currentView = name;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const view = $('view-' + name);
    if (view) view.classList.add('active');
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === name);
    });
    // 「管理账号」是账号区的小按钮，不是导航项，单独用 is-active 高亮
    document.querySelectorAll('.mini-btn[data-view]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.view === name);
    });
    if (name === 'settings') refreshSettingsExtras();
    if (name === 'history') loadHistory();
    // 账号高亮跟着视图走，切页时立即重绘，不用等下一次轮询
    renderAccountTabs();
    if (name === 'logs') {
      const box = $('logBox');
      if (box) box.scrollTop = box.scrollHeight;
    }
  }

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => showView(btn.dataset.view));
  });
  $('btnGoHistory').addEventListener('click', () => showView('history'));

  /* ---------------- 提示 ---------------- */
  let toastTimer = null;
  function toast(msg, kind = '', ms = 4000) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast ' + kind;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  /* ---------------- 工具 ---------------- */
  const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-CN'));
  const relTime = (iso) => {
    if (!iso) return '—';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
  };
  const fmtDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  /*
   * 会员等级徽章：金牌 = 金色、银牌 = 亮银、会员 = 蓝色。
   * 服务器已经把等级算成 tier（gold / silver / member），这里只负责显示，
   * 免得又在前端复制一套「金牌会员/金牌/Gold」的字符串判断。
   */
  const LEVEL_META = {
    gold: { cls: 'lvl-gold', short: '金牌', full: '金牌会员', cap: 60, per: 3 },
    silver: { cls: 'lvl-silver', short: '银牌', full: '银牌会员', cap: 30, per: 3 },
    member: { cls: 'lvl-member', short: '会员', full: '会员', cap: 15, per: 3 },
  };

  function tierOf(a) {
    if (!a) return null;
    if (a.levelTier) return a.levelTier;
    const lvl = String((a.account && a.account.level) || '');
    if (!lvl) return null;
    if (/金牌|gold/i.test(lvl)) return 'gold';
    if (/银牌|silver/i.test(lvl)) return 'silver';
    return 'member';
  }

  /** 生成徽章 HTML（用于账号卡片这种批量渲染的地方） */
  function levelBadgeHtml(a, extraClass = '') {
    const tier = tierOf(a);
    if (!tier) return '';
    const m = LEVEL_META[tier] || LEVEL_META.member;
    return `<span class="lvl ${m.cls} ${extraClass}" title="${esc(`${m.full} · 每日搜索额度 ${m.cap} 分（约 ${m.cap / m.per} 次）`)}">${m.short}</span>`;
  }

  /** 总览里的那一枚：等级变化时改文字与配色 */
  function renderLevelBadge(a) {
    const el = $('levelBadge');
    if (!el) return;
    const tier = tierOf(a);
    if (!tier) { el.hidden = true; return; }
    const m = LEVEL_META[tier] || LEVEL_META.member;
    el.hidden = false;
    el.className = 'lvl ' + m.cls;
    el.textContent = m.short;
    el.title = `${m.full} · 每日搜索额度 ${m.cap} 分（约 ${m.cap / m.per} 次）`;
  }

  const STATUS_LABEL = { ok: '成功', failed: '失败', cancelled: '已取消', running: '执行中' };
  const TRIGGER_LABEL = {
    manual: '手动', schedule: '旧版定时', startup: '启动补跑', cli: '命令行',
    catchup: '自动补跑', auto: '后台自动',
  };

  /* ---------------- 账号切换（选项卡，不用下拉） ----------------
   * 4 个账号每次切换都要点开下拉 → 选 → 再点，来回三次。
   * 改成常驻选项卡：全部账号一眼看到，单击即切，顺带显示积分与登录状态。
   */
  function renderAccountTabs() {
    const box = $('accountTabs');
    if (!box) return;
    const accounts = (status && status.accounts) || [];
    if (!accounts.length) {
      box.innerHTML = '<div class="acc-empty">还没有账号，点右上角 + 添加</div>';
      return;
    }
    box.innerHTML = accounts.map((a) => {
      const acc = a.account || {};
      const running = !!(status && status.running && status.runningAccount
        && (status.runningAccount === a.label || status.runningAccount === a.id));
      const state = running ? 'running' : (a.enabled === false ? 'off' : (acc.signedIn ? 'ok' : 'todo'));
      const active = a.id === currentId && currentView === 'dashboard';
      return `<button class="acc-tab${active ? ' is-active' : ''}" data-id="${esc(a.id)}" title="${esc(a.emailHint || a.id)}">
        <span class="acc-dot ${state}"></span>
        <span class="acc-name">${esc(a.label)}${a.enabled === false ? '（停用）' : ''}</span>
        <span class="acc-pts">${acc.signedIn ? fmt(acc.points) : '未登录'}</span>
      </button>`;
    }).join('');
  }

  $('accountTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.acc-tab');
    if (!tab) return;
    const id = tab.dataset.id;
    if (!id) return;
    /*
     * 点的是当前账号：如果此刻停在历史/日志/设置，也照样回到这个账号的总览。
     * 以前这里直接 return，于是「在历史记录页想回账号页」只能先点别的账号再点回来。
     */
    if (id === currentId) {
      showView('dashboard');
      return;
    }
    currentId = id;
    localStorage.setItem('dsh-rewards-account', currentId);
    current = ((status && status.accounts) || []).find((a) => a.id === currentId) || null;
    // 点账号 = 直接看这个账号的总览（不再需要单独的「总览」入口）
    showView('dashboard');
    refreshHistoryForCurrent();
    renderAll();
  });

  /*
   * 账号区只有「管理账号」一个入口。以前还有「+ 添加账号」，但它只是跳到管理页，
   * 到了还得再点一次同一个按钮 —— 同一目的地留两个入口属于典型的多余动作，
   * 所以合并：添加是账号管理页里的主要动作。
   */
  /* ---------------- 渲染：总览 ---------------- */
  function renderDashboard() {
    const a = current;
    const acc = (a && a.account) || {};

    $('headAccount').textContent = a ? `· ${a.label}` : '';
    const apInfo = (status && status.autopilot) || null;
    $('brandSub').textContent = status && status.running
      ? `正在执行 ${status.runningAccount || ''}…`
      : (apInfo && apInfo.enabled === false
        ? '自动补跑已关闭'
        : (acc.signedIn ? '已就绪，自动补跑中' : '有账号未登录'));

    $('stPoints').textContent = fmt(acc.points);
    renderLevelBadge(a);
    $('stLevel').textContent = acc.signedIn
      ? `更新于 ${relTime(acc.updatedAt)}`
      : (a ? '未登录，请点击「登录本账号」' : '—');

    {
      const gain = a && a.today ? a.today.gain : null;
      // 来自 Microsoft Rewards「积分明细」的「今日积分」；没读到就显示 —，不拿本地差额冒充
      $('stTodayGain').textContent = gain == null ? '—' : '+' + fmt(gain);
      $('stTodayGain').title = '当前账号在 Microsoft Rewards「积分明细」里的今日积分（刷新或执行后更新）';
    }
    {
      const t = (a && a.today) || {};
      const sp = t.searchProgress;           // 积分明细：今天已得 / 今日上限
      const cap = t.searchCap;
      const used = t.searchesToday || 0;
      const limit = t.searchDailyLimit;
      const runsTxt = `今日 ${t.runs || 0} 次`;
      // 老数据没有累计次数（performed 以前不累加），显示「搜索 0/40 次」会和「额度 60/60」自相矛盾
      const usedTxt = (limit && used > 0) ? ` · 搜索 ${used}/${limit} 次` : '';
      if (sp && sp.cap) {
        const need = Math.ceil((sp.cap - sp.earned) / 3);
        $('stTodayRuns').textContent = runsTxt + usedTxt + ` · 额度 ${sp.earned}/${sp.cap} 分`
          + (sp.earned >= sp.cap ? '（已满）' : `（差 ${need} 次）`)
          + (t.verifyNeeded ? ' · 待核验' : '');
      } else {
        $('stTodayRuns').textContent = runsTxt + usedTxt
          + (cap ? `（${cap.level}额度 ${cap.points} 分）` : '')
          // 明细没读到就无法确认搜索是否做满，不能显示成正常完成
          + (t.verifyNeeded ? ' · 搜索进度未确认' : '');
      }
    }

    const apStat = (status && status.autopilot) || null;
    const stNext = $('stNext');
    const stNextHint = $('stNextHint');
    if (!apStat) {
      stNext.textContent = '—';
      stNextHint.textContent = '后台状态不可用';
    } else if (apStat.enabled === false) {
      stNext.textContent = '已关闭';
      stNextHint.textContent = '不会自动检查或补做，仍可手动执行';
    } else if (apStat.total === 0) {
      stNext.textContent = `每 ${apStat.checkMinutes} 分钟`;
      stNextHint.textContent = '暂无启用的账号';
    } else if (apStat.running) {
      stNext.textContent = '执行中';
      stNextHint.textContent = `${apStat.complete}/${apStat.total} 个账号已完成，自动补跑中`;
    } else if (apStat.holdMinutesLeft) {
      stNext.textContent = '已暂停';
      stNextHint.textContent = `约 ${apStat.holdMinutesLeft} 分钟后恢复自动巡检`;
    } else if (apStat.allComplete) {
      stNext.textContent = '今日已完成';
      stNextHint.textContent = `${apStat.complete}/${apStat.total} 个账号全部完成，今天不再重跑`;
    } else {
      stNext.textContent = `每 ${apStat.checkMinutes} 分钟`;
      stNextHint.textContent = `自动巡检 · ${apStat.complete}/${apStat.total} 已完成，${apStat.needCount} 个待补`;
    }

    $('stTotals').textContent = `${fmt(a && a.totals && a.totals.runs)} / ${fmt(a && a.totals && a.totals.earned)}`;
    $('stAccount').textContent = a && a.last ? `上次执行：${fmtDate(a.last.startedAt)}` : '尚未执行过';

    const badge = $('runBadge');
    const last = a && a.last;
    if (status && status.running) {
      badge.className = 'badge running';
      badge.textContent = '执行中';
      $('runDetail').textContent = `正在执行账号 ${status.runningAccount || ''}，请稍候…`;
      $('btnRun').disabled = true;
      $('btnRunAll').disabled = true;
      $('btnCheckNow').disabled = true;
      $('btnCancel').hidden = false;
    } else {
      $('btnRun').disabled = false;
      $('btnRunAll').disabled = false;
      $('btnCheckNow').disabled = false;
      $('btnCancel').hidden = true;
      if (!last) {
        badge.className = 'badge idle';
        badge.textContent = '空闲';
        $('runDetail').textContent = '尚未执行过，点击「本账号执行」开始。';
      } else {
        const cls = { ok: 'ok', failed: 'failed', cancelled: 'warn', running: 'running' }[last.status] || 'idle';
        badge.className = 'badge ' + cls;
        badge.textContent = STATUS_LABEL[last.status] || last.status;
        $('runDetail').textContent = `${fmtDate(last.startedAt)} · ${last.message || ''}`;
      }
    }
    renderRunMetrics(last);

    // 「今日额度」原来单独一张卡片，和下面快照里的搜索/活动/签到是同一件事的另一个说法，
    // 现在只在没有快照时作为兜底出现在账户卡片里，不再单独占位。
    // 任务清单与快照任务列表也已合并，统一由 renderSnapshot 输出。
    renderSnapshot(a && a.snapshot, last, a && a.searchBar);
    renderAuto();

    // 刷新按钮：本账号正在跑或正在刷新时才禁用；批量跑到别的账号时，本账号仍然可以刷新
    const refreshing = !!((status && status.refreshing) || []).length;
    // 刷新可能排在某个账号的整轮执行后面（一轮 5~9 分钟），这种要显示「排队中」，
    // 否则按钮转着但什么也没发生，看着像坏了
    const queued = !!((status && status.refreshQueued) || []).length;
    const selfBusy = !!(status && status.running && status.runningAccount
      && status.runningAccount === currentId);
    const btnRefresh = $('btnRefresh');
    if (btnRefresh) {
      btnRefresh.disabled = refreshing || queued || selfBusy;
      btnRefresh.title = selfBusy
        ? '本账号正在执行任务，等它跑完再刷新（其它账号不受影响）'
        : (queued ? '已排队，等前面的执行做完就自动刷新' : '只读取并显示当前打卡进度与任务列表，不执行任何任务');
      btnRefresh.textContent = refreshing ? '刷新中…' : (queued ? '排队中…' : '刷新账户与任务');
    }

    // 登录按钮：正在检查/等待登录时禁用。原来不禁用，连点就会开第二个同一个 profile 的
    // 窗口，两个实例抢一个配置目录——用户看到的就是「窗口乱跳 / 开一半自己没了」。
    const btnLogin = $('btnLogin');
    if (btnLogin) {
      const busy = !!(a && a.loggingIn);
      btnLogin.disabled = busy;
      btnLogin.textContent = busy ? '检查/登录中…' : '登录本账号';
      btnLogin.title = busy
        ? '正在检查该账号的登录状态，或正在等你完成登录'
        : '先检查这个账号是不是已经登录；没登录才会弹出窗口让你登录';
    }

    const rec = $('recentList');
    const list = ((a && a.recentHistory) || []).slice(0, 5);
    rec.innerHTML = list.length ? list.map(rowHtml).join('') : '<div class="muted">暂无记录</div>';
  }

  /**
   * 「后台自动完成」卡片：开关 + 每个账号今天的完成情况
   *
   * 这块存在的意义：静默模式下不弹控制台，用户回来只需要一眼看到
   * 「哪些号做完了、哪些还没、为什么没」，而不是去翻日志。
   */
  function renderAuto() {
    const ap = (status && status.autopilot) || null;
    const box = $('autoSummary');
    const list = $('autoList');
    const cb = $('autoEnabled');
    if (!box || !list || !cb) return;
    if (!ap) {
      cb.checked = false;
      box.textContent = '重启软件后显示';
      list.innerHTML = '';
      return;
    }
    cb.checked = !!ap.enabled;
    const label = $('autoEnabledText');
    if (label) label.textContent = ap.enabled ? '已启用' : '已关闭';

    let summary = '';
    if (!ap.enabled) {
      summary = '<span class="muted">已关闭：不会自动检查或补做，仍可手动执行。</span>';
    } else if (ap.running) {
      summary = `<strong>正在后台执行…</strong> · ${ap.complete}/${ap.total} 个账号已完成`;
    } else if (ap.holdMinutesLeft) {
      summary = `<span class="muted">已按「停止」暂停，约 ${ap.holdMinutesLeft} 分钟后恢复自动补做。</span>`;
    } else if (ap.allComplete) {
      summary = `<strong>今天全部完成</strong> · ${ap.complete}/${ap.total} 个账号`;
    } else {
      summary = `<strong>${ap.complete}/${ap.total}</strong> 个账号已完成，还有 ${ap.needCount} 个待补`
        + (ap.verifyCount ? `（其中 ${ap.verifyCount} 个是「标为完成但搜索未核验」，会先复核）` : '')
        + `（每 ${ap.checkMinutes} 分钟自动检查一次）`;
    }
    box.innerHTML = summary;

    list.innerHTML = (ap.accounts || []).map((x) => {
      // 未核验的「完成」不能标成已完成：界面一旦显示完成，用户就不会再去管它
      const cls = x.verify ? 'is-warn' : (x.complete ? 'is-done' : (x.blocked ? 'is-bad' : 'is-warn'));
      const tag = x.verify ? '待核验' : (x.complete ? '已完成' : (x.blocked ? '需处理' : '待补'));
      const note = (x.complete && !x.verify) ? '' : String(x.reason || '');
      return `<span class="auto-row ${cls}" title="${esc((x.issues || []).join('；'))}">
        <span class="auto-name">${esc(x.label)}</span>
        <span class="st st-${(x.complete && !x.verify) ? 'ok' : (x.blocked ? 'bad' : 'warn')}">${tag}</span>
        ${note ? `<span class="auto-note">· ${esc(note)}</span>` : ''}
      </span>`;
    }).join('');
  }

  // 总览页开关：立即可用，不用再跑一趟设置页保存
  const autoToggle = $('autoEnabled');
  if (autoToggle) {
    autoToggle.addEventListener('change', async () => {
      const on = autoToggle.checked;
      autoToggle.disabled = true;
      try {
        const r = await api('/api/autopilot', { method: 'POST', body: JSON.stringify({ enabled: on }) });
        if (!r.ok) throw new Error(r.error || '操作失败');
        toast(on ? '后台自动完成已开启，有网就会自己补做' : '后台自动完成已关闭', 'ok');
      } catch (e) {
        autoToggle.checked = !on;
        toast('操作失败：' + e.message, 'err');
      } finally {
        autoToggle.disabled = false;
        refresh();
      }
    });
  }

  /**
   * 账户快照：打卡进度 + 任务列表
   * 数据来自「刷新账户与任务」（POST /api/refresh），纯读取，不执行任何任务。
   *
   * 这个面板以前是「连续打卡任务」「今日完成度」「任务列表」三个平级区块，
   * 结果同一个任务会出现两次：/earn 抓到的是「必应搜索连续打卡 1/7 天」，
   * 仪表盘抓到的是「必应 搜索: 1/1」——其实是同一件事的周期视图和今日视图。
   * 现在合并成「一个任务 = 一张卡」：卡里有名字、今日状态、7 天进度、次日奖励。
   */
  /** 本次执行的量化结果：搜索了多久、处理了多少任务、积分变化 */
  function renderRunMetrics(last) {
    const box = $('runMetrics');
    if (!box) return;
    if (!last) { box.innerHTML = ''; return; }

    const ds = last.dailySet || {};
    const dt = last.dailyTasks || {};
    const q = last.quests || {};
    const dur = (last.startedAt && last.endedAt)
      ? Math.max(0, Math.round((new Date(last.endedAt) - new Date(last.startedAt)) / 1000))
      : null;
    const gain = (last.pointsAfter != null && last.pointsBefore != null)
      ? last.pointsAfter - last.pointsBefore : null;

    const rows = [
      ['搜索', last.searches != null ? `${last.searches} 次` : '—'],
      ['每日活动', ds.totalPending ? `${ds.completed || 0} / ${ds.totalPending} 项${ds.failed ? ` · 未生效 ${ds.failed}` : ''}` : '无待办'],
      ['日常任务', dt.total ? `${dt.clicked || 0} / ${dt.total} 项` : '—'],
      ['拼图', q.total ? `${q.clicked || 0} / ${q.total} 个` : '—'],
      ['积分', last.pointsBefore != null
        ? `${fmt(last.pointsBefore)} → ${fmt(last.pointsAfter)}${gain != null ? `（${gain >= 0 ? '+' : ''}${gain}）` : ''}`
        : '—'],
      ['用时', dur == null ? '—' : (dur >= 60 ? `${Math.floor(dur / 60)} 分 ${dur % 60} 秒` : `${dur} 秒`)],
    ];
    box.innerHTML = rows.map(([k, v]) =>
      `<div class="metric"><span class="metric-k">${k}</span><span class="metric-v">${esc(v)}</span></div>`).join('');
  }

  /**
   * 今日任务的合并逻辑：账号页现状（页面状态）+ 本次执行结果（软件处理）
   *
   * 之前的问题是同一个任务被讲了三四遍：
   *   「今日额度」搜索 1/1  ← 上次执行读到的
   *   「账户快照 · 每日打卡」必应搜索连续打卡 1/7
   *   「账户快照 · 任务列表」三条搜索结果
   *   「任务清单」三条搜索结果（本次执行的处理结果）
   * 现在每个任务只有一行，行上同时标「页面状态」和「软件处理」，一眼能看出
   * 是已完成、没做完、还是软件点了但没生效。
   */
  /*
   * 标题归一化：与后端 app/taskmatch.js 的 taskKey **完全同一套规则**。
   * 两边不一致就会出现「在这里点了永不执行、执行时却没跳过」这种最坑的错位。
   */
  const normTitle = (s) => String(s || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·:：,，。.、!！?？'"“”‘’()（）[\]【】<>《》+\-—_/\\|]/g, '')
    .toLowerCase()
    .slice(0, 80);

  /** 两个标题是否指同一张卡（完全一致，或长标题包含短标题） */
  function sameTitle(a, b) {
    const ka = normTitle(a);
    const kb = normTitle(b);
    if (!ka || !kb) return false;
    if (ka === kb) return true;
    if (ka.length < 6 || kb.length < 6) return false;
    return ka.includes(kb) || kb.includes(ka);
  }

  /** 当前生效的「永不执行」清单（全局，所有账号共用） */
  const skipList = () => (status && Array.isArray(status.taskSkips) ? status.taskSkips : []);

  /** 找到命中清单的那一项（用于显示「已跳过」并给出撤销用的 key） */
  function skipFor(title) {
    if (!title) return null;
    for (const it of skipList()) {
      if (sameTitle(title, it.key || it.title)) return it;
    }
    return null;
  }

  /** 页面状态 / 软件处理 → 徽标样式 */
  const EXEC_CLASS = {
    '自动完成': 'ok', '已执行': 'ok',
    '未生效': 'bad', '失败': 'bad',
    '需补做': 'warn', '待人工': 'warn', '需桌面App': 'warn',
    '等待解锁': 'dim',
    // 用户明确不做的项：既不是失败也不用补，用暗色标出，不进「待你处理」
    '永不执行': 'dim',
  };

  /** 这些执行状态意味着「需要人动手」，始终排最前 */
  const NEED_ACTION = ['未生效', '需补做', '待人工', '失败', '需桌面App'];

  /**
   * 一行任务「算不算完成」。
   * 放在模块级（而不是 buildTaskRows 内部）是因为渲染行的 taskRowHtml 也要用：
   * 之前是局部函数，行渲染里引用它会 ReferenceError，而 refresh() 的 catch
   * 把这个错吞了 —— 表现就是「整个任务清单不显示」。
   */
  function rowDone(r) {
    if (r.pageDone === true) return true;
    if (r.pageDone === false) return false; // 页面说没完成，就不能算完成
    return r.exec === '自动完成' || r.exec === '已执行';
  }

  function buildTaskRows(snap, last, sb) {
    const rows = new Map();

    /*
     * 同名合并 + 近似同名的合并。
     *
     * 只按完全相等的标题合并是不够的：同一个任务在赚取页叫「桌面奖励应用每周专属任务」，
     * 在需人工列表里叫「桌面奖励应用每周专属任务（需桌面奖励应用）」，会被当成两行。
     * 所以再加一条「短标题被长标题包含」的判定；限 6 字以上，避免「签到」「搜索」
     * 这种通用词把不相干的任务并到一起。
     */
    const findKey = (title) => {
      const k = normTitle(title);
      if (rows.has(k)) return k;
      if (k.length >= 6) {
        for (const ek of rows.keys()) {
          if (ek.length >= 6 && (ek.includes(k) || k.includes(ek))) return ek;
        }
      }
      return k;
    };

    const put = (row) => {
      const k = findKey(row.title) || ('#' + rows.size);
      const prev = rows.get(k);
      if (!prev) { rows.set(k, row); return; }
      if (prev.pageDone == null && row.pageDone != null) prev.pageDone = row.pageDone;
      if (!prev.exec && row.exec) { prev.exec = row.exec; prev.execNote = row.execNote; }
      if (!prev.subtype && row.subtype) prev.subtype = row.subtype;
      if (!prev.points && row.points) prev.points = row.points;
      if (!prev.href && row.href) prev.href = row.href;
      if (!prev.group && row.group) prev.group = row.group;
    };

    // 1) 账号页现状（刷新账户后才有）
    for (const t of (snap && snap.tasks) || []) {
      /*
       * 分组名直接对齐 Rewards 页面上的区块标题，别自造词：
       *   每日活动（仪表盘 dailyset）/ 升级活动（新手引导）/ 日常任务（赚取页）
       * 这样用户拿页面和界面对照着看，不用猜哪行是什么。
       */
      const group = t.origin === 'dailyset' ? '每日活动'
        : t.origin === 'onboarding' ? '升级活动'
          : t.origin === 'earn' ? '日常任务' : '其他任务';
      put({
        title: t.title,
        points: t.points,
        href: t.href || null,
        subtype: [
          t.origin === 'earn' ? '赚取页' : t.origin === 'onboarding' ? '新手引导' : '',
          t.progress,
        ].filter(Boolean).join(' · '),
        pageDone: !!t.done,
        exec: null,
        execNote: '',
        group,
      });
    }

    // 1b) 日常任务清单（/earn 页 #moreactivities）——刷新时就该读到
    for (const t of ((snap && snap.dailyTasks) || {}).tasks || []) {
      put({
        title: t.title,
        points: t.points,
        href: t.href || null,
        subtype: [
          t.kind === 'puzzle' ? '拼图' : t.kind === 'edge' ? 'Edge 相关'
            : t.kind === 'search' ? '搜索' : t.kind === 'referral' ? '邀请好友' : '',
          t.progress,
        ].filter(Boolean).join(' · '),
        pageDone: !!t.done,
        exec: null,
        execNote: '',
        group: '日常任务',
      });
    }

    // 1c) 多天拼图任务（/earn 页 #quests）
    for (const q of (snap && snap.quests) || []) {
      put({
        title: q.title,
        points: q.points,
        href: q.href || null,
        subtype: q.progress ? `拼图 ${q.progress}` : '拼图',
        pageDone: !!q.done,
        exec: null,
        execNote: '',
        group: '拼图任务',
      });
    }

    // 2) 本次执行结果：按可信度从高到低合并，同名的后到者不覆盖已有状态
    const addExec = (title, exec, note, points, subtype, href, group) => {
      if (!title) return;
      put({
        title, points: points ?? null, href: href || null, subtype: subtype || '', pageDone: null, exec, execNote: note || '', group: group || '',
      });
    };

    const ds = (last && last.dailySet) || null;
    for (const it of (ds && ds.items) || []) {
      const unverified = /未做回读校验/.test(it.note || '');
      addExec(it.title, it.ok ? (unverified ? '已执行' : '自动完成') : '未生效', it.note, it.points,
        it.kind === 'search' ? '每日活动' : '引导/访问', it.href, '每日活动');
    }
    for (const dt of ((last && last.dailyTasks) || {}).items || []) {
      addExec(dt.title, dt.ok ? '自动完成' : '失败', dt.note, dt.points,
        dt.kind === 'puzzle' ? '拼图' : dt.kind === 'edge' ? 'Edge 相关' : dt.kind === 'search' ? '搜索' : dt.kind === 'referral' ? '邀请好友' : '', dt.href, '日常任务');
    }
    for (const q of ((last && last.quests) || {}).items || []) {
      const needApp = /需桌面奖励应用/.test(q.note || '');
      addExec(q.title, needApp ? '需桌面App' : (q.ok ? '已执行' : '等待解锁'), q.note, q.points,
        `拼图${q.progress ? ` ${q.progress}` : ''}`, q.href, '拼图任务');
    }
    for (const t of (last && last.manualTasks) || []) {
      addExec(t.title, t.reason ? '需补做' : '待人工', t.reason, t.points, '', t.href, '需要你处理');
    }

    /*
     * 2b) 页面比执行记录新时，删掉「只存在于旧记录」的行。
     *
     * 「设定奖励目标 +50」一直挂「待人工」就是这么来的：某次运行它还在页面上，
     * 被记进 manualTasks；你在网页上设定完成后，这张卡从页面消失，
     * 但只要不再跑一次，界面就会永远保留那条旧记录。
     * 刷新拿到的页面更新、而且里面根本没有这一项 —— 说明它已完成或不再适用，
     * 该消失，而不是继续挂着让人以为没做。
     */
    const snapAt = snap && snap.at ? Date.parse(snap.at) : 0;
    const lastAt = last ? Date.parse(last.finishedAt || last.endedAt || last.startedAt || 0) : 0;
    if (snapAt && (!lastAt || snapAt > lastAt)) {
      const known = [];
      const remember = (list) => (list || []).forEach((t) => { if (t && t.title) known.push(normTitle(t.title)); });
      remember((snap && snap.tasks) || []);
      remember(((snap && snap.dailyTasks) || {}).tasks || []);
      remember((snap && snap.quests) || []);
      /*
       * 用「包含」判定而不是完全相等：同一项在页面叫「桌面奖励应用每周专属任务」，
       * 在需人工列表里叫「桌面奖励应用每周专属任务（需桌面奖励应用）」，
       * 只比完全相等会把这种真实存在的项误删。
       */
      const inPage = (title) => {
        const t = normTitle(title);
        return known.some((k) => k === t || (k.length >= 6 && t.length >= 6 && (k.includes(t) || t.includes(k))));
      };
      // 页面确实读到了内容才敢按它删（防刷新失败把清单删空）
      if (known.length >= 5) {
        for (const [k, r] of [...rows.entries()]) {
          if (r.pageDone == null && !inPage(r.title)) rows.delete(k);
        }
      }
    }

    /*
     * 3) 分桶 + 分组
     *
     * 分桶（待你处理 / 未完成 / 已完成）用于统计；
     * 分组按 Rewards 页面自己的区块名，这样界面和网页能一行行对上：
     *   日常任务 → 拼图任务 → 每日活动 → 升级活动
     * 「需要你处理」排最前：那是唯一真需要人动手的部分。
     */
    /*
     * 页面事实优先于历史执行记录。
     *
     * 早期版本会把「使用搜索栏」这类协议任务"假装点一下"并记成「自动完成」，
     * 而页面上它一直是未完成。如果直接按历史记录分组，这行会被收进
     * 「已完成」折叠里，用户翻不到 —— 这是本次"刷新后看不到任务"的直接原因之一。
     */
    for (const r of rows.values()) {
      /*
       * 拼图例外：拼图的「已执行」只代表点了当前那一格，整条链本来就没完成，
       * 不能因此改判成「未生效」。
       */
      if (r.group !== '拼图任务' && r.pageDone === false
        && (r.exec === '自动完成' || r.exec === '已执行')) {
        r.exec = '未生效';
        r.execNote = r.execNote || '上次记录称已完成，但页面仍显示未完成';
      }
    }

    /* rowDone 是模块级函数（见上），这里直接复用 */

    /*
     * 把「今天点过搜索栏没有」挂到对应行上。
     * 页面文案只有「第 N 天完成」，分不清今天点没点，本地记录才是准的。
     */
    if (sb) {
      for (const r of rows.values()) {
        if (/searchbar/i.test(String(r.href || ''))) r.sb = sb;
      }
    }
    const GROUP_ORDER = ['需要你处理', '日常任务', '拼图任务', '每日活动', '升级活动', '其他任务'];

    const needDo = [];
    const todo = [];
    const done = [];
    /*
     * 「永不执行」清单命中：这些行照常列出（否则用户找不到、也就没法恢复），
     * 但不算待完成、不进「需要你处理」、不参与今天完成与否的统计。
     */
    for (const r of rows.values()) r.skipItem = skipFor(r.title);
    for (const r of rows.values()) {
      if (r.skipItem && !rowDone(r)) r.exec = '永不执行';
    }

    const map = new Map();
    for (const r of rows.values()) {
      const skipped = !!r.skipItem && !rowDone(r);
      const isNeed = !skipped && NEED_ACTION.includes(r.exec);
      if (isNeed) {
        needDo.push(r);
        if (!r.group || r.group === '其他任务') r.group = '需要你处理';
      } else if (rowDone(r)) done.push(r);
      else if (!skipped) todo.push(r);
      const g = r.group || '其他任务';
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(r);
    }
    const byName = (a, b) => String(a.title).localeCompare(String(b.title), 'zh-CN');
    const byDone = (a, b) => (rowDone(a) ? 1 : 0) - (rowDone(b) ? 1 : 0) || byName(a, b);
    needDo.sort(byName); todo.sort(byName); done.sort(byName);

    const order = GROUP_ORDER.filter((g) => map.has(g))
      .concat([...map.keys()].filter((g) => !GROUP_ORDER.includes(g)));
    const groups = order.map((g) => ({ name: g, rows: map.get(g).sort(byDone) }));
    const skipped = [...rows.values()].filter((r) => r.skipItem && !rowDone(r));

    return { groups, needDo, todo, done, skipped, total: rows.size, rowDone };
  }

  function taskRowHtml(r, dim, needAction) {
    const rawHref = String(r.href || '');
    const httpHref = /^https?:\/\//i.test(rawHref) ? rawHref : '';
    const isSearchBar = /searchbar/i.test(rawHref);
    /*
     * 「使用搜索栏」这类协议任务不做自动执行，历史记录里那条
     * 「上次记录称已完成，但页面仍显示未完成」是旧版本假装点击留下的，
     * 一直挂着只会让人以为又失败了；这一类直接把那条旧状态隐藏掉。
     */
    const staleNote = isSearchBar && (r.exec === '未生效' || r.exec === '待人工');
    const exec = staleNote ? '' : r.exec;
    const pageChip = r.pageDone == null
      ? ''
      : `<span class="st st-${r.pageDone ? 'ok' : 'todo'}">页面 · ${r.pageDone ? '已完成' : '未完成'}</span>`;
    const execChip = exec
      ? `<span class="st st-${EXEC_CLASS[exec] || 'dim'}">软件 · ${esc(exec)}</span>`
      : '';
    const sub = [r.subtype, staleNote ? '' : r.execNote].filter(Boolean).join(' · ');
    /*
     * 「打开」按钮：用**当前账号自己的登录态**打开这个任务页。
     * 必须走软件这边的接口，不能直接 <a href> —— 系统浏览器的默认配置里
     * 登的永远是同一个微软账号，点开就是串号。
     *
     * 「需要你处理」这一类里即便没拿到具体链接，也给一个按钮（退到赚取页），
     * 否则用户只能自己去开浏览器、开无痕、重新登录——完全没必要。
     *
     * 特例：有些任务的 href 不是网址而是协议调用，例如
     * `microsoft-edge://?ux=searchbar&pc=esb004`（「使用搜索栏赚取 100 积分」）。
     * 这张卡给的是「一键完成」而不是「打开」：实测在可见窗口里真实点击卡片，
     * Edge 会弹出它自己的搜索栏浮层，随后用系统键盘打字 + 回车就能真的搜出去
     * （结果页 URL 带 PC=esb004，说明被认定为搜索栏搜索）。
     * 所以交给后端做，见 app/searchbar.js。
     */
    const protoHint = isSearchBar
      ? (r.pageDone === true
        ? '这张卡已经完成，不用再点'
        : (() => {
          // 页面只有「第 N 天完成」，看不出今天点没点；本地记录才是准的
          const d = new Date();
          const p = (n) => String(n).padStart(2, '0');
          const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
          const hitToday = !!(r.sb && r.sb.date === today);
          if (hitToday) {
            return `今天已经点过${r.sb.count > 1 ? ` ${r.sb.count} 次` : ''}，明天再点一次即可`
              + `（这张卡要每天点一次、点满天数）`;
          }
          return '每天点一次：点「一键完成」，软件会开窗口点这张卡并在 Edge 搜索栏里搜一个词，约 20 秒，期间别切换窗口';
        })())
      : (rawHref && !httpHref ? '需在 Edge 自己的界面里点开' : '');
    const subLine = [sub, protoHint].filter(Boolean).join(' · ');
    /*
     * 没有 href 的「需要你处理」项给个退到赚取页的按钮；
     * 但**协议型任务不给按钮**——退到赚取页也点不动那张卡，只会让人多点一次。
     */
    const target = httpHref || (!rawHref && needAction ? 'https://rewards.bing.com/earn' : '');
    const openBtn = target
      ? `<button class="btn ghost sm task-open" data-open="${esc(target)}" title="用本账号自己的登录态打开这个页面，可直接手工完成任务">打开</button>`
      : '';
    const searchBtn = isSearchBar && r.pageDone !== true
      ? `<button class="btn ghost sm task-searchbar" data-searchbar="1" title="打开可见窗口，代点这张卡并在 Edge 搜索栏里搜一个词（这张卡每天都要点一次）">一键完成</button>`
      : '';

    /*
     * 「永不执行」：把这张卡加入全局清单（所有账号都不再做它）。
     * 这类卡（使用搜索栏 100 分、邀请好友、需桌面奖励应用…）是微软按活动批量
     * 发给一批账号的，所以清单只存一份、点一次就立即落盘，不需要再回设置页保存。
     * 已跳过的行给「恢复执行」，否则点错了没法回头。
     */
    const skipItem = r.skipItem;
    const skipBtn = rowDone(r)
      ? ''
      : (skipItem
        ? `<button class="btn ghost sm task-unsure" data-unskip="${esc(skipItem.key || '')}" title="从清单里移除，下次执行会重新处理这一项">恢复</button>`
        : `<button class="btn ghost sm task-skip" data-skip="${esc(r.title)}" data-points="${r.points || ''}" title="加入「永不执行」清单：以后所有账号都不再处理这一项（立即生效并保存）">永不执行</button>`);

    return `<div class="task-row${dim ? ' is-dim' : ''}${skipItem ? ' is-skip' : ''}">
      <div class="task-line">
        <span class="task-title">${esc(r.title)}</span>
        ${r.points ? `<span class="pill">+${r.points}</span>` : ''}
      </div>
      ${subLine ? `<div class="task-sub" title="${esc(subLine)}">${esc(subLine)}</div>` : ''}
      <div class="task-states">
        ${pageChip}${execChip}
        ${openBtn}${searchBtn}${skipBtn}
      </div>
    </div>`;
  }

  function renderSnapshot(snap, last, sb) {
    const body = $('snapBody');
    const hint = $('snapHint');
    if (!body) return;
    if (!snap && !last) {
      hint.textContent = '尚未刷新';
      body.innerHTML = '<div class="muted">点上方「刷新账户与任务」，从账号页读取当前打卡进度与任务列表。此操作只读取，不执行任何任务。</div>';
      return;
    }
    hint.textContent = snap
      ? `更新于 ${relTime(snap.at)} · 积分 ${fmt(snap.points)}${snap.level ? ` · ${snap.level}` : ''}`
      : '尚未刷新账户 · 以下为上次执行结果';

    // ---------- 打卡项：/earn 与仪表盘是同一批任务，只取一份 ----------
    const earn = Array.isArray(snap && snap.earnStreaks) ? snap.earnStreaks : [];
    const dash = Array.isArray(snap && snap.streaks) ? snap.streaks : [];
    const isGhost = (t) => !/[^\d\s+＋:：分]/.test(String(t || '').trim());
    const dashTitle = (t) => String(t || '').replace(/\s*\d+\s*\/\s*\d+.*$/, '').replace(/[\s:：·]+$/, '').trim();

    let checkins = earn.length
      ? earn.map((s) => ({
        title: s.title || '打卡任务',
        daysDone: s.daysDone ?? 0,
        daysTotal: s.daysTotal ?? 0,
        dailyLabel: s.dailyLabel || '',
        dailyDone: s.dailyDone,
        dailyTotal: s.dailyTotal,
        gain: s.gain,
        notActivated: !!s.notActivated,
      }))
      : dash.filter((s) => !isGhost(s.title)).map((s) => ({
        title: dashTitle(s.title) || '打卡任务',
        daysDone: null,
        daysTotal: 0,
        dailyLabel: '',
        dailyDone: s.now,
        dailyTotal: s.max,
        gain: null,
        notActivated: false,
      })).filter((s) => s.dailyTotal != null);

    // 完全没有快照时，退回上次执行记录的今日额度（不再单独占一张卡片）
    if (!checkins.length && last && Array.isArray(last.quotaItems) && last.quotaItems.length) {
      checkins = last.quotaItems.map((it) => ({
        title: it.label || it.kind || '额度',
        daysDone: null,
        daysTotal: 0,
        dailyLabel: '',
        dailyDone: it.done,
        dailyTotal: it.total,
        gain: null,
        notActivated: false,
      }));
    }

    const parts = [];

    if (checkins.length) {
      const doneToday = checkins.filter((c) => c.dailyTotal && (c.dailyDone ?? 0) >= c.dailyTotal).length;
      const cards = checkins.map((c) => {
        const total = c.daysTotal || 0;
        const done = c.daysDone ?? 0;
        const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
        const todayOk = !!c.dailyTotal && (c.dailyDone ?? 0) >= c.dailyTotal;
        const cond = (c.dailyLabel && c.dailyTotal != null)
          ? `今日${c.dailyLabel} ${c.dailyDone ?? 0}/${c.dailyTotal}`
          : '';
        const tag = c.notActivated
          ? '<span class="snap-tag warn">需激活</span>'
          : (c.dailyTotal == null ? ''
            : (todayOk ? '<span class="snap-tag ok">今日已完成</span>'
              : '<span class="snap-tag todo">今日未完成</span>'));
        const numText = total
          ? `${done} / ${total} 天`
          : (c.dailyTotal != null ? `${c.dailyDone ?? 0} / ${c.dailyTotal}` : '—');
        return `<div class="snap-card ${todayOk ? 'is-done' : ''}">
          <div class="snap-card-head">
            <span class="snap-card-name">${esc(c.title)}</span>
            <span class="snap-card-num">${numText}</span>
          </div>
          ${total ? `<div class="quota-bar"><div class="quota-fill ${done >= total ? 'done' : ''}" style="width:${pct}%"></div></div>` : ''}
          <div class="snap-card-foot">
            ${tag}${cond ? `<span class="snap-cond">${esc(cond)}</span>` : ''}
            ${c.gain ? `<span class="snap-gain">次日 +${c.gain}</span>` : ''}
          </div>
        </div>`;
      }).join('');
      parts.push(`<div class="snap-sec">
        <div class="snap-sec-head">
          <span class="snap-sec-title">每日打卡</span>
          <span class="snap-sec-meta">今日完成 ${doneToday} / ${checkins.length}${earn.length ? ' · 7 天一轮' : ''}</span>
        </div>
        <div class="snap-cards">${cards}</div>
      </div>`);
    }

    // ---------- 印章：周期和连签不同（集满 12 枚），单独成组 ----------
    const st = snap && snap.stamps;
    if (st && st.max) {
      const sn = st.now ?? 0;
      const pct = Math.min(100, Math.round((sn / st.max) * 100));
      parts.push(`<div class="snap-sec">
        <div class="snap-sec-head">
          <span class="snap-sec-title">印章收集</span>
          <span class="snap-sec-meta">集满 ${st.max} 枚得 1,000 分</span>
        </div>
        <div class="snap-cards"><div class="snap-card ${sn >= st.max ? 'is-done' : ''}">
          <div class="snap-card-head">
            <span class="snap-card-name">印章</span>
            <span class="snap-card-num">${sn} / ${st.max}</span>
          </div>
          <div class="quota-bar"><div class="quota-fill ${sn >= st.max ? 'done' : ''}" style="width:${pct}%"></div></div>
        </div></div>
      </div>`);
    }

    // ---------- 任务清单：按 Rewards 页面自己的区块分组 ----------
    const { groups, needDo, todo, done, skipped, total, rowDone } = buildTaskRows(snap, last, sb);
    if (total) {
      /*
       * 分组：每组一块面板，标题行带「还剩几项 / 共几项」和一条细进度条。
       * 之前只有一行 11.5px 的灰字，眼睛分不出哪几行属于哪一组 —— 这就是
       * 「层级不明显」的根源。现在组有边框、有进度、有留白，行是组内的卡片。
       */
      const block = (g) => {
        const openRows = g.rows.filter((r) => !rowDone(r) && !(r.skipItem && r.exec === '永不执行'));
        const skipRows = g.rows.filter((r) => r.skipItem && r.exec === '永不执行');
        const closedRows = g.rows.filter((r) => rowDone(r));
        const isNeed = g.name === '需要你处理';
        /*
         * 进度只按「能做的项」算：已跳过的项不参与分母，
         * 否则用户点了永不执行，进度条反而永远停在 80%。
         */
        const denom = openRows.length + closedRows.length;
        const pct = denom ? Math.round((closedRows.length / denom) * 100) : 0;
        const meta = isNeed
          ? `${openRows.length} 项待你处理`
          : `${openRows.length} 项待完成 / ${denom}`;
        return `<div class="task-group${isNeed ? ' is-need' : ''}${openRows.length ? '' : ' is-clear'}">
          <div class="task-group-head">
            <span class="tg-name">${esc(g.name)}</span>
            <span class="tg-meta">${meta}${skipRows.length ? ` · 跳过 ${skipRows.length}` : ''}</span>
            ${denom ? `<span class="tg-bar" title="已完成 ${closedRows.length} / ${denom}"><i style="width:${pct}%"></i></span>` : ''}
          </div>
          ${openRows.length
            ? `<div class="task-grid">${openRows.map((r) => taskRowHtml(r, false, isNeed || NEED_ACTION.includes(r.exec))).join('')}</div>`
            : ''}
          ${skipRows.length ? `<details class="snap-fold task-fold">
            <summary>已跳过 ${skipRows.length} 项 · 按「永不执行」清单</summary>
            <div class="task-grid">${skipRows.map((r) => taskRowHtml(r, true)).join('')}</div>
          </details>` : ''}
          ${closedRows.length ? `<details class="snap-fold task-fold"><summary>已完成 ${closedRows.length} 项</summary>
            <div class="task-grid">${closedRows.map((r) => taskRowHtml(r, true)).join('')}</div></details>` : ''}
        </div>`;
      };
      parts.push(`<div class="snap-sec">
        <div class="snap-sec-head">
          <span class="snap-sec-title">任务清单</span>
          <span class="snap-sec-meta">共 ${total} 项 · 待完成 ${todo.length + needDo.length} · 已完成 ${done.length}${skipped.length ? ` · 已跳过 ${skipped.length}` : ''}</span>
        </div>
        ${groups.map(block).join('')}
        ${!needDo.length && !todo.length ? '<div class="snap-empty">今天该做的都做完了</div>' : ''}
      </div>`);
    }

    body.innerHTML = parts.length
      ? parts.join('')
      : '<div class="muted">本次没有读到打卡或任务数据，可能是页面结构变化了，可查看运行日志。</div>';
  }

  function rowHtml(h) {
    const gain = (h.pointsAfter || 0) - (h.pointsBefore || 0);
    const cls = { ok: 'ok', failed: 'failed', cancelled: 'cancelled' }[h.status] || '';
    const label = STATUS_LABEL[h.status] || h.status;
    const trig = TRIGGER_LABEL[h.trigger] || h.trigger;
    return `<div class="list-row">
      <div class="grow">
        <div class="title">${esc(h.message || label)}</div>
        <div class="sub">${fmtDate(h.startedAt)} · ${trig}${h.searches ? ` · 搜索 ${h.searches} 次` : ''}${h.pointsBefore != null ? ` · 积分 ${h.pointsBefore} → ${h.pointsAfter == null ? '?' : h.pointsAfter}` : ''}</div>
      </div>
      ${gain > 0 ? `<span class="pill ok">+${gain}</span>` : ''}
      <span class="pill ${cls}">${label}</span>
    </div>`;
  }

  /* ---------------- 渲染：账号管理 ---------------- */
  function renderAccounts() {
    const box = $('accountCards');
    const accounts = (status && status.accounts) || [];
    if (!accounts.length) {
      box.innerHTML = '<div class="card"><div class="muted">还没有账号，点击右上角「添加账号」。</div></div>';
      return;
    }
    box.innerHTML = accounts.map((a) => {
      const acc = a.account || {};
      const sc = a.sessionCheck || null;
      const todayTag = (a.today && a.today.complete)
        ? '已完成'
        : ((a.today && a.today.verifyNeeded) ? '待核验' : '待补跑');
      const checkHtml = sc && sc.status === 'mismatch'
        ? `<div class="ac-warn">⚠ 会话验证未通过：${esc(sc.reason || '必应账号与 Rewards 账号不一致')}<br>请点「重置登录」→「登录」，用本账号重新登录后再点「验证」。</div>`
        : sc && sc.status === 'ok'
          ? `<div class="ac-ok">✓ 会话已验证：必应页头「${esc(sc.bingName || sc.dashName || '—')}」与 Rewards「${esc(sc.dashName || '—')}」一致${sc.confidence === 'points' ? '（按积分核对）' : ''}</div>`
          : sc && sc.status === 'unknown'
            ? `<div class="ac-check">待验证：${esc(sc.reason || '尚未核验必应会话')}</div>`
            : '';
      return `<div class="account-card${a.id === currentId ? ' selected' : ''}${a.enabled === false ? ' disabled' : ''}">
        <div class="ac-head">
          <div class="ac-name">${esc(a.label)}</div>
          ${levelBadgeHtml(a)}
          <span class="pill ${acc.signedIn ? 'ok' : ''}">${acc.signedIn ? '已登录' : '未登录'}</span>
        </div>
        <div class="ac-email">${esc(a.emailHint || '未标注邮箱')} · ${esc(a.id)}</div>
        ${checkHtml}
        <div class="ac-stats">
          <div class="ac-stat"><div class="k">可用积分</div><div class="v">${fmt(acc.points)}</div></div>
          <div class="ac-stat" title="该账号在 Microsoft Rewards「积分明细」里的今日积分（刷新或执行后更新）"><div class="k">今日获得</div><div class="v">${a.today && a.today.gain != null ? '+' + fmt(a.today.gain) : '—'}</div></div>
          <div class="ac-stat" title="本地记录的今日完成状态；自动补跑只处理未完成的账号"><div class="k">今日状态</div><div class="v" style="font-size:12.5px">${todayTag}</div></div>
        </div>
        <div class="ac-actions">
          <button class="btn sm primary" data-act="run" data-id="${esc(a.id)}">执行</button>
          <button class="btn sm" data-act="login" data-id="${esc(a.id)}">登录</button>
          <button class="btn sm" data-act="refresh" data-id="${esc(a.id)}">刷新</button>
          <button class="btn sm" data-act="verify" data-id="${esc(a.id)}">验证</button>
          <button class="btn sm ghost" data-act="signout" data-id="${esc(a.id)}">重置登录</button>
          <button class="btn sm" data-act="select" data-id="${esc(a.id)}">选中</button>
          <button class="btn sm ghost" data-act="rename" data-id="${esc(a.id)}">改名</button>
          <button class="btn sm ghost" data-act="toggle" data-id="${esc(a.id)}">${a.enabled === false ? '启用' : '停用'}</button>
          <button class="btn sm ghost" data-act="remove" data-id="${esc(a.id)}" style="color:#ef5b5b">删除</button>
        </div>
      </div>`;
    }).join('');
  }

  $('accountCards').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const acc = ((status && status.accounts) || []).find((a) => a.id === id) || {};

    if (act === 'select') {
      currentId = id;
      localStorage.setItem('dsh-rewards-account', id);
      current = acc;
      await refreshHistoryForCurrent();
      showView('dashboard');
      renderAll();
      return;
    }
    if (act === 'run') return doRun(id);
    if (act === 'login') return doLogin(id);
    if (act === 'refresh') return doRefresh(id);
    if (act === 'verify') return doVerify(id);
    if (act === 'signout') {
      if (!confirm(`重置账号「${acc.label}」的登录状态？\n\n只会清除该账号自己的登录 Cookie（不影响其他账号），之后请重新点「登录」并用本账号登录。`)) return;
      const r = await api('/api/signout', { method: 'POST', body: JSON.stringify({ account: id }) });
      if (r.ok) toast('正在重置该账号登录状态，完成后请重新登录', 'ok');
      else toast(r.error || '重置失败', 'err');
      return refresh();
    }
    if (act === 'rename') {
      const label = prompt('账号名称（自定义，便于区分）', acc.label || '');
      if (label == null) return;
      const emailHint = prompt('备注（可用邮箱前缀，可留空）', acc.emailHint || '');
      await api('/api/accounts/update', {
        method: 'POST',
        body: JSON.stringify({ id, patch: { label, emailHint: emailHint || '' } }),
      });
      toast('已更新账号信息', 'ok');
      return refresh();
    }
    if (act === 'toggle') {
      await api('/api/accounts/update', {
        method: 'POST',
        body: JSON.stringify({ id, patch: { enabled: acc.enabled === false } }),
      });
      toast(acc.enabled === false ? '已启用该账号' : '已停用该账号', 'ok');
      return refresh();
    }
    if (act === 'remove') {
      if (!confirm(`确定删除账号「${acc.label}」吗？\n其运行历史会一并移除。`)) return;
      const deleteData = confirm('是否同时删除该账号的浏览器登录数据？\n确定=删除登录数据，取消=保留（下次可免登录）');
      const r = await api('/api/accounts/remove', { method: 'POST', body: JSON.stringify({ id, deleteData }) });
      if (r.ok) toast('账号已删除', 'ok');
      else toast(r.error || '删除失败', 'err');
      if (currentId === id) currentId = null;
      return refresh();
    }
  });

  /* ---------------- 添加账号（内联输入行） ---------------- */
  function openAddRow() {
    const row = $('addRow');
    row.hidden = false;
    $('addLabel').value = '';
    $('addLabel').focus();
  }
  function closeAddRow() {
    $('addRow').hidden = true;
  }

  $('btnAddAccount').addEventListener('click', openAddRow);
  $('btnAddCancel').addEventListener('click', closeAddRow);
  $('addLabel').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('btnAddConfirm').click(); }
    if (e.key === 'Escape') closeAddRow();
  });

  $('btnAddConfirm').addEventListener('click', async () => {
    const label = $('addLabel').value.trim();
    if (!label) { toast('请先填写账号名称', 'err'); $('addLabel').focus(); return; }
    const r = await api('/api/accounts', { method: 'POST', body: JSON.stringify({ label }) });
    if (!r.ok) { toast(r.error || '添加失败', 'err'); return; }
    closeAddRow();
    currentId = r.data.id;
    localStorage.setItem('dsh-rewards-account', currentId);
    toast('账号已添加，请点击该账号的「登录」完成授权', 'ok');
    await refresh();
  });

  /* ---------------- 设置表单 ---------------- */
  function fillForm() {
    if (!status) return;
    const global = status.application || {};
    const eff = (current && current.config) || {};
    const scope = $('scopeSelect').value;
    const useGlobal = scope === 'global';

    $('scopeTip').innerHTML = useGlobal
      ? '<p>当前编辑：<strong>全局默认设置</strong>。保存后影响所有账号；账号若有单独覆盖，对应项仍以账号的为准。</p>'
      : `<p>当前编辑：<strong>账号「${esc(current ? current.label : '—')}」</strong>的独立设置。搜索 / 任务 / 浏览器可按账号区分，自动补跑与托盘为全局。</p>`;

    const se = useGlobal ? Object.assign({}, global.search) : Object.assign({}, global.search, eff.search || {});
    $('search_enabled').checked = se.enabled !== false;
    $('search_autoFill').checked = se.autoFillToCap !== false;
    $('search_mobileMode').checked = !!se.mobileMode;
    $('search_max').value = se.maxSearches == null ? 40 : se.maxSearches;
    $('search_minDelay').value = Math.round((se.minDelayMs == null ? 8000 : se.minDelayMs) / 1000);
    $('search_maxDelay').value = Math.round((se.maxDelayMs == null ? 15000 : se.maxDelayMs) / 1000);
    $('search_refillRounds').value = se.refillRounds == null ? 2 : se.refillRounds;
    $('search_refillSettle').value = Math.round((se.refillSettleMs == null ? 40000 : se.refillSettleMs) / 1000);
    $('search_querySource').value = se.querySource || 'mixed';
    $('search_verify').checked = se.verifyPoints !== false;
    $('search_readNews').checked = se.readNews !== false;

    const t = useGlobal ? Object.assign({}, global.tasks) : Object.assign({}, global.tasks, eff.tasks || {});
    $('tasks_enabled').checked = t.enabled !== false;
    $('tasks_dailySet').checked = t.doDailySet !== false;
    $('tasks_dailyTasks').checked = t.doDailyTasks !== false;
    $('tasks_quests').checked = t.doQuests !== false;
    $('tasks_claim').checked = t.claimPoints !== false;
    $('tasks_visitEarn').checked = t.visitEarnPage !== false;
    $('tasks_mobile').checked = t.checkMobileApp !== false;
    $('tasks_quizzes').checked = !!t.doQuizzes;

    const b = useGlobal ? Object.assign({}, global.browser) : Object.assign({}, global.browser, eff.browser || {});
    $('browser_kind').value = b.kind || 'msedge';
    $('browser_headless').checked = b.headless !== false;
    $('advanced_keepOpen').checked = !!(global.advanced && global.advanced.keepBrowserOpen);
    $('advanced_screenshot').checked = !(global.advanced && global.advanced.screenshotOnError === false);

    const tr = global.tray || {};
    $('tray_enabled').checked = tr.enabled !== false;
    $('tray_autostart').checked = tr.autostart !== false;

    const ap = global.autopilot || {};
    $('auto_enabled').checked = ap.enabled !== false;
    $('auto_check').value = ap.checkMinutes == null ? 15 : ap.checkMinutes;
    $('auto_retry').value = ap.retryMinutes == null ? 40 : ap.retryMinutes;
    $('auto_max').value = ap.maxAttemptsPerDay == null ? 3 : ap.maxAttemptsPerDay;
    $('auto_quiet').checked = ap.quiet !== false;
    $('auto_notify').checked = ap.notify !== false;
    $('auto_network').checked = ap.requireNetwork !== false;
    renderTrayState();

    renderBrowserTip();
  }

  $('scopeSelect').addEventListener('change', () => fillForm());

  async function renderBrowserTip() {
    try {
      const r = await api('/api/browsers');
      if (!r.ok) return;
      const kind = $('browser_kind').value;
      const b = r.data.find((x) => x.kind === kind);
      $('browserTip').textContent = b
        ? (b.available ? `已检测到：${b.label}${b.execPath ? ' — ' + b.execPath : ''}` : `${b.label} 不可用，请改用其他浏览器`)
        : '';
    } catch { /* 忽略 */ }
  }
  $('browser_kind').addEventListener('change', renderBrowserTip);

  function collect() {
    return {
      search: {
        enabled: $('search_enabled').checked,
        autoFillToCap: $('search_autoFill').checked,
        mobileMode: $('search_mobileMode').checked,
        maxSearches: Number($('search_max').value) || 40,
        minDelayMs: (Number($('search_minDelay').value) || 8) * 1000,
        maxDelayMs: (Number($('search_maxDelay').value) || 15) * 1000,
        refillRounds: Number($('search_refillRounds').value) || 2,
        refillSettleMs: (Number($('search_refillSettle').value) || 0) * 1000,
        querySource: $('search_querySource').value,
        verifyPoints: $('search_verify').checked,
        readNews: $('search_readNews').checked,
      },
      tasks: {
        enabled: $('tasks_enabled').checked,
        doDailySet: $('tasks_dailySet').checked,
        doDailyTasks: $('tasks_dailyTasks').checked,
        doQuests: $('tasks_quests').checked,
        claimPoints: $('tasks_claim').checked,
        visitEarnPage: $('tasks_visitEarn').checked,
        checkMobileApp: $('tasks_mobile').checked,
        doQuizzes: $('tasks_quizzes').checked,
      },
      browser: {
        kind: $('browser_kind').value,
        headless: $('browser_headless').checked,
      },
      advanced: {
        keepBrowserOpen: $('advanced_keepOpen').checked,
        screenshotOnError: $('advanced_screenshot').checked,
      },
      tray: {
        enabled: $('tray_enabled').checked,
        autostart: $('tray_autostart').checked,
      },
      autopilot: {
        enabled: $('auto_enabled').checked,
        checkMinutes: Number($('auto_check').value) || 15,
        retryMinutes: Number($('auto_retry').value) || 40,
        maxAttemptsPerDay: Number($('auto_max').value) || 3,
        quiet: $('auto_quiet').checked,
        notify: $('auto_notify').checked,
        requireNetwork: $('auto_network').checked,
      },
    };
  }

  /* ---------------- 表单「脏」状态保护 ----------------
   *
   * 状态轮询每 5 秒刷新一次，若无条件重填表单，用户在输入框里改的值会在
   * 5 秒后被服务器上的旧值覆盖（表现为「改了就自动变回去」）。
   * 因此：只要用户动过设置表单，就暂停自动重填，直到保存完成或手动放弃修改。
   */
  let formDirty = false;

  function markDirty() {
    if (formDirty) return;
    formDirty = true;
    updateDirtyHint();
  }

  function clearDirty() {
    formDirty = false;
    updateDirtyHint();
  }

  function updateDirtyHint() {
    const el = $('dirtyHint');
    if (!el) return;
    // 用 class 控制显示：hidden 属性会被 .dirty-hint 的 display:flex 覆盖
    el.classList.toggle('is-hidden', !formDirty);
    el.hidden = !formDirty;
  }

  /** 给设置表单里的所有输入项挂上变更监听 */
  function bindDirtyWatchers() {
    const view = $('view-settings');
    if (!view) return;
    const handler = (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      // 头部操作区与未保存提示条里的按钮不算「修改表单」
      if (t.closest('.actions') || t.closest('#dirtyHint')) return;
      // 托盘相关的是「立即执行的动作」，不产生待保存的改动
      if (t.closest('#btnTrayRestart') || t.closest('#btnAutostartFix')) return;
      markDirty();
    };
    view.addEventListener('input', handler);
    view.addEventListener('change', handler);
  }
  bindDirtyWatchers();

  /** 放弃当前修改，恢复到已保存的值 */
  async function discardChanges() {
    clearDirty();
    await refresh();
    clearDirty(); // refresh 会重填表单，之后再次确保标记已清除
    toast('已放弃修改，恢复为已保存的设置');
  }
  const discardBtn = $('btnDiscard');
  if (discardBtn) discardBtn.addEventListener('click', discardChanges);

  /* ---------------- 发送保存 ---------------- */
  async function saveSettings() {
    const scope = $('scopeSelect').value;
    const data = collect();
    saving = true;
    $('btnSave').disabled = true;
    try {
      // 自动补跑 / 托盘 / 高级 属于全局
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          tray: data.tray, advanced: data.advanced, autopilot: data.autopilot,
        }),
      });
      if (scope === 'global') {
        await api('/api/settings', { method: 'POST', body: JSON.stringify(data) });
      } else {
        if (!currentId) throw new Error('请先选择一个账号');
        const r = await api('/api/accounts/update', {
          method: 'POST',
          body: JSON.stringify({
            id: currentId,
            patch: { overrides: { search: data.search, tasks: data.tasks, browser: data.browser } },
          }),
        });
        if (!r.ok) throw new Error(r.error || '保存账号设置失败');
      }
      await api('/api/tray', { method: 'POST', body: JSON.stringify({ enabled: $('tray_enabled').checked }) }).catch(() => {});

      /*
       * 开机自启原来是「只存设置、不落实」：取消勾选后启动项里的快捷方式还留着，
       * 下次开机照样起来。这里比对保存前后的值，真去注册 / 删除一次。
       */
      const prevAuto = !(status && status.application && status.application.tray
        && status.application.tray.autostart === false);
      const nextAuto = $('tray_autostart').checked;
      if (prevAuto !== nextAuto) {
        await api('/api/tray', {
          method: 'POST',
          body: JSON.stringify({ action: 'autostart', enabled: nextAuto }),
        }).catch(() => {});
      }

      clearDirty(); // 保存完成，允许后续轮询重填
      toast(scope === 'global' ? '全局默认设置已保存' : '当前账号设置已保存', 'ok');
      await refresh();
    } catch (e) {
      toast('保存失败：' + e.message + '（你的修改仍保留在表单中，请修正后重试）', 'err');
      // 保存失败不清除脏状态，避免把用户刚填的值刷掉
    } finally {
      $('btnSave').disabled = false;
      setTimeout(() => { saving = false; }, 1200);
    }
  }

  $('btnSave').addEventListener('click', saveSettings);

  // Ctrl+S 也可保存
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      const settingsVisible = $('view-settings')?.classList.contains('active');
      if (settingsVisible) { e.preventDefault(); saveSettings(); }
    }
  });

  /* ---------------- 托盘 / 开机自启状态 ---------------- */
  function renderTrayState() {
    const el = $('trayState');
    if (!el) return;
    const t = (status && status.tray) || {};
    if (!status || !status.tray) {
      el.innerHTML = '<span class="st st-dim">重启软件后显示</span>';
      return;
    }
    const chips = [];
    if (t.iconError) {
      chips.push('<span class="st st-bad">托盘 图标显示失败</span>');
      chips.push('<span class="st st-bad">托盘进程 运行中</span>');
    } else {
      chips.push(t.alive
        ? '<span class="st st-ok">托盘进程 运行中</span>'
        : (t.wanted === false
          ? '<span class="st st-dim">托盘 已在设置中关闭</span>'
          : '<span class="st st-bad">托盘进程 未运行</span>'));
    }
    chips.push(t.autostartReg
      ? '<span class="st st-ok">开机自启 已注册</span>'
      : '<span class="st st-warn">开机自启 未注册</span>');
    const hint = t.iconError
      ? `原因：${t.iconError}`
      : (!t.autostartReg && t.autostartReason
        ? `开机自启：${t.autostartReason}，点「注册开机自启」修复。`
        : (t.alive
          ? '图标可能收在任务栏的 ^ 里，拖到任务栏即可固定。'
          : (t.wanted === false ? '' : '点「重启托盘」修复。')));
    el.innerHTML = chips.join('') + (hint ? `<span class="tray-hint">${esc(hint)}</span>` : '');
  }

  $('btnTrayRestart').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '重启中…';
    try {
      const r = await api('/api/tray', { method: 'POST', body: JSON.stringify({ action: 'restart' }) });
      if (r.ok) toast('托盘已重启', 'ok');
      else toast('托盘仍未启动，可查看运行日志', 'err');
      await refresh();
    } catch (err) {
      toast('重启失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '重启托盘';
    }
  });

  $('btnAutostartFix').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api('/api/tray', { method: 'POST', body: JSON.stringify({ action: 'autostart' }) });
      toast(r.ok ? '已重新注册开机自启' : ('注册失败：' + (r.error || '未知原因')), r.ok ? 'ok' : 'err');
      await refresh();
    } catch (err) {
      toast('注册失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $('btnReset').addEventListener('click', () => {
    if (!status || !status.defaults) return;
    const scope = $('scopeSelect').value;
    if (!confirm(scope === 'global' ? '将全局默认恢复为初始值？' : '将当前账号的搜索/任务/浏览器设置恢复为默认？')) return;
    const d = status.defaults;
    if (scope === 'global') {
      status.application = JSON.parse(JSON.stringify(d.application));
    } else if (current) {
      current.config = Object.assign({}, current.config, {
        search: Object.assign({}, d.application.search, d.overrides.search),
        tasks: Object.assign({}, d.application.tasks, d.overrides.tasks),
        browser: Object.assign({}, d.application.browser),
      });
    }
    fillForm();
    toast('已填入默认值，点击「保存设置」生效');
  });

  /* ---------------- 操作 ---------------- */
  async function doRun(accountId) {
    const r = await api('/api/run', { method: 'POST', body: JSON.stringify({ account: accountId || currentId }) });
    if (r.ok) { toast(r.message || '已开始执行', 'ok'); setTimeout(refresh, 800); }
    else toast(r.error || '无法启动', 'err');
  }
  async function doLogin(accountId) {
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: accountId || currentId }) });
    if (r.ok) toast(r.message || '已打开登录窗口', 'ok');
    else toast(r.error || '无法启动登录', 'err');
  }
  async function doRefresh(accountId) {
    const r = await api('/api/refresh', { method: 'POST', body: JSON.stringify({ account: accountId || currentId }) });
    if (r.ok) { toast(r.message ? `${r.message}（含任务与打卡进度）…` : '正在刷新账户信息…', 'ok'); setTimeout(refresh, 1200); }
    else toast(r.error || '刷新失败', 'err');
  }
  async function doVerify(accountId) {
    const id = accountId || currentId;
    const acc = ((status && status.accounts) || []).find((a) => a.id === id) || {};
    toast(`正在验证「${acc.label || id}」的必应页头和 Rewards 账号（约 15 秒）…`);
    const r = await api('/api/verify-session', { method: 'POST', body: JSON.stringify({ account: id }) });
    if (!r.ok) { toast(r.error || '验证失败', 'err', 10000); await refresh(); return; }
    const d = r.data || {};
    if (d.status === 'ok') toast(`✓ 验证通过：必应页头「${d.bingName || '—'}」与 Rewards 账号「${d.dashName || '—'}」一致${d.confidence === 'points' ? '（按积分核对）' : ''}`, 'ok', 9000);
    else if (d.status === 'mismatch') toast(`✗ 验证未通过：${d.reason}。请点「重置登录」→「登录」，用本账号重新登录。`, 'err', 15000);
    else if (d.status === 'signed-out') toast('Rewards 未登录，请先点「登录」', 'err', 9000);
    else toast(`无法确认必应会话属于本账号：${d.reason}。仅作提示，不会阻止执行。`, 'err', 12000);
    await refresh();
  }
  /**
   * 用当前账号自己的登录态打开某个页面。
   * 不直接用 <a> 打开：系统浏览器的默认配置里永远登着同一个微软账号，
   * 用它打开任务页会串号；这里交给后端用该账号的 browser-profile 开窗口。
   */
  async function doOpen(target, accountId) {
    const url = String(target || '').trim() || 'https://rewards.bing.com/dashboard';
    toast('正在用本账号的登录态打开窗口…');
    const r = await api('/api/open', {
      method: 'POST',
      body: JSON.stringify({ account: accountId || currentId, url }),
    });
    if (r.ok) toast(r.message || '已打开窗口', 'ok');
    else toast(r.error || '打开失败', 'err');
  }

  /**
   * 「使用搜索栏」这类协议任务：交给后端打开可见窗口，
   * 真实点击卡片 → 浮层里打字 → 回车。
   * 系统键盘打给当前前台窗口，所以执行期间不能切换窗口。
   */
  async function doSearchBar(accountId) {
    toast('正在打开窗口点这张卡并输入搜索词，约 20 秒，期间请不要切换窗口…');
    const r = await api('/api/searchbar', { method: 'POST', body: JSON.stringify({ account: accountId || currentId }) });
    if (r.ok) { toast(r.message || '已完成', 'ok'); setTimeout(refresh, 1500); }
    else toast(r.error || '没成功，稍后重试', 'err');
  }

  $('btnRun').addEventListener('click', () => doRun());
  $('btnLogin').addEventListener('click', () => doLogin());
  $('btnRefresh').addEventListener('click', () => doRefresh());
  $('btnOpenAccount').addEventListener('click', () => doOpen('https://rewards.bing.com/dashboard'));
  // 任务行上的「打开」按钮（事件委托：任务清单是动态重绘的）
  document.addEventListener('click', (e) => {
    const sb = e.target.closest('[data-searchbar]');
    if (sb) { e.preventDefault(); doSearchBar(); return; }

    /*
     * 「永不执行」/「恢复」：清单是全局的（所有账号共用），
     * 点一下就落盘生效 —— 不需要再回设置页点保存，下一轮执行立刻按新清单走。
     */
    const sk = e.target.closest('[data-skip]');
    if (sk) {
      e.preventDefault();
      doSkipTask(sk.getAttribute('data-skip'), sk.getAttribute('data-points'));
      return;
    }
    const un = e.target.closest('[data-unskip]');
    if (un) {
      e.preventDefault();
      doUnskipTask(un.getAttribute('data-unskip'));
      return;
    }

    const btn = e.target.closest('[data-open]');
    if (!btn) return;
    e.preventDefault();
    doOpen(btn.getAttribute('data-open'));
  });

  async function doSkipTask(title, points) {
    if (!title) return;
    const r = await api('/api/tasks/skip', {
      method: 'POST',
      body: JSON.stringify({ title, points: Number(points) || null }),
    });
    if (!r.ok) return toast(r.error || '保存失败', 'err');
    toast(r.data && r.data.added
      ? `已加入「永不执行」：${title}（所有账号都不再做）`
      : `「${title}」已在清单里`, 'ok');
    await refresh();
  }

  async function doUnskipTask(key) {
    if (!key) return;
    const r = await api('/api/tasks/unskip', { method: 'POST', body: JSON.stringify({ key }) });
    if (!r.ok) return toast(r.error || '操作失败', 'err');
    toast(r.data && r.data.removed ? '已恢复：下次执行会重新处理这一项' : '清单里没有这一项', 'ok');
    await refresh();
  }
  $('btnRunAll').addEventListener('click', async () => {
    const r = await api('/api/run-all', { method: 'POST' });
    if (r.ok) { toast(r.message || '已开始', 'ok'); setTimeout(refresh, 800); }
    else toast(r.error || '无法启动', 'err');
  });
  // 补跑未完成：只挑今天还没做完的账号立刻串行补做，不受重试间隔限制
  $('btnCheckNow').addEventListener('click', async () => {
    const r = await api('/api/check-now', { method: 'POST' });
    /*
     * 这条提示要把「到底做了什么」说全：没跑要说清为什么没跑
     * （都做完了 / 已到次数上限 / 没有可补的账号），别让人误以为按钮没反应。
     * 结论可能比较长，给 8 秒。
     */
    if (r.ok) { toast(r.message || '已开始检查', 'ok', 8000); setTimeout(refresh, 1000); }
    else toast(r.error || '检查失败', 'err', 8000);
  });
  $('btnCancel').addEventListener('click', async () => {
    const r = await api('/api/cancel', { method: 'POST' });
    toast(r.message || '', r.ok ? '' : 'err');
  });

  /* ---------------- 历史 ---------------- */
  async function loadHistory() {
    const box = $('historyList');
    const all = $('historyAll').checked;
    $('historyAccount').textContent = all ? '（全部账号）' : (current ? `· ${current.label}` : '');

    let rows = [];
    if (all) {
      for (const a of (status && status.accounts) || []) {
        const r = await api('/api/history?account=' + encodeURIComponent(a.id));
        if (r.ok) rows.push(...r.data.map((h) => Object.assign({}, h, { accountLabel: h.accountLabel || a.label })));
      }
      rows.sort((x, y) => new Date(y.startedAt) - new Date(x.startedAt));
      rows = rows.slice(0, 100);
    } else {
      const r = await api('/api/history?account=' + encodeURIComponent(currentId || ''));
      rows = r.ok ? r.data : [];
    }

    box.innerHTML = rows.length ? rows.map((h) => {
      const cls = { ok: 'ok', failed: 'failed', cancelled: 'cancelled' }[h.status] || '';
      const label = STATUS_LABEL[h.status] || h.status;
      const gain = (h.pointsAfter || 0) - (h.pointsBefore || 0);
      const trig = TRIGGER_LABEL[h.trigger] || h.trigger;
      const mobile = h.mobileApp && h.mobileApp.done != null ? ` · 移动签到 ${h.mobileApp.done}/${h.mobileApp.total}` : '';
      return `<div class="list-row">
        <div class="grow">
          <div class="title">${h.accountLabel ? esc(`[${h.accountLabel}] `) : ''}${esc(h.message || label)}</div>
          <div class="sub">${fmtDate(h.startedAt)} → ${fmtDate(h.endedAt)} · ${trig}${h.searches ? ` · 搜索 ${h.searches} 次` : ''}${h.dailySet && h.dailySet.completed ? ` · 任务 ${h.dailySet.completed} 项` : ''}${h.claimed && h.claimed.claimed ? ` · 领取 ${h.claimed.amount || ''}` : ''}${mobile}</div>
          ${h.pointsBefore != null ? `<div class="sub">积分 ${h.pointsBefore} → ${h.pointsAfter == null ? '?' : h.pointsAfter}${gain > 0 ? ` ( +${gain} )` : ''}</div>` : ''}
        </div>
        <span class="pill ${cls}">${label}</span>
      </div>`;
    }).join('') : '<div class="muted">暂无记录</div>';
  }
  $('historyAll').addEventListener('change', loadHistory);

  /* ================= 备份与恢复 ================= */

  let backupCats = [];        // 服务端返回的类别元信息
  let pickedCats = new Set(); // 已勾选的类别
  let importPreview = null;   // 待恢复的备份预览
  let backupInited = false;

  const fmtSize = (bytes) => {
    if (bytes == null) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
    return `${(bytes / 1073741824).toFixed(2)} GB`;
  };

  /** 渲染类别勾选列表 */
  function renderCats() {
    const box = $('catList');
    if (!backupCats.length) {
      box.innerHTML = '<div class="muted">没有可备份的内容。</div>';
      return;
    }
    box.innerHTML = backupCats.map((c) => {
      const picked = pickedCats.has(c.cat);
      return `<label class="cat-item${picked ? ' picked' : ''}${c.sensitive ? ' sensitive' : ''}" data-cat="${esc(c.cat)}">
        <input type="checkbox" ${picked ? 'checked' : ''} data-cat="${esc(c.cat)}" />
        <div class="cat-body">
          <div class="cat-name">${esc(c.label)}
            ${c.sensitive ? '<span class="pill warn">敏感 · 含登录 Cookie</span>' : ''}
            ${c.fileCount ? '' : '<span class="pill">空</span>'}
          </div>
          <div class="cat-desc">${esc(c.desc)}</div>
        </div>
        <div class="cat-size">${c.fileCount} 文件<br/>${fmtSize(c.bytes)}</div>
      </label>`;
    }).join('');

    // 汇总
    const sel = backupCats.filter((c) => pickedCats.has(c.cat));
    const totalBytes = sel.reduce((s, c) => s + c.bytes, 0);
    const totalFiles = sel.reduce((s, c) => s + c.fileCount, 0);
    $('catTotal').innerHTML = sel.length
      ? `已选 <strong>${sel.length}</strong> 项 · 共 <strong>${totalFiles}</strong> 个文件 · 原始体积约 <strong>${fmtSize(totalBytes)}</strong>`
        + (sel.some((c) => c.sensitive) ? ' · <span style="color:#e8b339">包含登录态，请妥善保管备份文件</span>' : '')
      : '尚未选择任何内容';
    $('btnExport').disabled = sel.length === 0;
  }

  $('catList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    if (cb.checked) pickedCats.add(cb.dataset.cat);
    else pickedCats.delete(cb.dataset.cat);
    renderCats();
  });

  $('btnCatAll').addEventListener('click', async () => {
    if (!(await ensureCats())) { toast('没有可备份的内容', 'err'); return; }
    pickedCats = new Set(backupCats.map((c) => c.cat));
    renderCats();
  });
  $('btnCatNone').addEventListener('click', async () => {
    if (!(await ensureCats())) { toast('没有可备份的内容', 'err'); return; }
    pickedCats = new Set();
    renderCats();
  });
  $('btnCatSafe').addEventListener('click', async () => {
    if (!(await ensureCats())) { toast('没有可备份的内容', 'err'); return; }
    pickedCats = new Set(backupCats.filter((c) => !c.sensitive).map((c) => c.cat));
    renderCats();
  });

  /** 拉取可备份项统计 */
  async function loadBackupCats() {
    try {
      const r = await api('/api/backup/scan');
      if (!r.ok) return;
      backupCats = r.data.categories;
      if (!backupInited) {
        // 默认勾选建议项：设置 + 历史 + 词库（不含登录态与日志）
        pickedCats = new Set(backupCats.filter((c) => ['settings', 'history', 'queries'].includes(c.cat)).map((c) => c.cat));
        backupInited = true;
      }
      renderCats();
    } catch { /* 忽略 */ }
  }

  /** 列出已有备份 */
  async function loadBackupList() {
    const box = $('backupList');
    try {
      const r = await api('/api/backup/list');
      if (!r.ok) { box.innerHTML = '<div class="muted">读取失败</div>'; return; }
      $('backupDirTip').textContent = `存放位置：${r.data.dir}`;
      if (!r.data.list.length) {
        box.innerHTML = '<div class="muted">暂无备份。点上方「导出备份」创建第一个。</div>';
        return;
      }
      box.innerHTML = r.data.list.map((f) => `
        <div class="list-row">
          <div class="grow">
            <div class="title">${esc(f.name)}</div>
            <div class="sub">${fmtSize(f.size)} · ${fmtDate(f.mtime)}</div>
          </div>
          <button class="btn sm" data-bk="download" data-name="${esc(f.name)}">下载</button>
          <button class="btn sm" data-bk="restore" data-name="${esc(f.name)}">恢复</button>
          <button class="btn sm ghost" data-bk="delete" data-name="${esc(f.name)}" style="color:#ef5b5b">删除</button>
        </div>`).join('');
    } catch {
      box.innerHTML = '<div class="muted">读取失败</div>';
    }
  }

  $('backupList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-bk]');
    if (!btn) return;
    const { bk, name } = btn.dataset;

    if (bk === 'download') {
      window.location.href = `/api/backup/download?name=${encodeURIComponent(name)}`;
      return;
    }
    if (bk === 'delete') {
      if (!confirm(`确定删除备份「${name}」？此操作不可撤销。`)) return;
      await api('/api/backup/delete', { method: 'POST', body: JSON.stringify({ name }) });
      toast('已删除', 'ok');
      loadBackupList();
      return;
    }
    if (bk === 'restore') {
      // 直接进入恢复确认（用已有备份的预览）
      const r = await api('/api/backup/scan'); void r;
      showRestorePanel(name, null);
      return;
    }
  });

  $('btnRefreshBackups').addEventListener('click', loadBackupList);

  /** 导出（异步任务 + 进度轮询） */
  $('btnExport').addEventListener('click', async () => {
    /*
     * 第一次点只做统计：登录态目录有两万个文件，扫一遍要一两秒，
     * 不适合每次进设置页都扫。扫完让用户确认勾选项，再点一次才真正打包。
     */
    if (!backupCats.length) {
      const ok = await ensureCats();
      if (!ok) { toast('没有可备份的内容', 'err'); return; }
      toast('已统计备份内容，确认下面的勾选项后再点一次「导出备份」', 'ok');
      return;
    }
    const cats = [...pickedCats];
    if (!cats.length) { toast('请先选择要备份的内容', 'err'); return; }
    const name = $('backupName').value.trim();
    const btn = $('btnExport');
    btn.disabled = true;

    try {
      const r = await api('/api/backup/export', {
        method: 'POST',
        body: JSON.stringify({ cats, name: name || undefined }),
      });
      if (!r.ok) { toast('导出失败：' + (r.error || ''), 'err'); btn.disabled = false; return; }

      const taskId = r.data.taskId;
      toast('已开始打包，进度见下方提示', 'ok');

      // 轮询进度
      let last = null;
      for (let i = 0; i < 3600; i++) {          // 最长约 1 小时（大备份可能很久）
        await new Promise((res) => setTimeout(res, 1000));
        const pr = await api('/api/backup/progress?task=' + encodeURIComponent(taskId)).catch(() => null);
        if (!pr || !pr.ok) break;
        const t = pr.data;
        last = t;
        if (t.state === 'running') {
          const pct = t.total ? Math.floor((t.done / t.total) * 100) : 0;
          btn.textContent = t.total ? `打包中 ${pct}%` : '打包中…';
          $('catTotal').innerHTML = t.total
            ? `正在打包 <strong>${t.done}</strong> / <strong>${t.total}</strong> 个文件（${pct}%）…`
            : '正在统计文件…';
        }
        if (t.state === 'done') {
          btn.textContent = '导出备份';
          btn.disabled = false;
          toast(`已导出 ${t.name}（${fmtSize(t.size)}）`, 'ok');
          $('backupName').value = '';
          loadBackupList();
          loadBackupCats();
          window.location.href = `/api/backup/download?name=${encodeURIComponent(t.name)}`;
          return;
        }
        if (t.state === 'failed') {
          toast('导出失败：' + (t.error || ''), 'err');
          break;
        }
      }
      btn.textContent = '导出备份';
      btn.disabled = false;
      renderCats();
      if (last && last.state === 'running') toast('打包仍在后台进行，可稍后到「已有备份」查看', '');
    } catch (err) {
      toast('导出失败：' + err.message, 'err');
      btn.disabled = false;
      btn.textContent = '导出备份';
    }
  });

  /* ---- 导入 ---- */
  $('btnPickImport').addEventListener('click', () => $('importFile').click());

  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) { toast('请选择 .zip 备份文件', 'err'); return; }

    const btn = $('btnPickImport');
    btn.disabled = true;
    btn.textContent = '上传中…';
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(`/api/backup/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: buf,
      });
      const j = await res.json();
      if (!j.ok) { toast('导入失败：' + (j.error || ''), 'err'); return; }
      loadBackupList();
      showRestorePanel(j.data.name, j.data.preview);
    } catch (err) {
      toast('上传失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '导入备份…';
    }
  });

  /** 显示恢复面板 */
  function showRestorePanel(name, preview) {
    importPreview = { name, preview };
    const panel = $('importPanel');
    panel.hidden = false;

    const cats = (preview && preview.manifest && preview.manifest.categories) || [];
    const counts = (preview && preview.counts) || {};

    $('importPreview').innerHTML = preview ? `
      <div class="list-row">
        <div class="grow">
          <div class="title">${esc(name)}</div>
          <div class="sub">创建于 ${esc(preview.manifest.createdAt || '未知')} ·
            程序版本 ${esc(String(preview.manifest.appVersion || '?'))} ·
            包含 ${preview.manifest.entryCount} 个文件（${fmtSize(preview.manifest.totalBytes)}）</div>
          <div class="sub">原账号：${esc((preview.manifest.accounts || []).map((a) => a.label || a.id).join('、') || '无')}</div>
        </div>
      </div>` : `<div class="muted">将恢复备份「${esc(name)}」（未读取到预览信息，将按其中实际内容处理）</div>`;

    // 只允许恢复备份中确实包含的类别
    const available = cats.length ? cats : backupCats.map((c) => c.cat);
    $('importCats').innerHTML = available.map((cat) => {
      const meta = backupCats.find((c) => c.cat === cat) || { label: cat, desc: '', sensitive: false };
      return `<label class="switch">
        <input type="checkbox" data-icat="${esc(cat)}" checked />
        <span></span>${esc(meta.label)}${counts[cat] ? `（${counts[cat]}）` : ''}${meta.sensitive ? ' ⚠' : ''}
      </label>`;
    }).join('') || '<span class="muted">该备份不含可恢复内容</span>';

    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  $('btnCancelImport').addEventListener('click', () => {
    $('importPanel').hidden = true;
    importPreview = null;
  });

  $('btnRestore').addEventListener('click', async () => {
    if (!importPreview || !importPreview.name) { toast('请先选择备份文件', 'err'); return; }
    const mode = $('importMode').value;
    const cats = [...$('importCats').querySelectorAll('input[data-icat]:checked')].map((i) => i.dataset.icat);
    if (!cats.length) { toast('请至少选择一项要恢复的内容', 'err'); return; }

    const warn = mode === 'overwrite'
      ? `将以「覆盖」方式恢复：\n\n选择的内容会用备份中的数据完整替换，本地同名数据会被覆盖。\n\n确定继续？`
      : `将以「合并」方式恢复：\n\n保留本地数据，补充备份中的内容，不会删除任何东西。\n\n确定继续？`;
    if (!confirm(warn)) return;

    const btn = $('btnRestore');
    btn.disabled = true;
    btn.textContent = '恢复中…';
    // 大备份恢复可能耗时较久（登录态可达数百 MB），先给个进度提示
    const t0 = Date.now();
    const ticker = setInterval(() => {
      const secs = Math.round((Date.now() - t0) / 1000);
      btn.textContent = `恢复中… ${secs}s`;
    }, 1000);
    try {
      const r = await api('/api/backup/restore', {
        method: 'POST',
        body: JSON.stringify({ name: importPreview.name, mode, cats }),
      });
      if (!r.ok) { toast('恢复失败：' + (r.error || ''), 'err'); return; }
      const a = r.data.applied;
      const parts = [];
      if (a.settings) parts.push('设置');
      if (a.history) parts.push(`历史(${a.history})`);
      if (a.queries) parts.push(`词库(${a.queries})`);
      if (a.screenshots) parts.push(`截图(${a.screenshots})`);
      if (a.logs) parts.push(`日志(${a.logs})`);
      if (a.profiles) parts.push(`登录态(${a.profiles})`);
      toast(`恢复完成：${parts.join('、') || '无变更'}`, 'ok');
      $('importPanel').hidden = true;
      importPreview = null;
      await refresh();
      loadBackupCats();
    } catch (err) {
      toast('恢复失败：' + err.message, 'err');
    } finally {
      clearInterval(ticker);
      btn.disabled = false;
      btn.textContent = '开始恢复';
    }
  });

  /* ================= 设置页附带的「数据」区：备份 + 存储清理 ================= */

  /**
   * 进入设置页时刷新。
   *
   * 刻意**不**在这里扫备份体积：登录态目录动辄两万个文件 / 2 GB，
   * 每次进设置都走一遍会明显卡顿。改成点「导出/导入」时才统计（ensureCats）。
   */
  async function refreshSettingsExtras() {
    loadStorage();
    await loadBackupList();
  }

  /** 首次需要备份数据时才统计体积，并给一个保守的默认勾选 */
  async function ensureCats() {
    if (backupCats.length) return true;
    await loadBackupCats();
    return backupCats.length > 0;
  }

  /* ---------------- 存储与清理 ---------------- */

  /** 清理项：key 与 POST /api/storage/clear 的 targets 对应 */
  const STORAGE_ROWS = [
    {
      key: 'logs',
      name: '运行日志',
      desc: (d) => (d.logs.files
        ? `data/logs 下 ${d.logs.files} 个历史日志文件（今天的 1 个会保留，正在写）`
        : '没有可清理的历史日志'),
      count: (d) => d.logs.files,
      size: (d) => d.logs.bytes,
      unit: '个文件',
    },
    {
      key: 'screenshots',
      name: '失败截图',
      desc: (d) => (d.screenshots.files ? '出错时保存的页面截图，排查完即可删除' : '没有截图'),
      count: (d) => d.screenshots.files,
      size: (d) => d.screenshots.bytes,
      unit: '张',
    },
    {
      key: 'history',
      name: '运行记录',
      desc: (d) => (d.history.entries
        ? `${d.history.accounts} 个账号共 ${d.history.entries} 条逐次执行记录（累计次数与累计积分保留）`
        : '没有记录'),
      count: (d) => d.history.entries,
      size: (d) => d.history.bytes,
      unit: '条',
    },
  ];

  async function loadStorage() {
    const box = $('storageList');
    if (!box) return;
    const r = await api('/api/storage').catch(() => ({ ok: false }));
    if (!r.ok) {
      box.innerHTML = '<div class="muted">统计失败，稍后再试。</div>';
      return;
    }
    const d = r.data;
    const total = d.logs.bytes + d.screenshots.bytes;
    box.innerHTML = STORAGE_ROWS.map((row) => {
      const n = row.count(d);
      const bytes = row.size(d);
      return `<div class="list-row">
        <div class="grow">
          <div class="title">${row.name} <span class="pill">${n} ${row.unit}</span></div>
          <div class="sub">${esc(row.desc(d))}</div>
        </div>
        <span class="storage-size">${fmtSize(bytes)}</span>
        <button class="btn sm ghost" data-clear="${row.key}" ${n ? '' : 'disabled'}>清理</button>
      </div>`;
    }).join('') + `<div class="cat-total">可释放空间约 <strong>${fmtSize(total)}</strong>`
      + `<span class="muted">（累计执行次数与累计积分不受影响）</span></div>`;
  }

  $('btnStorageRefresh')?.addEventListener('click', loadStorage);

  $('storageList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-clear]');
    if (!btn) return;
    const key = btn.dataset.clear;
    const row = STORAGE_ROWS.find((x) => x.key === key);
    if (!row) return;
    const label = { logs: '历史运行日志', screenshots: '失败截图', history: '逐次运行记录' }[key] || row.name;
    const extra = key === 'history' ? '\n\n注意：概览里的「最近执行」会变空，累计次数与累计积分保留。' : '';
    if (!confirm(`确定清理${label}？此操作不可撤销。${extra}`)) return;
    btn.disabled = true;
    const r = await api('/api/storage/clear', { method: 'POST', body: JSON.stringify({ targets: [key] }) });
    if (!r.ok) {
      toast('清理失败：' + (r.error || ''), 'err');
      btn.disabled = false;
      return;
    }
    const n = r.data[key] ?? 0;
    toast(`已清理 ${n} ${row.unit}`, 'ok');
    await loadStorage();
  });

  /* ---------------- 日志 ---------------- */
  const logBox = $('logBox');
  function appendLog(e) {
    const line = document.createElement('span');
    line.className = 'log-line ' + (e.level || 'info');
    const time = (e.time || '').split(' ')[1] || '';
    line.innerHTML = `<span class="log-time">${esc(time)}</span>${esc(e.message)}`;
    logBox.appendChild(line);
    while (logBox.childNodes.length > 1000) logBox.removeChild(logBox.firstChild);
    if ($('autoScroll').checked) logBox.scrollTop = logBox.scrollHeight;
  }
  $('btnClearLogs').addEventListener('click', () => { logBox.innerHTML = ''; });

  $('btnSkipClear').addEventListener('click', async () => {
    const n = skipList().length;
    if (!n) return toast('清单已经是空的', '');
    if (!confirm(`清空「永不执行」清单（共 ${n} 项）？\n清空后这些任务会重新被自动处理。`)) return;
    const r = await api('/api/tasks/skip-clear', { method: 'POST' });
    if (r.ok) { toast('清单已清空', 'ok'); await refresh(); }
    else toast(r.error || '操作失败', 'err');
  });

  function connectSSE() {
    const es = new EventSource('/api/events');
    es.addEventListener('log', (ev) => {
      try { appendLog(JSON.parse(ev.data)); } catch { /* 忽略 */ }
    });
    es.addEventListener('notice', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        toast(d.message, d.level === 'success' ? 'ok' : d.level === 'error' ? 'err' : '');
      } catch { /* 忽略 */ }
    });
    es.addEventListener('status', () => refresh());
    es.onopen = () => setConn(true);
    es.onerror = () => setConn(false);
  }

  function setConn(ok) {
    $('connDot').className = 'dot ' + (ok ? 'ok' : 'bad');
    $('connText').textContent = ok ? '已连接' : '连接断开';
  }

  /* ---------------- 拉取与调度 ---------------- */
  function renderAll() {
    renderAccountTabs();
    renderDashboard();
    renderAccounts();
    renderSkipList();
    // 用户正在编辑设置时不要重填表单，否则输入会被轮询覆盖
    if (!saving && !formDirty) fillForm();
    updateDirtyHint();
  }

  /**
   * 设置页「永不执行的任务」清单。
   * 数据来自 /api/status 的 taskSkips（每次轮询都带着），不再单独请求。
   */
  function renderSkipList() {
    const box = $('skipList');
    const cnt = $('skipCount');
    if (!box) return;
    const list = skipList();
    if (cnt) cnt.textContent = String(list.length);
    box.innerHTML = list.length
      ? list.map((s) => `<div class="list-row">
        <div class="grow">
          <div class="title">${esc(s.title)}${s.points ? ` <span class="pill">+${s.points}</span>` : ''}</div>
          <div class="sub">加入于 ${relTime(s.at)} · 所有账号都不再处理这一项</div>
        </div>
        <button class="btn ghost sm" data-unskip="${esc(s.key || '')}">恢复</button>
      </div>`).join('')
      : '<div class="muted">清单是空的。在账号页的任务清单里，每一项后面都有「永不执行」。</div>';
  }

  /** 只补拉当前账号的最近执行记录（切账号时用，避免整轮刷新） */
  async function refreshHistoryForCurrent() {
    if (!current) return;
    const h = await api('/api/history?account=' + encodeURIComponent(current.id));
    current.recentHistory = h.ok ? h.data : [];
  }

  async function refresh() {
    try {
      const r = await api('/api/status');
      if (!r.ok) return;
      status = r.data;
      if (!currentId || !status.accounts.some((a) => a.id === currentId)) {
        currentId = (status.accounts[0] && status.accounts[0].id) || null;
        if (currentId) localStorage.setItem('dsh-rewards-account', currentId);
      }
      current = status.accounts.find((a) => a.id === currentId) || null;
      await refreshHistoryForCurrent();
      renderAll();
      setConn(true);
    } catch (e) {
      /*
       * 以前这里是 `catch {}`：渲染一抛异常就只剩左下角「未连接」，
       * 页面停在旧内容上，谁也不道错在哪（排查一次要翻半小时）。至少留个现场。
       */
      console.error('刷新页面状态失败：', e);
      setConn(false);
    }
  }

  (async () => {
    const logs = await api('/api/logs').catch(() => ({ ok: false }));
    if (logs.ok) logs.data.forEach(appendLog);
    await refresh();
    await loadHistory();
    connectSSE();
    /*
     * 页面在后台（切到别的标签/最小化）时停掉轮询：
     * 原来不管可见与否都每 5 秒拉一次状态 + 重绘整页，纯属白耗。
     * 回到页面时立刻补一次，不会看到旧数据。
     */
    setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    setInterval(() => { if (!document.hidden) loadHistory(); }, 25000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      refresh();
      loadHistory();
    });
  })();
})();
