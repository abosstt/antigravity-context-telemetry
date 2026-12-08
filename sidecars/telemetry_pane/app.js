(() => {
  const POLL_MS = 800;
  const LIMIT_STORAGE_KEY = 'agy-context-telemetry-limit-v1';
  const TAB_STORAGE_KEY = 'agy-context-telemetry-tab-v1';
  const SORT_STORAGE_KEY = 'agy-context-telemetry-filesort-v1';
  const VIEW_STORAGE_KEY = 'agy-context-telemetry-fileview-v1';
  const ROLE_STORAGE_KEY = 'agy-context-telemetry-filerole-v1';
  const KIND_STORAGE_KEY = 'agy-context-telemetry-filekind-v1';
  const FOLD_STORAGE_KEY = 'agy-context-telemetry-turnfold-v1';
  const MONITOR_VIEW_KEY = 'agy-context-telemetry-mview-v1';
  const MONITOR_FOLD_KEY = 'agy-context-telemetry-mfold-v1';
  const WRAP_STORAGE_KEY = 'agy-context-telemetry-viewerwrap-v1';
  const CTX_BD_OPEN_KEY = 'agy-context-telemetry-ctxbd-v1';
  const MOTION_STORAGE_KEY = 'agy-context-telemetry-motion-v1';
  const QUOTA_POLL_MS = 4 * 60 * 1000;
  const CTX_BD_THROTTLE_MS = 10 * 1000;
  const BASE_DOC_TITLE = 'Context & Speed';
  const DEFAULT_STALL_MS = 3 * 60 * 1000;
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(location.search);
  const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  const VALID_ROLES = new Set(['all', 'output', 'intermediate', 'reference']);
  const VALID_KINDS = new Set(['all', 'modified', 'link', 'read']);
  const savedRole = loadPref(ROLE_STORAGE_KEY, 'all');
  const savedKind = loadPref(KIND_STORAGE_KEY, 'all');

  const state = {
    conv: '',
    tab: loadPref(TAB_STORAGE_KEY, 'monitor'),
    limitPref: loadPref(LIMIT_STORAGE_KEY, 'auto'),
    monitorView: loadPref(MONITOR_VIEW_KEY, 'grouped') === 'flat' ? 'flat' : 'grouped',
    monitorFoldMap: loadJsonPref(MONITOR_FOLD_KEY, {}),
    fileSort: loadPref(SORT_STORAGE_KEY, 'mtime'),
    fileView: loadPref(VIEW_STORAGE_KEY, 'grouped'),
    fileRole: VALID_ROLES.has(savedRole) ? savedRole : 'all',
    fileKind: VALID_KINDS.has(savedKind) ? savedKind : 'all',
    turnFoldMap: loadJsonPref(FOLD_STORAGE_KEY, {}),
    telemetryEtag: '',
    telemetry: null,
    filesEtag: '',
    files: [],
    turns: [],
    fileQuery: '',
    fileExts: new Set(),
    lastOk: 0,
    runtimeTools: null,
    runtimeOpen: false,
    lastRuntimePoll: 0,
    lastRuntimeSig: '',
    lastStallAlertKey: '',
    lastHaltAlertKey: '',
    hasPolledConvOnce: false,
    quota: null,
    quotaLoading: false,
    lastQuotaPoll: 0,
    lastQuotaRenderSig: '',
    ctxBreakdown: null,
    ctxBreakdownOpen: loadPref(CTX_BD_OPEN_KEY, '0') === '1',
    ctxBreakdownConv: '',
    ctxBreakdownStepKey: '',
    lastCtxBreakdownPoll: 0,
    motionEnabled: loadPref(MOTION_STORAGE_KEY, '1') !== '0',
    issueHistoryOpen: false,
    openIssueDebugIds: new Set(),
    issueById: new Map(),
    titleFlashTimer: 0,
    ctxTarget: null,
    ctxRowKey: '',
    toastTimer: 0,
    updateInfo: null,
    checkingUpdate: false,
    applyingUpdate: false,
    inlineMap: new Map(),
    viewer: {
      open: false,
      item: null,
      payload: null,
      loading: false,
      error: '',
      mdRendered: true,
      wrap: loadPref(WRAP_STORAGE_KEY, '1') !== '0',
      findQuery: '',
      hitIndex: 0,
      totalHits: 0,
      stale: false,
    },
  };

  let inlineReqSeq = 0;
  let hasInitializedTab = false;
  let hasPlayedMonitorEntrance = false;
  let hasPlayedQuotaEntrance = false;
  let ctxCloseTimer = 0;
  let ctxLeaveTimer = 0;
  let viewerCloseTimer = 0;

  const CT_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const CT_SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
  const metricAnimMap = new Map();
  const animOpenMonitorTurns = new Set();
  const animOpenFileTurns = new Set();
  const animOpenInlineKeys = new Set();
  const closingMonitorTurns = new Set();
  const closingFileTurns = new Set();
  const closingInlineKeys = new Set();

  function turnTierClass(turnsAgo) {
    const n = Number(turnsAgo);
    if (!Number.isFinite(n) || n <= 0) return 'tier-0';
    if (n === 1) return 'tier-1';
    return n % 2 === 0 ? 'tier-even' : 'tier-odd';
  }

  function prefersReducedMotion() {
    if (state && state.motionEnabled === false) return true;
    try {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  }

  function applyMotionPref() {
    const enabled = state.motionEnabled !== false;
    if (document.documentElement?.dataset) {
      document.documentElement.dataset.motion = enabled ? 'on' : 'off';
    }
    const btn = $('btn-motion-toggle');
    const lbl = $('motion-toggle-label');
    if (btn) {
      btn.classList.toggle('is-off', !enabled);
      btn.setAttribute('aria-pressed', String(enabled));
      btn.title = enabled ? '已开启动效（点击关闭，切换为静态简洁视图）' : '已关闭动效（点击开启流光与弹性滚数）';
    }
    if (lbl) lbl.textContent = enabled ? '动效' : '静态';
  }

  function canAnimate(el) {
    return Boolean(el && typeof el.animate === 'function' && !prefersReducedMotion());
  }

  function restartCssAnim(el, cls) {
    if (!el || !el.classList) return;
    el.classList.remove(cls);
    if (canAnimate(el)) {
      void el.offsetWidth;
    }
    el.classList.add(cls);
  }

  function stopActiveAnim(el) {
    if (!el) return;
    if (typeof el.getAnimations === 'function') {
      try {
        for (const a of el.getAnimations()) a.cancel();
      } catch {
        // Ignore detached or mock elements.
      }
    }
    if (el.dataset) delete el.dataset.animClosing;
    if (el.style) el.style.overflow = '';
  }

  function animateOpen(el, { duration = 320, delay = 0, slideY = -6, includePadding = false } = {}) {
    if (!canAnimate(el)) return;
    stopActiveAnim(el);
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
    const rawMaxH = cs?.maxHeight && cs.maxHeight !== 'none' ? Number.parseFloat(cs.maxHeight) : Infinity;
    const targetHeight = Math.min(el.scrollHeight, Number.isFinite(rawMaxH) && rawMaxH > 0 ? rawMaxH : el.scrollHeight);
    if (!(targetHeight > 0)) return;
    const peakHeight = Math.min(targetHeight * 1.045, Number.isFinite(rawMaxH) && rawMaxH > 0 ? rawMaxH : targetHeight * 1.045);
    const fromFrame = { height: '0px', opacity: 0, transform: `translateY(${slideY}px) scale(0.985)` };
    const midFrame = { offset: 0.7, height: `${peakHeight.toFixed(1)}px`, opacity: 1, transform: 'translateY(1.5px) scale(1.004)' };
    const toFrame = { height: `${targetHeight}px`, opacity: 1, transform: 'translateY(0) scale(1)' };
    if (includePadding) {
      fromFrame.paddingTop = '0px';
      fromFrame.paddingBottom = '0px';
      fromFrame.borderTopWidth = '0px';
      midFrame.paddingTop = cs?.paddingTop || '9px';
      midFrame.paddingBottom = cs?.paddingBottom || '9px';
      midFrame.borderTopWidth = cs?.borderTopWidth || '1px';
      toFrame.paddingTop = cs?.paddingTop || '9px';
      toFrame.paddingBottom = cs?.paddingBottom || '9px';
      toFrame.borderTopWidth = cs?.borderTopWidth || '1px';
    }
    el.style.overflow = 'hidden';
    const anim = el.animate([fromFrame, midFrame, toFrame], {
      duration,
      delay,
      easing: CT_EASE,
      fill: delay > 0 ? 'backwards' : 'none',
    });
    const cleanup = () => {
      if (el.style) el.style.overflow = '';
      try { anim.cancel(); } catch {}
    };
    if (anim?.finished && typeof anim.finished.then === 'function') {
      anim.finished.then(cleanup, cleanup);
    } else {
      cleanup();
    }
  }

  function animateMorphHeight(el, prevHeight, { duration = 200 } = {}) {
    if (!canAnimate(el) || !(prevHeight > 0)) return;
    const nextHeight = el.scrollHeight;
    if (!(nextHeight > 0) || Math.abs(nextHeight - prevHeight) < 3) return;
    stopActiveAnim(el);
    el.style.overflow = 'hidden';
    const anim = el.animate(
      [{ height: `${prevHeight}px` }, { height: `${nextHeight}px` }],
      { duration, easing: CT_EASE }
    );
    const cleanup = () => {
      if (el.style) el.style.overflow = '';
      try { anim.cancel(); } catch {}
    };
    if (anim?.finished && typeof anim.finished.then === 'function') {
      anim.finished.then(cleanup, cleanup);
    } else {
      cleanup();
    }
  }

  function animateCollapse(el, onDone, { duration = 250, slideY = -6, includePadding = false } = {}) {
    if (!canAnimate(el) || el.dataset?.animClosing === '1') {
      if (onDone) onDone();
      return;
    }
    const startHeight = el.offsetHeight || el.scrollHeight;
    if (!(startHeight > 0)) {
      if (onDone) onDone();
      return;
    }
    stopActiveAnim(el);
    if (el.dataset) el.dataset.animClosing = '1';
    el.style.overflow = 'hidden';
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
    const fromFrame = { height: `${startHeight}px`, opacity: 1, transform: 'translateY(0) scale(1)' };
    const tuckFrame = { offset: 0.18, height: `${(startHeight * 1.022).toFixed(1)}px`, opacity: 1, transform: 'translateY(1px) scale(1.003)' };
    const toFrame = { height: '0px', opacity: 0, transform: `translateY(${slideY}px) scale(0.985)` };
    if (includePadding) {
      fromFrame.paddingTop = cs?.paddingTop || '9px';
      fromFrame.paddingBottom = cs?.paddingBottom || '9px';
      fromFrame.borderTopWidth = cs?.borderTopWidth || '1px';
      tuckFrame.paddingTop = cs?.paddingTop || '9px';
      tuckFrame.paddingBottom = cs?.paddingBottom || '9px';
      tuckFrame.borderTopWidth = cs?.borderTopWidth || '1px';
      toFrame.paddingTop = '0px';
      toFrame.paddingBottom = '0px';
      toFrame.borderTopWidth = '0px';
    }
    const anim = el.animate([fromFrame, tuckFrame, toFrame], {
      duration,
      easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
      fill: 'forwards',
    });
    const finalize = () => {
      if (el.dataset) delete el.dataset.animClosing;
      if (el.style) el.style.overflow = '';
      try { anim.cancel(); } catch {}
      if (onDone) onDone();
    };
    if (anim?.finished && typeof anim.finished.then === 'function') {
      anim.finished.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  function animateCaretOpen(headEl, delay = 0) {
    const caret = headEl?.querySelector?.('.group-caret');
    if (!canAnimate(caret)) return;
    const anim = caret.animate(
      [{ transform: 'rotate(0deg)' }, { transform: 'rotate(90deg)' }],
      { duration: 280, delay, easing: CT_SPRING, fill: delay > 0 ? 'backwards' : 'none' }
    );
    const cleanup = () => { try { anim.cancel(); } catch {} };
    if (anim?.finished && typeof anim.finished.then === 'function') {
      anim.finished.then(cleanup, cleanup);
    }
  }

  function clearAnimatedNumber(el, key, fallbackText = '—') {
    const entry = metricAnimMap.get(key);
    if (entry?.rafId) cancelAnimationFrame(entry.rafId);
    metricAnimMap.delete(key);
    if (el && typeof fallbackText === 'string') {
      el.textContent = fallbackText;
    }
  }

  function animateNumber(el, key, target, formatter, { duration = 540, fromZero = false } = {}) {
    if (!el) return;
    if (!Number.isFinite(target)) {
      clearAnimatedNumber(el, key);
      return;
    }
    const prev = metricAnimMap.get(key);
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function' || (!fromZero && (!prev || !Number.isFinite(prev.value)))) {
      if (prev?.rafId) cancelAnimationFrame(prev.rafId);
      metricAnimMap.set(key, { el, value: target, target, formatter, rafId: 0 });
      el.textContent = formatter(target);
      return;
    }
    if (!fromZero && Math.abs(target - prev.value) < 1e-6) {
      metricAnimMap.set(key, { el, value: target, target, formatter, rafId: 0 });
      el.textContent = formatter(target);
      return;
    }
    if (prev?.rafId) cancelAnimationFrame(prev.rafId);
    const fromVal = fromZero ? 0 : prev.value;
    const t0 = performance.now();
    if (fromZero) el.textContent = formatter(0);
    const step = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const cur = fromVal + (target - fromVal) * eased;
      el.textContent = formatter(p >= 1 ? target : cur);
      if (p < 1) {
        const rafId = requestAnimationFrame(step);
        metricAnimMap.set(key, { el, value: cur, target, formatter, rafId });
      } else {
        metricAnimMap.set(key, { el, value: target, target, formatter, rafId: 0 });
      }
    };
    const rafId = requestAnimationFrame(step);
    metricAnimMap.set(key, { el, value: fromVal, target, formatter, rafId });
  }

  function sweepBarsFromZero(bars) {
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const targets = [];
    for (const bar of bars || []) {
      if (!bar || !bar.style) continue;
      const w = bar.style.width;
      if (!w) continue;
      targets.push({ el: bar, width: w });
      bar.style.transition = 'none';
      bar.style.width = '0%';
    }
    if (targets.length === 0) return;
    void document.body.offsetWidth;
    requestAnimationFrame(() => {
      for (const { el, width } of targets) {
        el.style.transition = '';
        el.style.width = width;
      }
    });
  }

  function replayMonitorEntrance() {
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const bars = [
      $('ctx-bar-cache'),
      $('ctx-bar-new'),
      ...document.querySelectorAll('#quota-body .quota-bar-fill, #turns-list .turn-share-fill'),
    ].filter(Boolean);
    sweepBarsFromZero(bars);

    const ringFg = $('ctx-ring-fg');
    if (ringFg && ringFg.style?.strokeDashoffset) {
      const targetOffset = ringFg.style.strokeDashoffset;
      const fullCircum = ringFg.style.strokeDasharray || '182.212';
      ringFg.style.transition = 'none';
      ringFg.style.strokeDashoffset = fullCircum;
      void document.body.offsetWidth;
      requestAnimationFrame(() => {
        ringFg.style.transition = '';
        ringFg.style.strokeDashoffset = targetOffset;
      });
    }

    for (const [key, entry] of metricAnimMap.entries()) {
      if (key === 'files-badge') continue;
      if (!entry?.el || !entry.el.isConnected || !Number.isFinite(entry.target) || typeof entry.formatter !== 'function') continue;
      animateNumber(entry.el, key, entry.target, entry.formatter, { fromZero: true, duration: 580 });
    }
  }

  function formatRollNumber(val, fmt) {
    if (fmt === 'tokens') return fmtTokens(val);
    if (fmt === 'fixed1') return val.toFixed(1);
    if (fmt === 'int') return String(Math.round(val));
    if (fmt === 'speed') return fmtSpeed(val);
    if (fmt === 'delta') return fmtDeltaTokens(val);
    return String(Math.round(val));
  }

  function rollValueFromZero(el) {
    if (!el || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const target = Number(el.dataset?.rollTo);
    const fmt = el.dataset?.rollFmt || 'int';
    if (!Number.isFinite(target)) return;
    if (el._ctRollRaf) cancelAnimationFrame(el._ctRollRaf);
    const t0 = performance.now();
    const dur = 460;
    const tick = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      const cur = target * eased;
      el.textContent = formatRollNumber(p >= 1 ? target : cur, fmt);
      if (p < 1) {
        el._ctRollRaf = requestAnimationFrame(tick);
      } else {
        el._ctRollRaf = 0;
      }
    };
    el.textContent = formatRollNumber(0, fmt);
    el._ctRollRaf = requestAnimationFrame(tick);
  }

  function staggerPopAndRoll(container, itemSelector) {
    if (!container || prefersReducedMotion()) return;
    if (itemSelector && typeof container.querySelectorAll === 'function') {
      const items = container.querySelectorAll(itemSelector);
      items.forEach((item, idx) => {
        if (!item?.style) return;
        item.style.setProperty('--ct-stagger', `${Math.min(idx * 48, 380)}ms`);
        restartCssAnim(item, 'ct-stagger-item');
      });
    }
    if (typeof container.querySelectorAll === 'function') {
      container.querySelectorAll('.ct-roll-val').forEach(rollValueFromZero);
    }
  }

  function syncFilterPillsSlider() {
    const bar = document.querySelector('.filter-pills');
    if (!bar) return;
    bar.setAttribute('data-active-role', state.fileRole || 'all');
    const slider = bar.querySelector('.filter-pills-slider');
    const active = bar.querySelector('.filter-pill.active');
    if (slider && active && active.offsetWidth > 0) {
      slider.style.width = `${active.offsetWidth}px`;
      slider.style.height = `${active.offsetHeight}px`;
      slider.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
      slider.classList.add('is-ready');
    }
  }

  function syncSlidingTabs() {
    const primary = document.querySelector('.primary-tabs');
    if (primary) {
      const slider = primary.querySelector('.seg-slider');
      const active = primary.querySelector('.tab.active');
      if (slider && active && active.offsetWidth > 0) {
        slider.style.width = `${active.offsetWidth}px`;
        slider.style.transform = `translateX(${active.offsetLeft - 3}px)`;
      }
    }
    document.querySelectorAll('.view-mode-pills').forEach((group) => {
      const slider = group.querySelector('.seg-slider');
      const active = group.querySelector('.mini-pill.active');
      if (slider && active && active.offsetWidth > 0) {
        slider.style.width = `${active.offsetWidth}px`;
        slider.style.transform = `translateX(${active.offsetLeft - 2}px)`;
      }
    });
    syncFilterPillsSlider();
  }

  function loadPref(key, fallback) {
    try {
      const saved = localStorage.getItem(key);
      if (saved) return saved;
    } catch {
      // Ignore storage errors in restricted frames.
    }
    return fallback;
  }

  function loadJsonPref(key, fallback) {
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // Ignore storage errors.
    }
    return fallback;
  }

  function savePref(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch {
      // Ignore storage errors.
    }
  }

  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function fmtTokens(n) {
    if (!Number.isFinite(n)) return '—';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
    return String(Math.round(n));
  }

  function fmtBytes(b) {
    if (!Number.isFinite(b) || b < 0) return '';
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${b} B`;
  }

  function fmtDur(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function fmtTurnDur(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    if (ms < 1000) return '<1s';
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const totalSec = Math.round(sec);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}h ${m}m`;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }

  function fmtDeltaTokens(delta) {
    if (!Number.isFinite(delta)) return '—';
    if (delta === 0) return '0';
    return `${delta > 0 ? '+' : '-'}${fmtTokens(Math.abs(delta))}`;
  }

  function fmtMtime(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}:${ss}`;
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:${mm}`;
  }

  function fmtSpeed(tps) {
    if (!Number.isFinite(tps) || tps <= 0) return '—';
    return `${tps.toFixed(1)}`;
  }

  function showToast(msg, { warn = false, duration = 2400 } = {}) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('warn', Boolean(warn));
    el.classList.remove('hidden');
    restartCssAnim(el, 'ct-toast-in');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add('hidden');
      el.classList.remove('ct-toast-in', 'warn');
    }, duration);
  }

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  async function apiGet(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.ok === false) {
      throw new Error(payload.error || `请求失败 (${res.status})`);
    }
    return payload;
  }

  // ---------- Tab switching ----------
  function selectTab(nextTab) {
    const prevTab = state.tab;
    state.tab = nextTab === 'files' ? 'files' : 'monitor';
    savePref(TAB_STORAGE_KEY, state.tab);
    const isMonitor = state.tab === 'monitor';
    $('tabbtn-monitor').classList.toggle('active', isMonitor);
    $('tabbtn-files').classList.toggle('active', !isMonitor);
    $('tabbtn-monitor').setAttribute('aria-selected', String(isMonitor));
    $('tabbtn-files').setAttribute('aria-selected', String(!isMonitor));
    $('panel-monitor').classList.toggle('hidden', !isMonitor);
    $('panel-files').classList.toggle('hidden', isMonitor);
    $('monitor-controls')?.classList.toggle('hidden', !isMonitor);
    if (hasInitializedTab && prevTab !== state.tab) {
      restartCssAnim($(isMonitor ? 'panel-monitor' : 'panel-files'), 'ct-panel-enter');
      if (isMonitor) {
        replayMonitorEntrance();
      } else {
        if (state.files.length > 0) {
          animateNumber($('files-badge'), 'files-badge', state.files.length, (v) => String(Math.round(v)), { fromZero: true, duration: 420 });
        }
        staggerFilesList($('files-list'));
      }
    }
    hasInitializedTab = true;
    closeCtxMenu(true);
    if (typeof closeActiveDropdown === 'function') closeActiveDropdown();
    if (typeof closeExtMenu === 'function') closeExtMenu();
    if (isMonitor && typeof closeViewer === 'function') closeViewer(true);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSlidingTabs);
  }

  $('tabbtn-monitor').addEventListener('click', () => selectTab('monitor'));
  $('tabbtn-files').addEventListener('click', () => selectTab('files'));

  // ---------- Monitor tab ----------
  function resolveLimit(data) {
    if (state.limitPref === 'auto') {
      const bd = state.ctxBreakdown;
      if (bd?.available && bd.maxContextTokens > 0 && state.ctxBreakdownConv === state.conv) {
        return {
          limit: bd.maxContextTokens,
          note: `Auto (官方 ${fmtTokens(bd.maxContextTokens)})`,
        };
      }
      return {
        limit: data?.inferredLimit || 1_000_000,
        note: `Auto (${data?.inferredFrom || '1M'})`,
      };
    }
    const num = Number(state.limitPref);
    if (Number.isFinite(num) && num > 0) {
      return { limit: num, note: `手动 (${fmtTokens(num)})` };
    }
    return { limit: 1_000_000, note: '默认 1M' };
  }

  const customSelectMap = new Map();
  let openDropdownRec = null;
  let ddAutoCloseTimer = null;

  function dotToneForOption(selectId, val) {
    if (selectId === 'files-kind') {
      if (val === 'modified') return 'cache';
      if (val === 'link') return 'primary';
      if (val === 'read') return 'warn';
      return 'cyan';
    }
    if (selectId === 'files-sort') {
      return val === 'mtime' ? 'violet' : 'cyan';
    }
    if (val === 'auto') return 'cyan';
    if (val === '512000') return 'violet';
    if (val === '1000000' || val === '1048576') return 'cache';
    if (val === 'custom') return 'primary';
    return 'warn';
  }

  function cancelDdAutoClose() {
    if (ddAutoCloseTimer) {
      clearTimeout(ddAutoCloseTimer);
      ddAutoCloseTimer = null;
    }
  }

  function closeActiveDropdown() {
    cancelDdAutoClose();
    const rec = openDropdownRec;
    if (!rec) return;
    openDropdownRec = null;
    rec.wrapper.classList.remove('is-open');
    rec.menu.classList.remove('is-open');
    rec.trigger.setAttribute('aria-expanded', 'false');
  }

  function scheduleDdAutoClose(delayMs = 180) {
    if (!openDropdownRec || ddAutoCloseTimer) return;
    ddAutoCloseTimer = setTimeout(() => {
      ddAutoCloseTimer = null;
      closeActiveDropdown();
    }, delayMs);
  }

  function syncCustomSelect(selectEl) {
    const rec = customSelectMap.get(selectEl);
    if (rec) rec.sync();
  }

  function enhanceCustomSelect(selectEl, defaultVal) {
    if (!selectEl || customSelectMap.has(selectEl)) return;
    selectEl.classList.add('ct-native-select-hidden');
    selectEl.tabIndex = -1;

    const wrapper = document.createElement('div');
    wrapper.className = 'ct-dd';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'ct-dd-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (selectEl.getAttribute('aria-label')) {
      trigger.setAttribute('aria-label', selectEl.getAttribute('aria-label'));
    }
    if (selectEl.title) trigger.title = selectEl.title;
    trigger.innerHTML =
      '<span class="ct-dd-val"></span>' +
      '<svg class="ct-dd-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    wrapper.appendChild(trigger);
    selectEl.insertAdjacentElement('afterend', wrapper);

    const menu = document.createElement('div');
    menu.className = 'ct-dd-menu';
    menu.setAttribute('role', 'listbox');
    document.body.appendChild(menu);

    const valSpan = trigger.querySelector('.ct-dd-val');

    function moveTrack(item) {
      const track = menu.querySelector('.ct-dd-track');
      if (!track || !item) return;
      track.style.height = `${item.offsetHeight}px`;
      track.style.transform = `translateY(${item.offsetTop - 5}px)`;
      track.style.opacity = '1';
    }

    function sync() {
      const opts = Array.from(selectEl.options || []);
      const curVal = selectEl.value;
      const selectedOpt = opts.find((o) => o.value === curVal) || opts[0];
      if (valSpan && selectedOpt) valSpan.textContent = selectedOpt.textContent;
      wrapper.classList.toggle('is-filtered', Boolean(curVal && curVal !== defaultVal));

      menu.innerHTML = '<div class="ct-dd-track" aria-hidden="true"></div>';
      opts.forEach((opt, idx) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ct-dd-item' + (opt.value === curVal ? ' is-selected' : '');
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(opt.value === curVal));
        item.dataset.val = opt.value;
        item.style.setProperty('--dd-d', `${Math.min(idx, 8) * 28}ms`);
        const tone = dotToneForOption(selectEl.id, opt.value);
        item.innerHTML =
          `<span class="ct-dd-item-left"><span class="ct-dd-dot ${tone}"></span><span>${esc(opt.textContent)}</span></span>`;

        item.addEventListener('mouseenter', () => moveTrack(item));
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          const chosenVal = opt.value;
          closeActiveDropdown();
          if (selectEl.value !== chosenVal || chosenVal === 'custom') {
            selectEl.value = chosenVal;
            sync();
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
        menu.appendChild(item);
      });
    }

    const rec = { wrapper, trigger, menu, sync };
    customSelectMap.set(selectEl, rec);
    sync();

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = openDropdownRec !== rec;
      closeActiveDropdown();
      if (typeof closeExtMenu === 'function') closeExtMenu();
      if (!willOpen) return;

      sync();
      menu.style.visibility = 'hidden';
      menu.classList.add('is-open');
      const trigRect = trigger.getBoundingClientRect();
      const menuW = Math.max(menu.offsetWidth, trigRect.width, 138);
      const menuH = menu.offsetHeight || 120;
      const fitsBelow = trigRect.bottom + 6 + menuH <= window.innerHeight - 8;
      const top = fitsBelow
        ? trigRect.bottom + 6
        : Math.max(8, trigRect.top - 6 - menuH);
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, trigRect.right - menuW));
      menu.classList.toggle('is-above', !fitsBelow);
      menu.style.minWidth = `${Math.round(menuW)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.style.left = `${Math.round(left)}px`;
      menu.style.visibility = '';

      openDropdownRec = rec;
      wrapper.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      const selectedItem = menu.querySelector('.ct-dd-item.is-selected') || menu.querySelector('.ct-dd-item');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => moveTrack(selectedItem));
      } else {
        moveTrack(selectedItem);
      }
    });
  }

  function syncSelectUi() {
    const sel = $('limit-select');
    const hasOption = [...sel.options].some((o) => o.value === state.limitPref);
    if (!hasOption && Number(state.limitPref) > 0) {
      const opt = document.createElement('option');
      opt.value = state.limitPref;
      opt.textContent = fmtTokens(Number(state.limitPref));
      sel.insertBefore(opt, sel.querySelector('option[value="custom"]'));
    }
    sel.value = state.limitPref;
    syncCustomSelect(sel);
  }

  $('limit-select').addEventListener('change', () => {
    const sel = $('limit-select');
    if (sel.value === 'custom') {
      const input = window.prompt('输入上下文窗口 Token 上限（例如 200000 或 1000000）：', '200000');
      const parsed = input ? Number(input.replace(/[,\s_]/g, '')) : NaN;
      if (Number.isFinite(parsed) && parsed >= 1000) {
        state.limitPref = String(Math.round(parsed));
        savePref(LIMIT_STORAGE_KEY, state.limitPref);
      }
      syncSelectUi();
    } else {
      state.limitPref = sel.value;
      savePref(LIMIT_STORAGE_KEY, state.limitPref);
    }
    renderMonitor();
  });

  function getStallStatus(active = state.telemetry?.activeRequest) {
    if (!active || !Number.isFinite(active.startedAtMs)) return null;
    const now = Date.now();
    if (Number.isFinite(active.expiresAtMs) && now >= active.expiresAtMs) return null;
    const quietSinceMs = Number.isFinite(active.quietSinceMs) ? active.quietSinceMs : active.startedAtMs;
    const quietMs = Math.max(0, now - quietSinceMs);
    const thresholdMs = Number.isFinite(active.stallThresholdMs) ? active.stallThresholdMs : DEFAULT_STALL_MS;
    const stalled = quietMs >= thresholdMs;
    const waitLabel = active.waitingKind === 'tool'
      ? `等工具 ${active.waitingTarget || '执行'}`
      : '等模型响应';
    const retryNote = (active.retryErrorCount || 0) > 0 ? ` · 报错重试×${active.retryErrorCount}` : '';
    return {
      stalled,
      quietSinceMs,
      quietMs,
      quietText: fmtTurnDur(quietMs),
      waitLabel,
      retryNote,
    };
  }

  function clearStallFlash() {
    if (state.titleFlashTimer) {
      clearInterval(state.titleFlashTimer);
      state.titleFlashTimer = 0;
    }
    const tw = $('title-wrap');
    tw?.classList?.remove('stalled', 'ct-title-flash');
    if (typeof document !== 'undefined' && document.title !== BASE_DOC_TITLE) {
      document.title = BASE_DOC_TITLE;
    }
  }

  function triggerStallReminder(alertKey, stallInfo) {
    state.lastStallAlertKey = alertKey;
    showToast(`⚠ 会话疑似卡住：已无响应 ${stallInfo.quietText}（${stallInfo.waitLabel}${stallInfo.retryNote}）`, {
      warn: true,
      duration: 4500,
    });
    const tw = $('title-wrap');
    if (tw) {
      tw.classList.add('stalled');
      restartCssAnim(tw, 'ct-title-flash');
    }
    if (state.titleFlashTimer) clearInterval(state.titleFlashTimer);
    let ticks = 0;
    const flashLabel = `⚠ 卡住 ${stallInfo.quietText} - ${BASE_DOC_TITLE}`;
    if (typeof document !== 'undefined') document.title = flashLabel;
    state.titleFlashTimer = setInterval(() => {
      ticks += 1;
      if (ticks >= 12) {
        clearInterval(state.titleFlashTimer);
        state.titleFlashTimer = 0;
        if (typeof document !== 'undefined') document.title = flashLabel;
        return;
      }
      if (typeof document !== 'undefined') {
        document.title = ticks % 2 === 1 ? BASE_DOC_TITLE : flashLabel;
      }
    }, 750);
  }

  function syncActiveTurnStallDom(stallInfo) {
    const turnsListEl = $('turns-list');
    if (!turnsListEl || typeof turnsListEl.querySelectorAll !== 'function') return;
    turnsListEl.querySelectorAll('.turn-card.active').forEach((card) => {
      const stalled = Boolean(stallInfo?.stalled);
      card.classList.toggle('stalled', stalled);
      const badge = card.querySelector('.turn-badge.live');
      if (badge) {
        badge.textContent = stalled ? `⚠ 卡住 ${stallInfo.quietText}` : '生成中';
        badge.title = stalled
          ? `等待${stallInfo.waitLabel}已无响应 ${stallInfo.quietText}${stallInfo.retryNote}`
          : '';
      }
    });
  }

  function fmtWaitDur(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    return fmtTurnDur(totalSec * 1000);
  }

  function waitingOverridesHalt(waiting, halted) {
    if (!waiting || !waiting.count) return false;
    return !halted || !Number.isFinite(halted.tsMs) || waiting.sinceMs >= halted.tsMs;
  }

  function formatWaitingMeta(waiting) {
    if (!waiting || !waiting.count) return null;
    const kindLabelMap = {
      command: '等待任务',
      timer: '等待定时',
      workflow: '等待流程',
      subagent: '等待代理',
      swarm: '等待协同',
    };
    const kindText = kindLabelMap[waiting.primaryKind] || '等待任务';
    const countSuffix = waiting.count > 1 ? ` ×${waiting.count}` : '';
    const prefixText = `${kindText}${countSuffix}`;
    const waitMs = Math.max(0, Date.now() - (waiting.sinceMs || Date.now()));
    const durText = fmtWaitDur(waitMs);
    const items = Array.isArray(waiting.items) ? waiting.items : [];
    const lines = items.slice(0, 6).map((it) => {
      const itDur = fmtWaitDur(Math.max(0, Date.now() - (it.sinceMs || waiting.sinceMs || Date.now())));
      return `• ${it.label} (${itDur})`;
    });
    if (items.length > 6) lines.push(`• 另有 ${items.length - 6} 项…`);
    const title = [
      '后台异步等待中（主模型休眠，0 Token 消耗）',
      ...lines,
    ].join('\n');
    return {
      prefixText,
      text: `${prefixText} ${durText}`,
      title,
    };
  }

  function updateStatusPill() {
    const pill = $('status-pill');
    const txt = $('status-text');
    const ok = Date.now() - state.lastOk <= POLL_MS * 4;
    if (!ok && state.lastOk > 0) {
      clearStallFlash();
      pill.className = 'pill err';
      pill.title = '等待 Sidecar 连接恢复';
      txt.textContent = '重连中';
      return;
    }
    const active = state.telemetry?.activeRequest;
    const stallInfo = getStallStatus(active);
    if (active && stallInfo) {
      const elapsedMs = Math.max(0, Date.now() - active.startedAtMs);
      const sec = elapsedMs / 1000;
      if (stallInfo.stalled) {
        pill.className = 'pill stalled';
        txt.textContent = `⚠ 卡住 ${stallInfo.quietText}`;
        pill.title = `已无新进展 ${stallInfo.quietText}（${stallInfo.waitLabel}${stallInfo.retryNote}）`;
        $('title-wrap')?.classList?.add('stalled');
        const alertKey = `${state.conv}|${stallInfo.quietSinceMs}`;
        if (state.lastStallAlertKey !== alertKey) {
          triggerStallReminder(alertKey, stallInfo);
        }
        syncActiveTurnStallDom(stallInfo);
        return;
      }
      clearStallFlash();
      pill.className = 'pill busy';
      const retryIssue = state.telemetry?.diagnostics?.activeRetryIssue;
      const retryCnt = active.retryErrorCount || retryIssue?.count || 0;
      const durTxt = sec >= 60 ? fmtTurnDur(elapsedMs) : `${sec.toFixed(1)}s`;
      txt.textContent = retryCnt > 0 ? `⚡ 重试×${retryCnt} · ${durTxt}` : `生成中 ${durTxt}`;
      pill.title = retryIssue
        ? `正在自动重试 (${retryIssue.badge})：${retryIssue.title}`
        : `${stallInfo.waitLabel} · 静默 ${stallInfo.quietText}${stallInfo.retryNote}`;
      syncActiveTurnStallDom(stallInfo);
      return;
    }
    if (active && !stallInfo) {
      // Client clock crossed active.expiresAtMs; force next poll to re-sync from server.
      state.telemetryEtag = '';
    }
    clearStallFlash();
    syncActiveTurnStallDom(null);
    state.lastStallAlertKey = '';

    const halted = state.telemetry?.diagnostics?.haltedIssue;
    const waiting = state.telemetry?.waitingState;
    if (waitingOverridesHalt(waiting, halted)) {
      const waitMeta = formatWaitingMeta(waiting);
      pill.className = 'pill waiting';
      txt.textContent = waitMeta.text;
      pill.title = waitMeta.title;
      return;
    }

    if (halted) {
      pill.className = 'pill halted';
      txt.textContent = `⛔ ${halted.badge || '异常中断'}`;
      pill.title = `${halted.title}\n${halted.summary || ''}\n点击定位到问题诊断详情`;
      const haltKey = `${state.conv}|${halted.id}|${halted.count || 1}`;
      const isFreshHalt = Boolean(halted.tsMs && Date.now() - halted.tsMs < 60_000);
      if (state.lastHaltAlertKey !== haltKey) {
        state.lastHaltAlertKey = haltKey;
        if (state.hasPolledConvOnce || isFreshHalt) {
          showToast(`⛔ ${halted.badge}：${halted.title}`, { warn: true, duration: 4200 });
        }
      }
      return;
    }

    pill.title = '';
    pill.className = state.telemetry?.found ? 'pill live' : 'pill idle';
    txt.textContent = state.telemetry?.found ? 'Live' : 'Idle';
  }

  $('status-pill')?.addEventListener('click', () => {
    if (!$('status-pill')?.classList?.contains('halted')) return;
    if (state.tab !== 'monitor') selectTab('monitor');
    $('issue-box')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  });

  function formatIssueStepRange(iss) {
    if (!iss || iss.stepIndex === null || iss.stepIndex === undefined) return '';
    if (iss.firstStepIndex !== null && iss.firstStepIndex !== undefined && iss.firstStepIndex !== iss.stepIndex) {
      return `#${iss.firstStepIndex}–#${iss.stepIndex}`;
    }
    return `#${iss.stepIndex}`;
  }

  function buildIssueCopyText(iss) {
    if (!iss) return '';
    const stepStr = formatIssueStepRange(iss);
    const timeStr = fmtMtime(iss.tsMs);
    const metaParts = [
      iss.turnNum ? `第 ${iss.turnNum} 轮` : '',
      stepStr ? `Step ${stepStr}` : '',
      timeStr || '',
      iss.modelName || '',
      iss.count > 1 ? `连续出现 ${iss.count} 次` : '',
    ].filter(Boolean);
    const lines = [
      `[Context & Speed 异常诊断]`,
      `问题根因: ${iss.title} [${iss.badge}]`,
      metaParts.length ? `发生位置: ${metaParts.join(' · ')}` : '',
      iss.hint ? `处理建议: ${iss.hint}` : '',
      iss.summary ? `原始报错: ${iss.summary}` : '',
      iss.traceId ? `TraceID: ${iss.traceId}` : '',
      iss.debugDetail ? `\n--- 调试详情 ---\n${iss.debugDetail}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  }

  function renderDiagnosticCardHtml(iss, { mode = 'primary', extraHistoryCount = 0 } = {}) {
    const isRetrying = mode === 'retrying';
    const isHistory = mode === 'history';
    const sevCls = isRetrying ? 'sev-warn' : `sev-${iss.severity || 'critical'}`;
    const compactCls = isHistory ? ' is-compact' : '';
    const icon = isRetrying ? '⚡ ' : (iss.severity === 'critical' ? '⛔ ' : '⚠ ');
    const badgeLabel = isRetrying ? `自动重试 · ${iss.badge}` : `${icon}${iss.badge}`;

    let countTag = '';
    if (isRetrying && (iss.maxAttempt || iss.count > 1)) {
      countTag = `<span class="issue-count-tag">第 ${iss.maxAttempt || iss.count} 次重试</span>`;
    } else if (iss.count > 1) {
      countTag = `<span class="issue-count-tag">连续 ×${iss.count}</span>`;
    }

    const stateTag = isHistory && iss.resolved
      ? '<span class="issue-state-tag recovered">已恢复</span>'
      : '';

    const stepStr = formatIssueStepRange(iss);
    const timeStr = fmtMtime(iss.tsMs);
    const turnStr = isHistory && iss.turnNum ? `第${iss.turnNum}轮` : '';
    const metaRight = [turnStr, stepStr, timeStr].filter(Boolean).join(' · ');

    const debugOpen = state.openIssueDebugIds.has(iss.id);
    const debugBtn = iss.debugDetail
      ? `<button type="button" class="mini-btn${debugOpen ? ' active' : ''}" data-issue-debug="${esc(iss.id)}">${debugOpen ? '▴ 收起详情' : '▾ 调试详情'}</button>`
      : '';
    const histBtn = extraHistoryCount > 0
      ? `<button type="button" class="mini-btn${state.issueHistoryOpen ? ' active' : ''}" data-issue-strip-toggle="1">${state.issueHistoryOpen ? '▴ 收起历史' : `▾ 历史 (${extraHistoryCount})`}</button>`
      : '';
    const traceInfo = [
      iss.modelName || '',
      iss.traceId ? `Trace ${iss.traceId}` : '',
    ].filter(Boolean).join(' · ');

    const debugBlock = debugOpen && iss.debugDetail
      ? `<pre class="issue-debug-pre" data-debug-box="${esc(iss.id)}">${esc(iss.debugDetail)}</pre>`
      : '';

    return `
      <div class="issue-card ${esc(sevCls)}${compactCls}" data-issue-id="${esc(iss.id)}">
        <div class="issue-top">
          <div class="issue-top-left">
            <span class="issue-badge">${esc(badgeLabel)}</span>
            ${countTag}
            ${stateTag}
          </div>
          ${metaRight ? `<span class="issue-meta">${esc(metaRight)}</span>` : ''}
        </div>
        <div class="issue-title">${esc(iss.title)}</div>
        ${iss.hint ? `<div class="issue-hint">${esc(iss.hint)}</div>` : ''}
        ${iss.summary ? `<div class="issue-raw">${esc(iss.summary)}</div>` : ''}
        <div class="issue-foot">
          <span class="issue-trace" title="${esc(traceInfo)}">${esc(traceInfo)}</span>
          <div class="issue-btns">
            <button type="button" class="mini-btn" data-issue-copy="${esc(iss.id)}" title="复制根因说明与底层调试堆栈">📋 复制诊断</button>
            ${debugBtn}
            ${histBtn}
          </div>
        </div>
        ${debugBlock}
      </div>
    `;
  }

  function renderIssueDiagnostics(d) {
    const box = $('issue-box');
    if (!box) return;
    if (box.querySelector('.issue-history-list')?.dataset?.animClosing === '1') return;

    state.issueById.clear();
    const diag = d?.diagnostics;
    const registerIss = (iss) => {
      if (iss && iss.id) state.issueById.set(iss.id, iss);
    };
    if (diag) {
      registerIss(diag.haltedIssue);
      registerIss(diag.activeRetryIssue);
      for (const x of diag.notableIssues || []) registerIss(x);
    }
    for (const t of d?.turns || []) {
      for (const x of t.issues || []) registerIss(x);
    }

    if (!d || !d.found || !diag) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    const savedDebugScroll = new Map();
    box.querySelectorAll('.issue-debug-pre[data-debug-box]').forEach((el) => {
      savedDebugScroll.set(el.dataset.debugBox, el.scrollTop);
    });
    const histListOld = box.querySelector('.issue-history-list');
    const savedHistScroll = histListOld ? histListOld.scrollTop : 0;

    const primary = diag.activeRetryIssue || diag.haltedIssue || null;
    const primaryMode = diag.activeRetryIssue ? 'retrying' : 'halted';
    const notable = Array.isArray(diag.notableIssues) ? diag.notableIssues : [];

    if (primary) {
      const others = notable.filter((x) => x.id !== primary.id);
      const primaryHtml = renderDiagnosticCardHtml(primary, {
        mode: primaryMode,
        extraHistoryCount: others.length,
      });
      const historyHtml = state.issueHistoryOpen && others.length > 0
        ? `<div class="issue-history-list">${others.map((x) => renderDiagnosticCardHtml(x, { mode: 'history' })).join('')}</div>`
        : '';
      box.classList.remove('hidden');
      box.innerHTML = primaryHtml + historyHtml;
    } else if (notable.length > 0) {
      const totalOcc = notable.reduce((acc, x) => acc + (x.count || 1), 0);
      const latestIss = notable[0];
      const latestTime = fmtMtime(latestIss.tsMs);
      const stripHtml = `
        <button type="button" class="issue-strip" data-issue-strip-toggle="1" aria-expanded="${String(state.issueHistoryOpen)}" title="点击展开/收起本会话捕获到的异常原因与调试堆栈">
          <span class="group-caret" aria-hidden="true">▸</span>
          <span class="issue-state-tag recovered">已恢复</span>
          <span class="issue-strip-text">本会话记录 ${totalOcc} 次异常 · 最近 <strong>${esc(latestIss.badge)}</strong>${latestTime ? ` (${esc(latestTime)})` : ''}</span>
          <span class="issue-strip-act">${state.issueHistoryOpen ? '收起' : '查看原因'}</span>
        </button>
      `;
      const historyHtml = state.issueHistoryOpen
        ? `<div class="issue-history-list">${notable.map((x) => renderDiagnosticCardHtml(x, { mode: 'history' })).join('')}</div>`
        : '';
      box.classList.remove('hidden');
      box.innerHTML = stripHtml + historyHtml;
    } else {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    if (savedDebugScroll.size > 0) {
      box.querySelectorAll('.issue-debug-pre[data-debug-box]').forEach((el) => {
        const top = savedDebugScroll.get(el.dataset.debugBox);
        if (typeof top === 'number' && top > 0) el.scrollTop = top;
      });
    }
    if (savedHistScroll > 0) {
      const nextHist = box.querySelector('.issue-history-list');
      if (nextHist) nextHist.scrollTop = savedHistScroll;
    }
  }

  $('issue-box')?.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-issue-copy]');
    if (copyBtn) {
      const iss = state.issueById.get(copyBtn.dataset.issueCopy || '');
      const text = buildIssueCopyText(iss);
      if (text) {
        const ok = await writeClipboard(text);
        showToast(ok ? '已复制问题诊断详情到剪贴板' : '复制失败，请手动选中复制', { warn: !ok });
      }
      return;
    }
    const debugBtn = e.target.closest('[data-issue-debug]');
    if (debugBtn) {
      const id = debugBtn.dataset.issueDebug || '';
      if (!id) return;
      if (state.openIssueDebugIds.has(id)) state.openIssueDebugIds.delete(id);
      else state.openIssueDebugIds.add(id);
      renderIssueDiagnostics(state.telemetry);
      return;
    }
    const stripBtn = e.target.closest('[data-issue-strip-toggle]');
    if (stripBtn) {
      const box = $('issue-box');
      const listEl = box?.querySelector?.('.issue-history-list');
      if (!state.issueHistoryOpen) {
        state.issueHistoryOpen = true;
        renderIssueDiagnostics(state.telemetry);
        const nextList = box?.querySelector?.('.issue-history-list');
        const nextBtn = box?.querySelector?.('.issue-strip');
        if (nextBtn) animateCaretOpen(nextBtn, 0);
        if (nextList) {
          animateOpen(nextList, { duration: 320, slideY: -6 });
          staggerPopAndRoll(nextList, '.issue-card');
        }
      } else if (listEl) {
        stripBtn.setAttribute('aria-expanded', 'false');
        animateCollapse(listEl, () => {
          state.issueHistoryOpen = false;
          renderIssueDiagnostics(state.telemetry);
        }, { duration: 250, slideY: -6 });
      } else {
        state.issueHistoryOpen = false;
        renderIssueDiagnostics(state.telemetry);
      }
    }
  });

  function shortModelLabel(raw) {
    return String(raw || '')
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function renderMonitor(fromPoll = false) {
    updateStatusPill();
    const d = state.telemetry;
    const conv = currentConv();
    $('conv-short').textContent = conv ? conv.slice(0, 8) : '';
    renderIssueDiagnostics(d);

    const bd = state.ctxBreakdownConv === state.conv ? state.ctxBreakdown : null;

    if (!d || !d.found || !d.latest) {
      $('content').classList.add('hidden');
      $('empty-state').classList.remove('hidden');
      const hasHalted = Boolean(d?.diagnostics?.haltedIssue);
      $('empty-msg').textContent = !conv
        ? '未检测到当前活跃会话'
        : (hasHalted
            ? '本轮首次请求已异常中断，请查看上方问题诊断详情'
            : '当前会话暂无已完成的模型响应记录');
      $('model-badge').textContent = d?.modelName || d?.diagnostics?.haltedIssue?.modelName || '—';
      return;
    }

    $('empty-state').classList.add('hidden');
    $('content').classList.remove('hidden');

    const latest = d.latest;
    const { limit, note } = resolveLimit(d);
    const effectiveUsed = (bd?.available && Number.isFinite(bd.effectiveContextTokens) && bd.effectiveContextTokens > 0)
      ? Math.max(latest.totalContext || 0, bd.effectiveContextTokens)
      : latest.totalContext;
    const peakUsed = Math.max(d.summary?.peakContext || 0, effectiveUsed || 0);

    const routing = bd?.modelRouting;
    const badgeEl = $('model-badge');
    if (routing?.isOrchestrator && routing.primaryModel) {
      const pShort = shortModelLabel(routing.primaryModel);
      const eShort = shortModelLabel(routing.executorModel || routing.activeModel);
      badgeEl.textContent = eShort && eShort !== pShort ? `${pShort} ▸ ${eShort}` : pShort;
      badgeEl.title = `Orchestrator 路由模型: ${(routing.distinctModels || []).join(' → ')}`;
    } else {
      const rawModel = bd?.modelDisplayName || d.modelName || '未捕获(待Hook)';
      badgeEl.textContent = rawModel;
      badgeEl.title = `当前会话模型: ${rawModel}`;
    }

    const pct = Math.min(999, (effectiveUsed / limit) * 100);
    const ringFg = $('ctx-ring-fg');
    if (ringFg) {
      const circumference = 2 * Math.PI * 29;
      const ratio = Math.max(0, Math.min(1, pct / 100));
      ringFg.style.strokeDasharray = circumference.toFixed(3);
      ringFg.style.strokeDashoffset = (circumference * (1 - ratio)).toFixed(3);
      ringFg.classList.remove('ok', 'warn', 'danger');
      ringFg.classList.add(pct >= 80 ? 'danger' : (pct >= 50 ? 'warn' : 'ok'));
    }

    const ringSub = $('ctx-ring-sub');
    const transcriptCompactions = (d?.turns || []).reduce((sum, t) => sum + (t.compactionCount || 0), 0);
    const totalCompactions = Math.max(transcriptCompactions, bd?.compactionCount || 0);
    if (ringSub) {
      ringSub.textContent = totalCompactions > 0 ? `压缩 ${totalCompactions}×` : '上下文';
    }

    const cachePct = Math.min(100, (latest.cacheReadTokens / limit) * 100);
    const extraUsed = Math.max(0, effectiveUsed - latest.cacheReadTokens);
    const newPct = Math.min(100 - cachePct, (extraUsed / limit) * 100);

    animateNumber($('ctx-pct'), 'ctx-pct', pct, (v) => `${v.toFixed(1)}%`);
    $('ctx-bar-cache').style.width = `${cachePct.toFixed(2)}%`;
    $('ctx-bar-new').style.width = `${newPct.toFixed(2)}%`;
    const track = $('ctx-bar-track');
    track.setAttribute('aria-valuenow', String(Math.min(100, Math.round(pct))));
    track.classList.toggle('danger', pct >= 80);
    track.classList.toggle('warn', pct >= 50 && pct < 80);

    const mark200k = $('ctx-200k-mark');
    if (mark200k) {
      if (limit > 200_000) {
        const markPct = Math.min(99, Math.max(1, (200_000 / limit) * 100));
        mark200k.style.left = `${markPct.toFixed(2)}%`;
        mark200k.classList.remove('hidden');
      } else {
        mark200k.classList.add('hidden');
      }
    }

    const remaining = Math.max(0, limit - effectiveUsed);
    const wlEl = $('ctx-waterline-note');
    if (wlEl) {
      wlEl.textContent = effectiveUsed >= limit
        ? '已达上下文上限，待压缩'
        : `距上限剩 ${fmtTokens(remaining)}`;
    }
    const pill200k = $('ctx-200k-pill');
    if (pill200k) {
      const over200k = effectiveUsed > 200_000;
      pill200k.classList.toggle('hidden', !over200k);
      if (over200k) {
        pill200k.title = '当前提示词已超过 200k 长上下文分界线';
      }
    }

    animateNumber($('ctx-frac'), 'ctx-frac', effectiveUsed, (v) => `${fmtTokens(v)} / ${fmtTokens(limit)}`);
    $('ctx-limit-note').textContent = note;

    const hitEl = $('stat-cache');
    const hitPct = Math.max(0, Math.min(100, (latest.cacheHitRatio || 0) * 100));
    if (hitEl) {
      hitEl.classList.remove('hit-high', 'hit-mid', 'hit-low', 'hit-poor');
      hitEl.classList.add(hitPct >= 85 ? 'hit-high' : (hitPct >= 60 ? 'hit-mid' : (hitPct >= 30 ? 'hit-low' : 'hit-poor')));
    }
    animateNumber(hitEl, 'stat-cache', hitPct, (v) => `${Math.round(v)}%`);
    animateNumber($('stat-new-in'), 'stat-new-in', latest.inputTokens, (v) => fmtTokens(v));
    animateNumber($('stat-peak'), 'stat-peak', peakUsed, (v) => fmtTokens(v));

    const rpcSpeed = bd?.speedMetrics?.latest;
    const timed = d.latestTimed;
    const tag = $('speed-source');
    const speedHeroEl = $('speed-hero');
    if (rpcSpeed && !rpcSpeed.isShortSample && Number.isFinite(rpcSpeed.decodeTokPerSec) && rpcSpeed.decodeTokPerSec > 0) {
      animateNumber(speedHeroEl, 'speed-hero', rpcSpeed.decodeTokPerSec, (v) => `${fmtSpeed(v)} tok/s`);
      const ttftTxt = Number.isFinite(rpcSpeed.ttftSec) ? `TTFT ${rpcSpeed.ttftSec.toFixed(1)}s · ` : '';
      const stepTxt = Number.isFinite(rpcSpeed.stepIndex) ? `#${rpcSpeed.stepIndex} · ` : '';
      $('speed-detail').textContent = `${stepTxt}${ttftTxt}解码 ${rpcSpeed.streamingSec.toFixed(1)}s · ${fmtTokens(rpcSpeed.outputTokens)} tok`;
      tag.textContent = '流式解码';
      tag.classList.remove('hidden');
    } else if (timed && Number.isFinite(timed.tokPerSec)) {
      animateNumber(speedHeroEl, 'speed-hero', timed.tokPerSec, (v) => `${fmtSpeed(v)} tok/s`);
      $('speed-detail').textContent = `Step #${timed.stepIndex} · ${fmtTokens(timed.outputTokens)} tok · ${fmtDur(timed.durationMs)}`;
      tag.textContent = timed.timingKind === 'hook-ms' ? 'Hook ms' : 'Step 1s';
      tag.classList.remove('hidden');
    } else if (rpcSpeed?.isShortSample) {
      clearAnimatedNumber(speedHeroEl, 'speed-hero', '短样本');
      $('speed-detail').textContent = `输出 ${rpcSpeed.outputTokens} tok / ${rpcSpeed.streamingSec.toFixed(2)}s（原始 ${fmtSpeed(rpcSpeed.rawTokPerSec)} tok/s）`;
      tag.textContent = '防抖过滤';
      tag.classList.remove('hidden');
    } else {
      clearAnimatedNumber(speedHeroEl, 'speed-hero', '—');
      $('speed-detail').textContent = '暂无完整耗时步骤（需工具步间隙或 Hook 计时）';
      tag.classList.add('hidden');
    }

    const avg = bd?.speedMetrics?.sessionAvgDecodeTokPerSec || d.summary?.avgTokPerSec;
    if (Number.isFinite(avg)) {
      animateNumber($('stat-avg-speed'), 'stat-avg-speed', avg, (v) => `${fmtSpeed(v)} tok/s`);
    } else {
      clearAnimatedNumber($('stat-avg-speed'), 'stat-avg-speed', '—');
    }

    const avgTtft = bd?.speedMetrics?.sessionAvgTtftSec;
    const ttftEl = $('stat-ttft');
    if (ttftEl) {
      if (Number.isFinite(avgTtft)) {
        animateNumber(ttftEl, 'stat-ttft', avgTtft, (v) => `${v.toFixed(2)}s`);
      } else {
        clearAnimatedNumber(ttftEl, 'stat-ttft', '—');
      }
    }

    const cost = bd?.sessionCost;
    const costEl = $('stat-cost');
    if (costEl) {
      if (cost?.available) {
        animateNumber(costEl, 'stat-cost', cost.usd, (v) => `$${v.toFixed(2)}`);
        costEl.title = `按公开 API 费率估算: $${cost.usd.toFixed(4)} USD (约 ¥${cost.cny.toFixed(2)} CNY)${cost.unpricedCalls > 0 ? `\n另有 ${cost.unpricedCalls} 次调用未匹配价目表` : ''}`;
      } else {
        clearAnimatedNumber(costEl, 'stat-cost', '—');
        costEl.title = cost?.unpricedCalls > 0 ? '当前模型暂未配置公开参考价目表' : '';
      }
    }

    animateNumber($('stat-total-out'), 'stat-total-out', d.summary?.totalOutputTokens, (v) => fmtTokens(v));
    animateNumber($('stat-steps'), 'stat-steps', Number(d.summary?.plannerSteps ?? 0), (v) => String(Math.round(v)));

    renderContextBreakdown();
    renderMonitorTurns(d, { fromPoll });
    updateActiveTurnElapsed();
    if (!hasPlayedMonitorEntrance) {
      hasPlayedMonitorEntrance = true;
      replayMonitorEntrance();
    }
  }

  function fmtQuotaCountdown(resetAtMs) {
    if (!Number.isFinite(resetAtMs)) return '';
    const diffMs = resetAtMs - Date.now();
    if (diffMs <= 0) return '即将重置';
    const totalMin = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days > 0) return `${days}d ${hours}h 后重置`;
    if (hours > 0) return `${hours}h ${mins}m 后重置`;
    return `${Math.max(1, mins)}m 后重置`;
  }

  function renderQuotaCard() {
    const card = $('quota-card');
    const body = $('quota-body');
    const planEl = $('quota-plan');
    const updatedEl = $('quota-updated');
    const btn = $('btn-quota-refresh');
    if (!card || !body) return;

    if (btn) btn.disabled = Boolean(state.quotaLoading);

    const q = state.quota;
    if (!q || !q.available || !Array.isArray(q.groups) || q.groups.length === 0) {
      card.classList.add('hidden');
      body.innerHTML = '';
      state.lastQuotaRenderSig = '';
      return;
    }

    card.classList.remove('hidden');
    if (planEl) {
      if (q.planLabel) {
        planEl.textContent = q.planLabel;
        planEl.classList.remove('hidden');
      } else {
        planEl.classList.add('hidden');
      }
    }
    if (updatedEl) {
      const timeStr = q.updatedAtMs ? fmtMtime(q.updatedAtMs).slice(0, 5) : '';
      updatedEl.textContent = q.stale ? `${timeStr} (缓存)` : timeStr;
      updatedEl.title = q.error ? `最近刷新失败: ${q.error}` : '本机只读 RPC 缓存（每 4 分钟更新）';
    }

    const structSig = q.groups.map((g) => `${g.displayName}:${(g.buckets || []).map((b) => b.label).join(',')}`).join('|');
    const existingVals = body.querySelectorAll('.quota-bucket-val');
    const existingFills = body.querySelectorAll('.quota-bar-fill');
    const totalBuckets = q.groups.reduce((n, g) => n + (g.buckets?.length || 0), 0);

    if (structSig === state.lastQuotaRenderSig && existingVals.length === totalBuckets && existingFills.length === totalBuckets) {
      let idx = 0;
      for (const g of q.groups) {
        for (const b of g.buckets || []) {
          const pct = Number.isFinite(b.remainingPct) ? Math.max(0, Math.min(100, b.remainingPct)) : 0;
          const valEl = existingVals[idx];
          const fillEl = existingFills[idx];
          animateNumber(valEl, `quota-${idx}`, pct, (v) => `${Math.round(v)}%`);
          fillEl.style.width = `${pct.toFixed(1)}%`;
          fillEl.classList.toggle('warn', pct > 15 && pct <= 35);
          fillEl.classList.toggle('danger', pct <= 15);
          idx += 1;
        }
      }
      return;
    }

    state.lastQuotaRenderSig = structSig;
    let bucketIdx = 0;
    const quotaEntries = [];
    body.innerHTML = q.groups.map((g) => {
      const bucketsHtml = (g.buckets || []).map((b) => {
        const pct = Number.isFinite(b.remainingPct) ? Math.max(0, Math.min(100, b.remainingPct)) : 0;
        const barCls = pct <= 15 ? 'danger' : (pct <= 35 ? 'warn' : '');
        const countdown = fmtQuotaCountdown(b.resetAtMs);
        const tip = [b.description, countdown].filter(Boolean).join('\n');
        const curIdx = bucketIdx;
        bucketIdx += 1;
        quotaEntries.push({ idx: curIdx, pct });
        return `
          <div class="quota-bucket" title="${esc(tip)}">
            <div class="quota-bucket-row">
              <span class="quota-bucket-lbl">${esc(b.label)}</span>
              <span class="quota-bucket-val mono">${pct.toFixed(0)}%</span>
            </div>
            <div class="quota-bar-track">
              <div class="quota-bar-fill ${barCls}" style="width: ${pct.toFixed(1)}%"></div>
            </div>
            ${countdown ? `<span class="quota-reset">${esc(countdown)}</span>` : ''}
          </div>
        `;
      }).join('');
      return `
        <div class="quota-group" title="${esc(g.description || g.displayName)}">
          <div class="quota-group-name">${esc(g.displayName)}</div>
          <div class="quota-buckets">${bucketsHtml}</div>
        </div>
      `;
    }).join('');

    const renderedVals = body.querySelectorAll('.quota-bucket-val');
    const shouldAnimateQuota = !hasPlayedQuotaEntrance;
    hasPlayedQuotaEntrance = true;
    quotaEntries.forEach(({ idx, pct }) => {
      const valEl = renderedVals[idx];
      if (!valEl) return;
      animateNumber(valEl, `quota-${idx}`, pct, (v) => `${Math.round(v)}%`, { fromZero: shouldAnimateQuota, duration: 560 });
    });
    if (shouldAnimateQuota) {
      sweepBarsFromZero(body.querySelectorAll('.quota-bar-fill'));
    }
  }

  async function refreshQuota({ force = false } = {}) {
    if (state.quotaLoading) return;
    state.quotaLoading = true;
    renderQuotaCard();
    try {
      const res = await apiGet(`/api/quota${force ? '?force=1' : ''}`);
      if (res && typeof res === 'object') {
        state.quota = res;
        state.lastQuotaPoll = Date.now();
      }
    } catch {
      // Keep previous quota cache quietly if LS is unavailable.
    } finally {
      state.quotaLoading = false;
      renderQuotaCard();
    }
  }

  $('btn-quota-refresh')?.addEventListener('click', () => {
    void refreshQuota({ force: true });
  });

  function renderContextBreakdown() {
    const bd = state.ctxBreakdownConv === state.conv ? state.ctxBreakdown : null;
    const d = state.telemetry;
    const transcriptCompactions = (d?.turns || []).reduce((sum, t) => sum + (t.compactionCount || 0), 0);
    const totalCompactions = Math.max(transcriptCompactions, bd?.compactionCount || 0);

    const cpBadge = $('ctx-compaction-badge');
    if (cpBadge) {
      if (totalCompactions > 0) {
        cpBadge.textContent = `压缩 ${totalCompactions}×`;
        cpBadge.title = bd?.lastCompaction
          ? `本会话已触发上下文压缩 ${totalCompactions} 次（最近一次 ${fmtTokens(bd.lastCompaction.beforeTokens)} → ${fmtTokens(bd.lastCompaction.afterTokens)}）`
          : `本会话已触发上下文压缩 ${totalCompactions} 次`;
        cpBadge.classList.remove('hidden');
      } else {
        cpBadge.classList.add('hidden');
      }
    }

    const head = $('ctx-bd-head');
    const miniStack = $('ctx-bd-mini-stack');
    const box = $('ctx-breakdown-box');
    const toggleBtn = $('btn-ctx-breakdown');
    const srcTag = $('ctx-bd-source');
    if (!head || !box || !toggleBtn) return;
    if (box.dataset?.animClosing === '1') return;

    if (!bd || !bd.available || !Array.isArray(bd.categories) || bd.categories.length === 0) {
      head.classList.add('hidden');
      miniStack?.classList.add('hidden');
      if (miniStack) miniStack.innerHTML = '';
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    head.classList.remove('hidden');
    toggleBtn.setAttribute('aria-expanded', String(state.ctxBreakdownOpen));
    if (srcTag) {
      srcTag.textContent = bd.source === 'official' ? '官方精确' : '比例估算';
      srcTag.title = bd.source === 'official'
        ? '来自宿主 LanguageServer tokenBreakdown.groups 精确明细'
        : '按当前提示词与工具体积等比缩放到精确输入 Token';
      srcTag.classList.remove('hidden');
    }

    const segsHtml = bd.categories.map((c) => {
      if (!c.tokens || c.percent <= 0) return '';
      return `<div class="ctx-bd-seg k-${esc(c.colorKey)}" style="width: ${Math.max(0.5, c.percent).toFixed(1)}%" title="${esc(c.label)}: ${fmtTokens(c.tokens)} (${c.percent.toFixed(1)}%)"></div>`;
    }).join('');

    if (miniStack) {
      if (state.ctxBreakdownOpen) {
        miniStack.classList.add('hidden');
      } else {
        miniStack.innerHTML = segsHtml;
        miniStack.classList.remove('hidden');
      }
    }

    if (!state.ctxBreakdownOpen) {
      box.classList.add('hidden');
      return;
    }

    box.classList.remove('hidden');

    const rowsHtml = bd.categories.map((c) => {
      const childTip = (c.children || []).length > 0
        ? c.children.map((ch) => `${ch.name}: ${fmtTokens(ch.numTokens)}`).join('\n')
        : c.label;
      return `
        <div class="ctx-bd-row" title="${esc(childTip)}">
          <span class="ctx-bd-row-left">
            <span class="ctx-bd-dot k-${esc(c.colorKey)}" aria-hidden="true"></span>
            <span>${esc(c.label)}</span>
          </span>
          <span class="ctx-bd-row-right mono"><span class="ct-roll-val" data-roll-to="${Number(c.tokens || 0)}" data-roll-fmt="tokens">${fmtTokens(c.tokens)}</span> (<span class="ct-roll-val" data-roll-to="${Number(c.percent || 0)}" data-roll-fmt="fixed1">${c.percent.toFixed(1)}</span>%)</span>
        </div>
      `;
    }).join('');

    box.innerHTML = `
      <div class="ctx-bd-stack" aria-hidden="true">${segsHtml}</div>
      <div class="ctx-bd-rows">${rowsHtml}</div>
    `;
  }

  async function refreshContextBreakdown(conv, stepKey, { force = false } = {}) {
    if (!conv) return;
    try {
      const bq = new URLSearchParams({ conversationId: conv });
      if (force) bq.set('force', '1');
      const res = await apiGet(`/api/context-breakdown?${bq}`);
      if (conv !== state.conv) return;
      if (res && typeof res === 'object') {
        state.ctxBreakdown = res;
        state.ctxBreakdownConv = conv;
        state.ctxBreakdownStepKey = stepKey;
        state.lastCtxBreakdownPoll = Date.now();
        if (state.telemetry) renderMonitor(true);
        else renderContextBreakdown();
      }
    } catch {
      // Quiet fallback when LS is unavailable.
    }
  }

  $('btn-ctx-breakdown')?.addEventListener('click', () => {
    const box = $('ctx-breakdown-box');
    const toggleBtn = $('btn-ctx-breakdown');
    if (!state.ctxBreakdownOpen) {
      state.ctxBreakdownOpen = true;
      savePref(CTX_BD_OPEN_KEY, '1');
      renderContextBreakdown();
      animateCaretOpen(toggleBtn, 0);
      if (box) {
        animateOpen(box, { duration: 320, slideY: -6 });
        staggerPopAndRoll(box, '.ctx-bd-row');
      }
      const conv = currentConv();
      if (conv && (!state.ctxBreakdown || state.ctxBreakdownConv !== conv)) {
        const stepKey = `${state.telemetry?.summary?.plannerSteps ?? 0}:${state.telemetry?.summary?.totalSteps ?? 0}`;
        void refreshContextBreakdown(conv, stepKey, { force: false });
      }
      return;
    }
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
    animateCollapse(box, () => {
      state.ctxBreakdownOpen = false;
      savePref(CTX_BD_OPEN_KEY, '0');
      renderContextBreakdown();
    }, { duration: 250, slideY: -6 });
  });

  function renderStepRows(steps) {
    return (steps || []).map((s) => {
      const doneAt = fmtMtime(s.completedAtMs || s.createdAtMs);
      const hitPct = s.totalContext > 0 ? Math.round(s.cacheHitRatio * 100) : 0;
      const rowTitle = `${doneAt ? `完成时间 ${doneAt} · ` : ''}缓存读取 ${fmtTokens(s.cacheReadTokens)} (${hitPct}%) · 工具 ${s.toolCount || 0} 次`;
      return `
        <tr title="${esc(rowTitle)}">
          <td>#${s.stepIndex}</td>
          <td>${fmtTokens(s.totalContext)}</td>
          <td>+${fmtTokens(s.inputTokens)}</td>
          <td>${fmtTokens(s.outputTokens)}</td>
          <td>${fmtDur(s.durationMs)}</td>
          <td>${s.tokPerSec ? esc(fmtSpeed(s.tokPerSec)) : '—'}</td>
        </tr>
      `;
    }).join('');
  }

  function updateActiveTurnElapsed() {
    const now = Date.now();
    document.querySelectorAll('[data-active-dur-start]').forEach((el) => {
      const startMs = Number(el.dataset.activeDurStart);
      if (Number.isFinite(startMs) && startMs > 0) {
        el.textContent = fmtTurnDur(Math.max(0, now - startMs));
      }
    });
    document.querySelectorAll('[data-waiting-since]').forEach((el) => {
      const sinceMs = Number(el.dataset.waitingSince);
      if (Number.isFinite(sinceMs) && sinceMs > 0) {
        const prefix = el.dataset.waitingPrefix || '等待任务';
        el.textContent = `${prefix} ${fmtWaitDur(Math.max(0, now - sinceMs))}`;
      }
    });
  }

  function summarizeTurnMcpAndSkills(tools) {
    const mcpByServer = new Map();
    const skills = [];
    for (const tl of tools || []) {
      if (tl.kind === 'mcp') {
        const server = tl.server || String(tl.label || '').split(':')[0] || 'mcp';
        const labelStr = String(tl.label || '');
        const subName = labelStr.includes(':') ? labelStr.split(':').slice(1).join(':') : labelStr;
        let entry = mcpByServer.get(server);
        if (!entry) {
          entry = { kind: 'mcp', server, label: server, count: 0, subParts: [] };
          mcpByServer.set(server, entry);
        }
        entry.count += tl.count || 1;
        if (subName) entry.subParts.push(`${subName}${tl.count > 1 ? `×${tl.count}` : ''}`);
      } else if (tl.kind === 'skill') {
        skills.push(tl);
      }
    }
    return [...mcpByServer.values(), ...skills];
  }

  function renderTurnCard(t, idx) {
    const collapsed = isTurnCollapsed(t.turnNum, idx, state.monitorFoldMap, false);
    const caret = '▸';
    const tierCls = turnTierClass(t.turnsAgo);
    const enteringCls = (!collapsed && animOpenMonitorTurns.has(t.turnNum)) ? ' is-entering' : '';
    const relLabel = formatTurnTitle(t);
    const promptText = t.prompt || (t.isUserTurn ? `第 ${t.turnNum} 轮对话` : '会话前置步骤');
    const activeStall = t.isActive ? getStallStatus() : null;
    const isTurnActive = Boolean(t.isActive && (!state.telemetry?.activeRequest || activeStall));
    const startLabel = fmtMtime(t.startAtMs) || '—';
    const endLabel = isTurnActive ? '进行中' : (fmtMtime(t.endAtMs) || '—');
    const durLabel = fmtTurnDur(t.durationMs);
    const durAttr = isTurnActive && Number.isFinite(t.startAtMs) ? ` data-active-dur-start="${t.startAtMs}"` : '';
    const hitPct = Math.round((t.cacheHitRatio || 0) * 100);
    const sharePct = Number.isFinite(t.quotaSharePct) ? t.quotaSharePct : 0;
    const shareWidth = Math.max(0, Math.min(100, sharePct)).toFixed(1);

    const turnIssues = Array.isArray(t.issues) ? t.issues : [];
    const haltedTurnIss = turnIssues.find((x) => x.isTerminal && !x.resolved) || null;
    const recovTermCount = turnIssues
      .filter((x) => x.isTerminal && x.resolved)
      .reduce((acc, x) => acc + (x.count || 1), 0);
    const retryTurnCount = turnIssues
      .filter((x) => x.kind === 'retry')
      .reduce((acc, x) => acc + (x.count || 1), 0);
    const toolTurnCount = turnIssues
      .filter((x) => x.kind === 'mcp' || x.kind === 'tool')
      .reduce((acc, x) => acc + (x.count || 1), 0);

    const isTurnStalled = Boolean(isTurnActive && activeStall?.stalled);
    const isTurnHalted = !isTurnActive && t.endedReason === 'error_halted';
    const turnWaiting = state.telemetry?.waitingState;
    const turnWaitMeta = (!isTurnActive && t.turnsAgo === 0 && t.endedReason !== 'user_canceled' && waitingOverridesHalt(turnWaiting, state.telemetry?.diagnostics?.haltedIssue))
      ? formatWaitingMeta(turnWaiting)
      : null;
    const activeBadge = isTurnActive
      ? (isTurnStalled
          ? `<span class="turn-badge live" title="等待${esc(activeStall.waitLabel)}已无响应 ${esc(activeStall.quietText)}${esc(activeStall.retryNote)}">⚠ 卡住 ${esc(activeStall.quietText)}</span>`
          : '<span class="turn-badge live">生成中</span>')
      : (t.endedReason === 'user_canceled'
          ? '<span class="turn-badge canceled" title="你已手动暂停或取消本次运行">已暂停</span>'
          : (turnWaitMeta
              ? `<span class="turn-badge waiting" data-waiting-since="${turnWaiting.sinceMs}" data-waiting-prefix="${esc(turnWaitMeta.prefixText)}" title="${esc(turnWaitMeta.title)}">${esc(turnWaitMeta.text)}</span>`
              : (isTurnHalted
                  ? `<span class="turn-badge halted" title="${esc(haltedTurnIss ? `${haltedTurnIss.title}：${haltedTurnIss.summary}` : '本轮因错误中断')}">⛔ ${esc(haltedTurnIss?.badge || '异常中断')}</span>`
                  : (recovTermCount > 0
                      ? `<span class="turn-badge err-recovered" title="本轮曾发生 ${recovTermCount} 次中断报错，重试后已恢复">⚠ 曾中断×${recovTermCount}</span>`
                      : ''))));
    const retryBadge = retryTurnCount > 0
      ? `<span class="turn-badge api-retry" title="本轮发生 ${retryTurnCount} 次底层 API 自动重试">重试×${retryTurnCount}</span>`
      : '';
    const toolErrBadge = toolTurnCount > 0
      ? `<span class="turn-badge tool-err" title="本轮发生 ${toolTurnCount} 次工具或 MCP 调用报错">报错×${toolTurnCount}</span>`
      : '';
    const compactedBadge = t.compactionCount > 0
      ? `<span class="turn-badge compacted" title="触发上下文压缩 ${t.compactionCount} 次（消耗 ${fmtTokens(t.compactionTokens)}）">压缩×${t.compactionCount}</span>`
      : '';

    const quotaTitle = `本轮折算当量 ${fmtTokens(t.quotaUnits)}（占会话总当量 ${sharePct.toFixed(1)}%）\n计算口径：1×新增输入 + 0.1×缓存读取 + 4×输出${t.compactionCount > 0 ? `（含压缩 ${fmtTokens(t.compactionTokens)}）` : ''}`;
    const headTitle = `第 ${t.turnNum} 轮 · ${startLabel} → ${endLabel} · ${promptText}`;

    let toolsRowHtml = '';
    const turnTools = summarizeTurnMcpAndSkills(t.tools);
    if (turnTools.length > 0) {
      const chips = turnTools.map((tl) => {
        const cls = `kind-${tl.kind}`;
        const prefix = tl.kind === 'mcp' ? 'mcp:' : 'skill:';
        const cntTxt = tl.count > 1 ? `×${tl.count}` : '';
        const detailTip = tl.kind === 'mcp' && tl.subParts?.length
          ? `（含 ${tl.subParts.join(', ')}）`
          : (tl.details?.length ? ` (${tl.details.join(', ')})` : '');
        return `<span class="t-chip ${esc(cls)}" title="${esc(prefix + tl.label)}${cntTxt}${esc(detailTip)}">${esc(prefix + tl.label)}${cntTxt}</span>`;
      }).join('');
      const fullToolTitle = turnTools.map((tl) => {
        const sub = tl.kind === 'mcp' && tl.subParts?.length ? ` [${tl.subParts.join(', ')}]` : '';
        return `${tl.kind}:${tl.label}×${tl.count}${sub}`;
      }).join(' · ');
      toolsRowHtml = `
        <div class="turn-head-tools" title="本轮调用 MCP / Skill：${esc(fullToolTitle)}">
          <span class="tools-prefix">MCP·Skill</span>
          ${chips}
        </div>
      `;
    }

    let bodyHtml = '';
    if (!collapsed) {
      const ctxRangeText = (t.firstContext !== null && t.lastContext !== null)
        ? `${fmtTokens(t.firstContext)} → ${fmtTokens(t.lastContext)}`
        : '—';
      const deltaClass = t.contextDelta > 0 ? ' delta-up' : (t.contextDelta < 0 ? ' delta-down' : '');
      const avgSpeedText = Number.isFinite(t.avgTokPerSec) ? `${fmtSpeed(t.avgTokPerSec)} tok/s` : '—';
      const modelNote = t.modelName ? ` · ${t.modelName}` : '';
      const compactNote = t.compactionCount > 0
        ? `含压缩 ${fmtTokens(t.compactionTokens)}`
        : `峰值 ${fmtTokens(t.peakContext)}`;

      const turnIssuesHtml = turnIssues.length > 0
        ? `
          <div class="turn-issues-wrap">
            ${turnIssues.map((iss) => {
              const stepTag = formatIssueStepRange(iss);
              const timeTag = fmtMtime(iss.tsMs);
              const cntTag = iss.count > 1 ? `<span class="issue-count-tag">×${iss.count}</span>` : '';
              const metaStr = [stepTag, timeTag].filter(Boolean).join(' · ');
              return `
                <div class="turn-issue-item sev-${esc(iss.severity || 'warn')}">
                  <div class="turn-issue-head">
                    <div class="turn-issue-left">
                      <span class="issue-badge">${esc(iss.badge)}</span>
                      ${cntTag}
                      <span class="turn-issue-title">${esc(iss.title)}</span>
                    </div>
                    <div class="issue-btns">
                      ${metaStr ? `<span class="issue-meta">${esc(metaStr)}</span>` : ''}
                      <button type="button" class="mini-btn" data-issue-copy="${esc(iss.id)}" title="复制此条异常诊断">📋</button>
                    </div>
                  </div>
                  ${iss.summary ? `<div class="turn-issue-msg">${esc(iss.summary)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        `
        : '';

      const stepsSection = t.steps.length > 0
        ? `
          <div class="table-wrap turn-table-wrap" data-turn-table="${t.turnNum}">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>上下文</th>
                  <th>新增</th>
                  <th>输出</th>
                  <th>耗时</th>
                  <th>tok/s</th>
                </tr>
              </thead>
              <tbody>${renderStepRows(t.steps)}</tbody>
            </table>
          </div>
        `
        : (turnIssues.length > 0
            ? ''
            : `<div class="empty"><p>${isTurnActive ? '正在生成本轮首步响应…' : '本轮仅包含压缩或系统记录'}</p></div>`);

      bodyHtml = `
        <div class="turn-body">
          <div class="turn-kpis">
            <div class="turn-kpi">
              <span class="turn-kpi-k">轮次 · 结束时间</span>
              <span class="turn-kpi-v mono">#<span class="ct-roll-val" data-roll-to="${t.turnNum}" data-roll-fmt="int">${t.turnNum}</span> · ${esc(endLabel)}</span>
              <span class="turn-kpi-sub mono" title="${esc(t.modelName || '')}">始 ${esc(startLabel)}${esc(modelNote)}</span>
            </div>
            <div class="turn-kpi">
              <span class="turn-kpi-k">本轮时长 · 均速</span>
              <span class="turn-kpi-v mono"${durAttr}>${esc(durLabel)}</span>
              <span class="turn-kpi-sub mono">均速 ${Number.isFinite(t.avgTokPerSec) ? `<span class="ct-roll-val" data-roll-to="${t.avgTokPerSec}" data-roll-fmt="speed">${esc(fmtSpeed(t.avgTokPerSec))}</span> tok/s` : '—'} · <span class="ct-roll-val" data-roll-to="${t.plannerSteps || 0}" data-roll-fmt="int">${t.plannerSteps}</span>步/<span class="ct-roll-val" data-roll-to="${t.toolCallCount || 0}" data-roll-fmt="int">${t.toolCallCount}</span>工具</span>
            </div>
            <div class="turn-kpi">
              <span class="turn-kpi-k">总调用 · 净消耗</span>
              <span class="turn-kpi-v mono"><span class="ct-roll-val" data-roll-to="${t.totalCallTokens || 0}" data-roll-fmt="tokens">${fmtTokens(t.totalCallTokens)}</span> / 净 <span class="ct-roll-val" data-roll-to="${t.netTokens || 0}" data-roll-fmt="tokens">${fmtTokens(t.netTokens)}</span></span>
              <span class="turn-kpi-sub mono">新增 <span class="ct-roll-val" data-roll-to="${t.uncachedInputTokens || 0}" data-roll-fmt="tokens">${fmtTokens(t.uncachedInputTokens)}</span> · 输出 <span class="ct-roll-val" data-roll-to="${t.outputTokens || 0}" data-roll-fmt="tokens">${fmtTokens(t.outputTokens)}</span></span>
            </div>
            <div class="turn-kpi">
              <span class="turn-kpi-k">缓存读取 · 命中率</span>
              <span class="turn-kpi-v mono"><span class="ct-roll-val" data-roll-to="${t.cacheReadTokens || 0}" data-roll-fmt="tokens">${fmtTokens(t.cacheReadTokens)}</span> · <span class="ct-roll-val" data-roll-to="${hitPct}" data-roll-fmt="int">${hitPct}</span>%</span>
              <span class="turn-kpi-sub mono">${esc(compactNote)}</span>
            </div>
            <div class="turn-kpi">
              <span class="turn-kpi-k">上下文首尾变化</span>
              <span class="turn-kpi-v mono">${(t.firstContext !== null && t.lastContext !== null) ? `<span class="ct-roll-val" data-roll-to="${t.firstContext}" data-roll-fmt="tokens">${fmtTokens(t.firstContext)}</span> → <span class="ct-roll-val" data-roll-to="${t.lastContext}" data-roll-fmt="tokens">${fmtTokens(t.lastContext)}</span>` : '—'}</span>
              <span class="turn-kpi-sub mono${deltaClass}">净变化 ${Number.isFinite(t.contextDelta) ? `<span class="ct-roll-val" data-roll-to="${t.contextDelta}" data-roll-fmt="delta">${esc(fmtDeltaTokens(t.contextDelta))}</span>` : '—'}</span>
            </div>
            <div class="turn-kpi" title="${esc(quotaTitle)}">
              <span class="turn-kpi-k">消耗额度 (会话占比)</span>
              <span class="turn-kpi-v mono"><span class="ct-roll-val" data-roll-to="${sharePct}" data-roll-fmt="fixed1">${sharePct.toFixed(1)}</span>% · 当量 <span class="ct-roll-val" data-roll-to="${t.quotaUnits || 0}" data-roll-fmt="tokens">${fmtTokens(t.quotaUnits)}</span></span>
              <span class="turn-kpi-sub mono">新增+0.1缓存+4输出</span>
            </div>
          </div>
          ${turnIssuesHtml}
          ${stepsSection}
        </div>
      `;
    }

    return `
      <div class="turn-card ${tierCls}${isTurnActive ? ' active' : ''}${isTurnStalled ? ' stalled' : ''}${isTurnHalted ? ' halted' : ''}${t.compactionCount > 0 ? ' has-compaction' : ''}${enteringCls}">
        <span class="turn-tl-node" aria-hidden="true"></span>
        <button type="button" class="turn-head" data-mturn="${t.turnNum}" aria-expanded="${String(!collapsed)}" title="${esc(headTitle)}">
          <div class="turn-head-top">
            <span class="group-caret" aria-hidden="true">${caret}</span>
            <span class="group-label${t.turnsAgo === 0 ? ' current' : ''}">${esc(relLabel)}</span>
            <span class="turn-num-tag mono">#${t.turnNum}</span>
            <span class="group-prompt">${esc(promptText)}</span>
            ${activeBadge}
            ${retryBadge}
            ${toolErrBadge}
            ${compactedBadge}
            <span class="turn-end-time mono" title="结束时间">${esc(endLabel)}</span>
          </div>
          <div class="turn-head-sub">
            <span class="turn-sub-metrics mono">
              <span class="m-dur"${durAttr}>${esc(durLabel)}</span><span class="m-sep"> · </span><span class="m-steps">${t.plannerSteps}步/${t.toolCallCount}工具</span><span class="m-sep"> · </span><span class="m-tok">总 ${fmtTokens(t.totalCallTokens)}</span> <span class="m-sep">(</span><span class="m-net">净 ${fmtTokens(t.netTokens)}</span><span class="m-sep"> · </span><span class="m-cache">缓存 ${hitPct}%</span><span class="m-sep">)</span>
            </span>
            <span class="turn-quota-pill mono" title="${esc(quotaTitle)}">
              <span>当量 ${fmtTokens(t.quotaUnits)} (${sharePct.toFixed(1)}%)</span>
              <span class="turn-share-bar"><span class="turn-share-fill" style="width: ${shareWidth}%"></span></span>
            </span>
          </div>
          ${toolsRowHtml}
        </button>
        ${bodyHtml}
      </div>
    `;
  }

  function renderMonitorTurns(d, { fromPoll = false } = {}) {
    const isGrouped = state.monitorView !== 'flat';
    $('monitor-mode-grouped').classList.toggle('active', isGrouped);
    $('monitor-mode-flat').classList.toggle('active', !isGrouped);
    $('monitor-bulk-actions').classList.toggle('hidden', !isGrouped);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSlidingTabs);

    const sum = d.summary || {};
    const turns = Array.isArray(d.turns) ? d.turns : [];
    const overviewEl = $('turns-overview');
    const turnsListEl = $('turns-list');
    const flatWrapEl = $('flat-steps-wrap');

    overviewEl.title = `全量请求 ${fmtTokens(sum.totalAllTokens)}（新增 ${fmtTokens(sum.totalUncachedInput)} + 缓存 ${fmtTokens(sum.totalCacheRead)} + 输出 ${fmtTokens(sum.totalOutputTokens)}）`;
    overviewEl.innerHTML = `
      <span>共 ${sum.turnCount ?? turns.length} 轮 · 工作时长 ${fmtTurnDur(sum.totalTurnDurationMs)}</span>
      <span>净消耗 ${fmtTokens(sum.totalNetTokens)} · 总当量 ${fmtTokens(sum.totalQuotaUnits)}</span>
    `;

    if (!isGrouped) {
      closingMonitorTurns.clear();
      animOpenMonitorTurns.clear();
      turnsListEl.classList.add('hidden');
      flatWrapEl.classList.remove('hidden');
      $('steps-body').innerHTML = renderStepRows(d.recentSteps || []);
      return;
    }

    flatWrapEl.classList.add('hidden');
    turnsListEl.classList.remove('hidden');

    if (fromPoll && closingMonitorTurns.size > 0) {
      return;
    }
    if (!fromPoll) {
      closingMonitorTurns.clear();
    }

    const savedTableScroll = new Map();
    turnsListEl.querySelectorAll('.turn-table-wrap[data-turn-table]').forEach((el) => {
      savedTableScroll.set(el.dataset.turnTable, el.scrollTop);
    });

    if (!turns.length) {
      closingMonitorTurns.clear();
      animOpenMonitorTurns.clear();
      turnsListEl.innerHTML = '<div class="empty"><p>当前会话暂无轮次统计记录</p></div>';
      return;
    }

    turnsListEl.innerHTML = turns.map((t, idx) => renderTurnCard(t, idx)).join('');

    if (savedTableScroll.size > 0) {
      turnsListEl.querySelectorAll('.turn-table-wrap[data-turn-table]').forEach((el) => {
        const top = savedTableScroll.get(el.dataset.turnTable);
        if (typeof top === 'number' && top > 0) el.scrollTop = top;
      });
    }

    if (animOpenMonitorTurns.size > 0) {
      let openIdx = 0;
      for (const turnNum of animOpenMonitorTurns) {
        const head = turnsListEl.querySelector(`.turn-head[data-mturn="${turnNum}"]`);
        const body = head?.nextElementSibling;
        const delay = animOpenMonitorTurns.size > 1 ? Math.min(openIdx * 24, 96) : 0;
        if (head) animateCaretOpen(head, delay);
        if (body && body.classList?.contains('turn-body')) {
          animateOpen(body, { duration: 320, delay, slideY: -6, includePadding: true });
          staggerPopAndRoll(body, '.turn-kpi, .turn-issue-item, tbody tr');
        }
        openIdx += 1;
      }
      animOpenMonitorTurns.clear();
    }
  }

  // ---------- Files tab & context menu ----------
  const KIND_LABEL = {
    write: '写入',
    edit: '修改',
    link: '引用',
    read: '读取',
  };

  const ROLE_RANK = {
    output: 0,
    reference: 1,
    intermediate: 2,
  };

  function getFileTypeKey(f) {
    if (f?.isDir) return '__dir__';
    const baseName = String(f?.name || f?.path || '').trim().toLowerCase().split(/[\\/]/).pop() || '';
    const dotIdx = baseName.lastIndexOf('.');
    if (dotIdx > 0 && dotIdx < baseName.length - 1) {
      return `.${baseName.slice(dotIdx + 1)}`;
    }
    return '__none__';
  }

  function getFileTypeLabel(key) {
    if (key === '__dir__') return '目录';
    if (key === '__none__') return '无后缀';
    return key;
  }

  function parseFileSearchQuery(raw) {
    const tokens = String(raw || '')
      .trim()
      .toLowerCase()
      .split(/[\s,，;；|]+/)
      .filter(Boolean);
    const queryExts = [];
    const textTerms = [];
    for (const tok of tokens) {
      if (/^\.[a-z0-9_-]+$/.test(tok)) queryExts.push(tok);
      else textTerms.push(tok);
    }
    return { queryExts, textTerms };
  }

  function filterAndSortList(sourceList) {
    const parsed = parseFileSearchQuery(state.fileQuery);
    const extSet = new Set(state.fileExts);
    for (const ex of parsed.queryExts) extSet.add(ex);

    const list = sourceList.filter((f) => {
      const role = f.role || 'reference';
      if (state.fileRole !== 'all' && role !== state.fileRole) {
        return false;
      }
      if (state.fileKind === 'modified' && !f.kinds.includes('write') && !f.kinds.includes('edit')) {
        return false;
      }
      if (state.fileKind === 'link' && !f.kinds.includes('link')) {
        return false;
      }
      if (state.fileKind === 'read' && !f.kinds.includes('read')) {
        return false;
      }
      if (extSet.size > 0 && !extSet.has(getFileTypeKey(f))) {
        return false;
      }
      if (parsed.textTerms.length > 0) {
        const lowerPath = String(f.path || '').toLowerCase();
        const lowerName = String(f.name || '').toLowerCase();
        const matched = parsed.textTerms.some((term) => lowerPath.includes(term) || lowerName.includes(term));
        if (!matched) return false;
      }
      return true;
    });
    return list.sort((a, b) => {
      const ar = ROLE_RANK[a.role] ?? 1;
      const br = ROLE_RANK[b.role] ?? 1;
      if (ar !== br) return ar - br;
      if (state.fileSort === 'step') {
        if (b.lastStep !== a.lastStep) return b.lastStep - a.lastStep;
        if ((b.lastSeq || 0) !== (a.lastSeq || 0)) return (b.lastSeq || 0) - (a.lastSeq || 0);
      }
      const am = Number.isFinite(a.mtimeMs) ? a.mtimeMs : -1;
      const bm = Number.isFinite(b.mtimeMs) ? b.mtimeMs : -1;
      if (bm !== am) return bm - am;
      if (b.lastStep !== a.lastStep) return b.lastStep - a.lastStep;
      return (b.lastSeq || 0) - (a.lastSeq || 0);
    });
  }

  function turnFoldKey(turnNum) {
    return `${currentConv() || 'local'}:${turnNum}`;
  }

  function isTurnCollapsed(turnNum, visibleIdx, foldMap = state.turnFoldMap, respectSearch = true) {
    if (respectSearch && (state.fileQuery.trim() || state.fileExts.size > 0)) return false;
    const key = turnFoldKey(turnNum);
    if (Object.prototype.hasOwnProperty.call(foldMap, key)) {
      return Boolean(foldMap[key]);
    }
    // Expand the newest 2 non-empty turns (e.g. 本轮 + 上一轮) by default.
    return visibleIdx >= 2;
  }

  function fmtTurnClock(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:${mm}`;
  }

  function formatTurnTitle(g) {
    if (!g || g.turnsAgo === 0) return '本轮';
    let tsMs = Number.isFinite(g.endAtMs) && g.endAtMs > 0
      ? g.endAtMs
      : (Number.isFinite(g.startAtMs) && g.startAtMs > 0 ? g.startAtMs : NaN);
    if (!Number.isFinite(tsMs) && g.createdAt) {
      const parsed = Date.parse(g.createdAt);
      if (Number.isFinite(parsed) && parsed > 0) tsMs = parsed;
    }
    return fmtTurnClock(tsMs) || `#${g.turnNum ?? '?'}`;
  }

  const ROLE_BADGE_MAP = {
    output: { text: '产出', title: '任务结果产出（实际修改或交付文件）' },
    intermediate: { text: '中间', title: '中间脚本、系统日志或临时产物' },
    reference: { text: '参考', title: '仅参考读取或链接引用' },
  };

  function fileRowKey(turnNum, filePath) {
    return (turnNum !== null && turnNum !== undefined)
      ? `t${turnNum}|${filePath}`
      : `flat|${filePath}`;
  }

  function renderInlinePreview(f, rowKey, entry) {
    const res = buildPreviewBodyHtml(f, entry, {
      fallbackActionHtml: '<p class="empty-sub"><button type="button" class="mini-btn" data-inline-act="default">🚀 用默认程序打开</button></p>',
      truncSuffix: '；可点右侧「全屏」或右键外部打开',
    });
    const payload = entry.payload;
    let infoText = '正在读取…';
    if (entry.error) {
      infoText = '读取失败';
    } else if (payload?.kind === 'image') {
      infoText = `${payload.mimeType || 'image'} · ${fmtBytes(payload.size)}`;
    } else if (payload?.kind === 'text') {
      infoText = `${res.lineCount} 行 · ${fmtBytes(payload.size)}`;
      if (payload.truncated) infoText += ' (部分)';
    }

    const mdBtn = res.isMd
      ? `<button type="button" class="mini-btn${res.showMd ? ' active' : ''}" data-inline-act="md-toggle" title="${res.showMd ? '切换查看 Markdown 源码' : '切换 Markdown 排版渲染'}">${res.showMd ? '源码' : '渲染'}</button>`
      : '';
    const wrapBtn = (res.kind === 'text' && !res.showMd)
      ? `<button type="button" class="mini-btn${entry.wrap ? ' active' : ''}" data-inline-act="wrap" title="切换自动换行">换行</button>`
      : '';
    const refreshLabel = entry.loading && payload ? '↻ 加载中' : (entry.stale ? '↻ 有更新' : '↻ 刷新');
    const refreshTitle = entry.stale ? '磁盘文件已更新，点击重新加载最新内容' : '重新加载文件内容';
    const copyDisabled = (!f.exists || payload?.kind === 'image') ? ' disabled' : '';
    const copyTitle = payload?.truncated ? '文件过大仅截取预览，点击复制完整路径' : '复制文件内容';
    const bannerHtml = res.banner ? `<div class="inline-banner">${esc(res.banner)}</div>` : '';

    return `
      <div class="inline-preview" data-key="${esc(rowKey)}" data-path="${esc(f.path)}">
        <div class="inline-bar">
          <span class="inline-info" title="${esc(f.path)}">${esc(infoText)}</span>
          <div class="inline-actions">
            ${mdBtn}
            ${wrapBtn}
            <button type="button" class="mini-btn${entry.stale ? ' stale' : ''}" data-inline-act="refresh" title="${esc(refreshTitle)}">${esc(refreshLabel)}</button>
            <button type="button" class="mini-btn" data-inline-act="copy"${copyDisabled} title="${esc(copyTitle)}">📋 复制</button>
            <button type="button" class="mini-btn" data-inline-act="fullscreen" title="在全屏大窗口中查看（支持 Ctrl+F 查找）">⛶ 全屏</button>
            <button type="button" class="mini-btn" data-inline-act="close" title="收起预览">▲ 收起</button>
          </div>
        </div>
        ${bannerHtml}
        <div class="inline-body">${res.html}</div>
      </div>
    `;
  }

  function shortFileDir(dir) {
    const clean = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const parts = clean.split('/').filter(Boolean);
    if (parts.length <= 2) return parts.join('/');
    return parts.slice(-2).join('/');
  }

  const svgWrap = (body) =>
    `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;

  const svgBadge = (label, bg, fg, stroke = '') =>
    svgWrap(
      `<rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="${bg}"${stroke ? ` stroke="${stroke}" stroke-width="1.2"` : ''}/>` +
      `<text x="8" y="11" text-anchor="middle" fill="${fg}" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="7.2" font-weight="800">${label}</text>`
    );

  function renderFileTypeIcon(f) {
    if (f.isDir) {
      return svgWrap(
        '<path d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3.1l1.2 1.3H13c.7 0 1.2.5 1.2 1.2v6.3c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.2z" fill="#f59e0b" fill-opacity=".22" stroke="#f59e0b" stroke-width="1.25" stroke-linejoin="round"/>'
      );
    }
    if (f.obsidian) {
      return svgWrap(
        '<path d="M8 1.6l4.6 3.5-1.4 7.3L8 14.4l-3.2-2-1.4-7.3L8 1.6z" fill="#a855f7" fill-opacity=".28" stroke="#c084fc" stroke-width="1.25" stroke-linejoin="round"/><path d="M8 1.6v12.8M3.4 5.1l4.6 2.8 4.6-2.8" stroke="#e9d5ff" stroke-width=".95" stroke-opacity=".75"/>'
      );
    }

    const baseName = String(f.name || f.path || '').trim().toLowerCase().split(/[\\/]/).pop() || '';
    const dotIdx = baseName.lastIndexOf('.');
    const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1) : '';

    if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return svgBadge('JS', '#facc15', '#18181b');
    if (ext === 'jsx') {
      return svgWrap(
        '<circle cx="8" cy="8" r="1.4" fill="#38bdf8"/><ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke="#38bdf8" stroke-width="1.15"/><ellipse cx="8" cy="8" rx="6.2" ry="2.4" transform="rotate(60 8 8)" stroke="#38bdf8" stroke-width="1.15"/><ellipse cx="8" cy="8" rx="6.2" ry="2.4" transform="rotate(120 8 8)" stroke="#38bdf8" stroke-width="1.15"/>'
      );
    }
    if (ext === 'ts' || ext === 'mts' || ext === 'cts' || ext === 'tsx') return svgBadge('TS', '#3b82f6', '#ffffff');
    if (ext === 'json' || ext === 'jsonc' || ext === 'json5') {
      return svgWrap(
        '<path d="M6 3C4.6 3 4.3 3.7 4.3 4.7v1.7c0 .8-.5 1.3-1.3 1.6.8.3 1.3.8 1.3 1.6v1.7c0 1 .3 1.7 1.7 1.7M10 3c1.4 0 1.7.7 1.7 1.7v1.7c0 .8.5 1.3 1.3 1.6-.8.3-1.3.8-1.3 1.6v1.7c0 1-.3 1.7-1.7 1.7" stroke="#fbbf24" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'html' || ext === 'htm' || ext === 'jsp' || ext === 'ejs' || ext === 'hbs') {
      return svgWrap(
        '<path d="M5.4 5.1L2.3 8l3.1 2.9M10.6 5.1L13.7 8l-3.1 2.9M9.1 3.7L6.9 12.3" stroke="#f97316" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'css' || ext === 'scss' || ext === 'sass' || ext === 'less' || ext === 'styl') {
      return svgWrap(
        '<path d="M3.2 6h9.6M2.8 10h9.6M6.3 3.2L4.9 12.8M11.1 3.2L9.7 12.8" stroke="#38bdf8" stroke-width="1.4" stroke-linecap="round"/>'
      );
    }
    if (ext === 'md' || ext === 'mdx' || ext === 'markdown') {
      return svgWrap(
        '<rect x="1.6" y="3.2" width="12.8" height="9.6" rx="2" fill="#818cf8" fill-opacity=".18" stroke="#818cf8" stroke-width="1.25"/><path d="M4.1 10.2V5.8l2 2.4 2-2.4v4.4M11.6 5.8v4m-1.3-1.3l1.3 1.5 1.3-1.5" stroke="#a5b4fc" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (/^(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(ext)) {
      return svgWrap(
        '<rect x="2" y="2.5" width="12" height="11" rx="2" fill="#c084fc" fill-opacity=".16" stroke="#c084fc" stroke-width="1.25"/><circle cx="5.7" cy="5.8" r="1.15" fill="#e879f9"/><path d="M3.2 11.4l2.9-3 2.1 2 1.9-2.2 2.7 3.2" stroke="#e879f9" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'log' || ext === 'out' || ext === 'err') {
      return svgWrap(
        '<path d="M4 2.2h5.4l3 3v8.6c0 .5-.4.9-.9.9H4c-.5 0-.9-.4-.9-.9V3.1c0-.5.4-.9.9-.9z" fill="#fb923c" fill-opacity=".16" stroke="#fb923c" stroke-width="1.2" stroke-linejoin="round"/><path d="M5.4 7.4h5.2M5.4 9.7h4.2M5.4 11.9h3.1" stroke="#fdba74" stroke-width="1.2" stroke-linecap="round"/>'
      );
    }
    if (/^(sh|bash|zsh|ps1|psm1|bat|cmd)$/.test(ext)) {
      return svgWrap(
        '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="2" fill="#34d399" fill-opacity=".16" stroke="#34d399" stroke-width="1.25"/><path d="M4.5 6.1l2.4 1.9-2.4 1.9M8.3 10.3h3.2" stroke="#34d399" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'sql' || ext === 'db' || ext === 'sqlite' || ext === 'sqlite3') {
      return svgWrap(
        '<ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" fill="#22d3ee" fill-opacity=".2" stroke="#22d3ee" stroke-width="1.25"/><path d="M3.2 4.2v7.6c0 1 2.1 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2M3.2 8c0 1 2.1 1.8 4.8 1.8s4.8-.8 4.8-1.8" stroke="#22d3ee" stroke-width="1.25"/>'
      );
    }
    if (ext === 'py' || ext === 'pyw' || ext === 'ipynb') {
      return svgBadge('PY', '#3b82f6', '#facc15', '#60a5fa');
    }
    if (ext === 'java' || ext === 'kt' || ext === 'kts' || ext === 'groovy') {
      return svgWrap(
        '<path d="M3.5 6.8h7.2v3.6a3.4 3.4 0 01-3.4 3.4h-.4a3.4 3.4 0 01-3.4-3.4V6.8zM10.7 7.6h1.2a1.5 1.5 0 010 3h-1.2M5.5 2.7c.7.9-.6 1.7.1 2.6M8.1 2.4c.7.9-.6 1.7.1 2.6" stroke="#f87171" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'vue') {
      return svgWrap(
        '<path d="M2 3.2h2.4L8 9.4l3.6-6.2H14L8 13.6 2 3.2z" fill="#34d399" fill-opacity=".24" stroke="#34d399" stroke-width="1.2" stroke-linejoin="round"/><path d="M5 3.2l3 5.2 3-5.2" stroke="#6ee7b7" stroke-width="1.1" stroke-linejoin="round"/>'
      );
    }
    if (ext === 'svelte') return svgBadge('S', '#fb923c', '#18181b');
    if (
      /^(xml|ya?ml|toml|ini|conf|cfg|properties|env|gitignore|npmrc)$/.test(ext) ||
      baseName.startsWith('.env') ||
      baseName === 'dockerfile' ||
      baseName === 'makefile'
    ) {
      return svgWrap(
        '<circle cx="8" cy="8" r="2.2" stroke="#a78bfa" stroke-width="1.3"/><path d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1" stroke="#a78bfa" stroke-width="1.3" stroke-linecap="round"/>'
      );
    }
    if (ext === 'pdf') return svgBadge('PDF', '#ef4444', '#ffffff');
    if (ext === 'xls' || ext === 'xlsx' || ext === 'csv') {
      return svgWrap(
        '<rect x="2.2" y="2.4" width="11.6" height="11.2" rx="1.8" fill="#22c55e" fill-opacity=".16" stroke="#22c55e" stroke-width="1.25"/><path d="M2.2 6.2h11.6M2.2 9.9h11.6M6.8 6.2v7.4" stroke="#22c55e" stroke-width="1.15"/>'
      );
    }
    if (ext === 'doc' || ext === 'docx') {
      return svgWrap(
        '<rect x="2.4" y="2" width="11.2" height="12" rx="1.8" fill="#60a5fa" fill-opacity=".16" stroke="#60a5fa" stroke-width="1.25"/><path d="M4.8 5.6h6.4M4.8 8.2h6.4M4.8 10.8h4.2" stroke="#93c5fd" stroke-width="1.25" stroke-linecap="round"/>'
      );
    }
    if (ext === 'ppt' || ext === 'pptx') {
      return svgWrap(
        '<rect x="2" y="2.8" width="12" height="9" rx="1.7" fill="#fb923c" fill-opacity=".18" stroke="#fb923c" stroke-width="1.25"/><path d="M8 11.8v2M5.5 13.8h5M5.2 7.3h5.6" stroke="#fb923c" stroke-width="1.25" stroke-linecap="round"/>'
      );
    }
    if (/^(zip|tar|gz|tgz|7z|rar)$/.test(ext)) {
      return svgWrap(
        '<rect x="2.2" y="2.4" width="11.6" height="11.2" rx="1.8" fill="#eab308" fill-opacity=".16" stroke="#eab308" stroke-width="1.25"/><path d="M8 2.4v11.2M6.8 5h2.4M6.8 7.5h2.4M6.8 10h2.4" stroke="#facc15" stroke-width="1.15" stroke-linecap="round"/>'
      );
    }
    if (/^(mp3|wav|ogg|flac|mp4|mov|webm|mkv)$/.test(ext)) {
      return svgWrap(
        '<rect x="2" y="2.6" width="12" height="10.8" rx="2.2" fill="#f472b6" fill-opacity=".16" stroke="#f472b6" stroke-width="1.25"/><path d="M6.4 5.6l4.2 2.4-4.2 2.4V5.6z" fill="#f472b6"/>'
      );
    }
    if (/^(go|rs|c|cpp|cc|h|hpp|cs|php|rb|swift|dart|lua)$/.test(ext)) {
      return svgWrap(
        '<path d="M3.8 2.1h5.6l3 3v8.8c0 .5-.4.9-.9.9H3.8c-.5 0-.9-.4-.9-.9V3c0-.5.4-.9.9-.9z" fill="#38bdf8" fill-opacity=".14" stroke="#38bdf8" stroke-width="1.2" stroke-linejoin="round"/><path d="M6.4 8.1L5 9.5l1.4 1.4M9.6 8.1L11 9.5l-1.4 1.4" stroke="#7dd3fc" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>'
      );
    }
    return svgWrap(
      '<path d="M3.8 2.1h5.6l3 3v8.8c0 .5-.4.9-.9.9H3.8c-.5 0-.9-.4-.9-.9V3c0-.5.4-.9.9-.9z" fill="#94a3b8" fill-opacity=".14" stroke="#94a3b8" stroke-width="1.2" stroke-linejoin="round"/><path d="M5.4 7.7h5.2M5.4 10.3h3.6" stroke="#cbd5e1" stroke-width="1.15" stroke-linecap="round"/>'
    );
  }

  function renderFileRow(f, scopeTurn = null) {
    const role = f.role || 'reference';
    const roleMeta = ROLE_BADGE_MAP[role] || ROLE_BADGE_MAP.reference;
    const roleTitle = role === 'output' && f.delivered ? '任务结果产出（终稿提及或编译交付）' : roleMeta.title;
    const icon = renderFileTypeIcon(f);
    const isDeliveredLink = role === 'output' && f.primaryKind === 'link';
    const kindTxt = isDeliveredLink ? '交付' : (KIND_LABEL[f.primaryKind] || '文件');
    const kindCls = isDeliveredLink ? 'link delivered' : f.primaryKind;
    const sizeTxt = f.exists && !f.isDir && Number.isFinite(f.size) ? fmtBytes(f.size) : '';
    const timeTxt = f.exists && Number.isFinite(f.mtimeMs) ? ` · ${fmtMtime(f.mtimeMs)}` : '';
    const shortDir = shortFileDir(f.dir);
    const fullTip = `${f.path}${sizeTxt ? ` · ${sizeTxt}` : ''}${timeTxt}`;
    const missingTag = f.exists ? '' : '<span class="kind-tag">不存在</span>';
    const obsTag = f.obsidian ? '<span class="kind-tag obsidian">Obsidian</span>' : '';
    const rowKey = fileRowKey(scopeTurn, f.path);
    const inlineEntry = state.inlineMap.get(rowKey) || null;
    const isOpen = Boolean(inlineEntry);
    const openHtml = isOpen ? renderInlinePreview(f, rowKey, inlineEntry) : '';
    return `
      <div class="file-card role-${esc(role)}${f.exists ? '' : ' missing'}${isOpen ? ' is-open' : ''}" data-key="${esc(rowKey)}" data-path="${esc(f.path)}">
        <div class="file-row" role="button" tabindex="0" aria-expanded="${String(isOpen)}" title="${esc(fullTip)}">
          <div class="file-tree-main">
            <span class="file-tree-dot role-${esc(role)}" title="${esc(roleTitle)}"></span>
            <span class="file-tree-icon" aria-hidden="true">${icon}</span>
            <span class="file-name">${esc(f.name)}</span>
            ${shortDir ? `<span class="file-tree-dir mono">${esc(shortDir)}</span>` : ''}
          </div>
          <div class="file-tree-right">
            ${sizeTxt ? `<span class="file-tree-size mono">${esc(sizeTxt)}</span>` : ''}
            ${obsTag}
            ${missingTag}
            <span class="kind-tag ${esc(kindCls)}">${esc(kindTxt)}</span>
          </div>
        </div>
        ${openHtml}
      </div>
    `;
  }

  function updateRoleCounts() {
    const counts = { all: state.files.length, output: 0, intermediate: 0, reference: 0 };
    for (const f of state.files) {
      const r = f.role || 'reference';
      if (Object.prototype.hasOwnProperty.call(counts, r)) counts[r] += 1;
    }
    document.querySelectorAll('.pill-cnt[data-cnt]').forEach((el) => {
      const key = el.dataset.cnt;
      el.textContent = counts.all > 0 ? String(counts[key] ?? 0) : '';
    });
    document.querySelectorAll('.filter-pill[data-role]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.role === state.fileRole);
    });
    syncFilterPillsSlider();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncFilterPillsSlider);
  }

  function staggerFilesList(listEl) {
    if (!listEl || prefersReducedMotion() || typeof listEl.querySelectorAll !== 'function') return;
    const items = listEl.querySelectorAll('.turn-group, .group-body .file-card, #files-list > .file-card');
    let idx = 0;
    for (const item of items) {
      if (idx >= 18) break;
      if (canAnimate(item)) {
        stopActiveAnim(item);
        const anim = item.animate(
          [
            { opacity: 0, transform: 'translateY(9px) scale(0.96)' },
            { offset: 0.72, opacity: 1, transform: 'translateY(-1.5px) scale(1.01)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' },
          ],
          {
            duration: 300,
            delay: idx * 45,
            easing: CT_SPRING,
            fill: 'backwards',
          },
        );
        const cleanup = () => { try { anim.cancel(); } catch {} };
        if (anim?.finished?.then) anim.finished.then(cleanup, cleanup);
      }
      idx += 1;
    }
  }

  function applyFilesAnimations(listEl, prevInlineHeights) {
    if (animOpenFileTurns.size > 0 && typeof listEl.querySelector === 'function') {
      let openIdx = 0;
      for (const turnNum of animOpenFileTurns) {
        const header = listEl.querySelector(`.group-header[data-turn="${turnNum}"]`);
        const body = header?.nextElementSibling;
        const delay = animOpenFileTurns.size > 1 ? Math.min(openIdx * 24, 96) : 0;
        if (header) animateCaretOpen(header, delay);
        if (body && body.classList?.contains('group-body')) {
          animateOpen(body, { duration: 320, delay, slideY: -6 });
          staggerPopAndRoll(body, '.file-card');
        }
        openIdx += 1;
      }
    }
    animOpenFileTurns.clear();

    if (typeof listEl.querySelectorAll === 'function' && (animOpenInlineKeys.size > 0 || prevInlineHeights.size > 0)) {
      listEl.querySelectorAll('.inline-preview[data-key]').forEach((box) => {
        const key = box.dataset.key;
        if (!key) return;
        if (animOpenInlineKeys.has(key)) {
          animateOpen(box, { duration: 300, slideY: -6 });
        } else if (prevInlineHeights.has(key)) {
          animateMorphHeight(box, prevInlineHeights.get(key), { duration: 200 });
        }
      });
    }
    animOpenInlineKeys.clear();
  }

  let extMenuOpen = false;
  let extAutoCloseTimer = null;
  const extMenuEl = document.createElement('div');
  extMenuEl.className = 'ext-menu';
  extMenuEl.setAttribute('role', 'dialog');
  extMenuEl.setAttribute('aria-label', '快捷文件类型多选');
  document.body.appendChild(extMenuEl);

  function cancelExtAutoClose() {
    if (extAutoCloseTimer) {
      clearTimeout(extAutoCloseTimer);
      extAutoCloseTimer = null;
    }
  }

  function closeExtMenu() {
    cancelExtAutoClose();
    if (!extMenuOpen) return;
    extMenuOpen = false;
    extMenuEl.classList.remove('is-open');
    const btn = $('btn-ext-filter');
    if (btn) {
      btn.classList.remove('is-open');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function scheduleExtAutoClose(delayMs = 220) {
    if (!extMenuOpen || extAutoCloseTimer) return;
    extAutoCloseTimer = setTimeout(() => {
      extAutoCloseTimer = null;
      closeExtMenu();
    }, delayMs);
  }

  function collectSessionExtStats() {
    const counts = new Map();
    for (const f of state.files || []) {
      const key = getFileTypeKey(f);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([key, count]) => ({ key, label: getFileTypeLabel(key), count }))
      .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
  }

  function extSampleFileForKey(key) {
    if (key === '__dir__') return { name: 'folder', path: 'folder', isDir: true, obsidian: false };
    if (key === '__none__') return { name: 'file', path: 'file', isDir: false, obsidian: false };
    return { name: `file${key}`, path: `file${key}`, isDir: false, obsidian: false };
  }

  function renderExtMenuContent(popKey = '') {
    const stats = collectSessionExtStats();
    const selCount = state.fileExts.size;
    const grid = extMenuEl.querySelector('.ext-chip-grid');
    const prevScroll = grid ? grid.scrollTop : 0;

    const chipsHtml = stats.length
      ? stats.map((it) => {
          const selected = state.fileExts.has(it.key);
          const popCls = popKey && popKey === it.key ? ' is-pop' : '';
          const ico = renderFileTypeIcon(extSampleFileForKey(it.key));
          return (
            `<button type="button" class="ext-chip${selected ? ' is-selected' : ''}${popCls}" data-ext="${esc(it.key)}">` +
            `<span class="ext-chip-ico" aria-hidden="true">${ico}</span>` +
            `<span>${esc(it.label)}</span>` +
            `<span class="ext-chip-cnt">${it.count}</span>` +
            (selected ? '<span class="ext-chip-check" aria-hidden="true">✓</span>' : '') +
            '</button>'
          );
        }).join('')
      : '<div class="ext-menu-empty">本会话暂无文件记录</div>';

    extMenuEl.innerHTML =
      `<div class="ext-menu-head">` +
      `<span>本会话类型（可多选${selCount ? ` · 已选 ${selCount}` : ''}）</span>` +
      `<button type="button" class="ext-clear-btn" data-ext-clear="1"${selCount ? '' : ' disabled'}>清空</button>` +
      `</div>` +
      `<div class="ext-chip-grid">${chipsHtml}</div>`;

    const nextGrid = extMenuEl.querySelector('.ext-chip-grid');
    if (nextGrid && prevScroll > 0) nextGrid.scrollTop = prevScroll;
  }

  function updateExtFilterButton() {
    const btn = $('btn-ext-filter');
    const lbl = $('ext-filter-label');
    const clr = $('btn-ext-clear-inline');
    const count = state.fileExts.size;
    if (lbl) {
      if (count === 0) {
        lbl.textContent = '类型';
      } else {
        const first = getFileTypeLabel(Array.from(state.fileExts)[0]);
        lbl.textContent = count === 1 ? first : `${first} +${count - 1}`;
      }
    }
    if (btn) btn.classList.toggle('is-active', count > 0);
    if (clr) clr.classList.toggle('hidden', count === 0);
    if (extMenuOpen) renderExtMenuContent();
  }

  function openExtMenu() {
    const btn = $('btn-ext-filter');
    if (!btn) return;
    closeActiveDropdown();
    renderExtMenuContent();
    extMenuEl.style.visibility = 'hidden';
    extMenuEl.classList.add('is-open');
    const rect = btn.getBoundingClientRect();
    const menuW = Math.min(300, Math.max(220, window.innerWidth - 16));
    const menuH = Math.min(extMenuEl.scrollHeight || 180, 290);
    const fitsBelow = rect.bottom + 6 + menuH <= window.innerHeight - 8;
    const top = fitsBelow ? rect.bottom + 6 : Math.max(8, rect.top - 6 - menuH);
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    extMenuEl.classList.toggle('is-above', !fitsBelow);
    extMenuEl.style.top = `${Math.round(top)}px`;
    extMenuEl.style.left = `${Math.round(left)}px`;
    extMenuEl.style.visibility = '';
    extMenuOpen = true;
    btn.classList.add('is-open');
    btn.setAttribute('aria-expanded', 'true');
  }

  extMenuEl.addEventListener('click', (e) => {
    e.stopPropagation();
    const clr = e.target?.closest?.('[data-ext-clear]');
    if (clr) {
      if (state.fileExts.size === 0) return;
      state.fileExts.clear();
      updateExtFilterButton();
      renderExtMenuContent();
      renderFiles({ stagger: true });
      return;
    }
    const chip = e.target?.closest?.('.ext-chip[data-ext]');
    if (!chip) return;
    const key = chip.dataset.ext;
    if (!key) return;
    if (state.fileExts.has(key)) state.fileExts.delete(key);
    else state.fileExts.add(key);
    updateExtFilterButton();
    renderExtMenuContent(key);
    renderFiles({ stagger: true });
  });

  function renderFiles({ fromPoll = false, stagger = false } = {}) {
    animateNumber($('files-badge'), 'files-badge', state.files.length, (v) => String(Math.round(v)));
    updateExtFilterButton();
    updateRoleCounts();
    const isGrouped = state.fileView === 'grouped';
    $('mode-grouped').classList.toggle('active', isGrouped);
    $('mode-flat').classList.toggle('active', !isGrouped);
    $('group-bulk-actions').classList.toggle('hidden', !isGrouped);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSlidingTabs);

    if (fromPoll && (closingFileTurns.size > 0 || closingInlineKeys.size > 0)) {
      return;
    }
    if (!fromPoll) {
      closingFileTurns.clear();
      closingInlineKeys.clear();
    }

    const listEl = $('files-list');
    const emptyEl = $('files-empty');

    const savedInlineScroll = new Map();
    const prevInlineHeights = new Map();
    if (typeof listEl.querySelectorAll === 'function') {
      listEl.querySelectorAll('.inline-preview[data-key]').forEach((box) => {
        const key = box.dataset.key;
        if (box.offsetHeight > 0 && key) prevInlineHeights.set(key, box.offsetHeight);
        const body = box.querySelector('.inline-body');
        if (body && key) savedInlineScroll.set(key, { top: body.scrollTop, left: body.scrollLeft });
      });
    }

    const restoreInlineScroll = () => {
      if (savedInlineScroll.size === 0 || typeof listEl.querySelectorAll !== 'function') return;
      listEl.querySelectorAll('.inline-preview[data-key]').forEach((box) => {
        const pos = savedInlineScroll.get(box.dataset.key);
        if (!pos) return;
        const body = box.querySelector('.inline-body');
        if (body) {
          body.scrollTop = pos.top;
          body.scrollLeft = pos.left;
        }
      });
    };

    if (isGrouped) {
      const groups = state.turns
        .map((g) => ({ ...g, filtered: filterAndSortList(g.items || []) }))
        .filter((g) => g.filtered.length > 0);

      if (!groups.length) {
        animOpenFileTurns.clear();
        animOpenInlineKeys.clear();
        listEl.innerHTML = '';
        emptyEl.classList.remove('hidden');
        return;
      }

      emptyEl.classList.add('hidden');
      listEl.innerHTML = groups.map((g, idx) => {
        const collapsed = isTurnCollapsed(g.turnNum, idx);
        const caret = '▸';
        const label = formatTurnTitle(g);
        const tierCls = turnTierClass(g.turnsAgo);
        const bodyHtml = collapsed
          ? ''
          : `<div class="group-body">${g.filtered.map((item) => renderFileRow(item, g.turnNum)).join('')}</div>`;
        return `
          <div class="turn-group ${tierCls}" data-turn-group="${g.turnNum}">
            <button type="button" class="group-header" data-turn="${g.turnNum}" aria-expanded="${String(!collapsed)}" title="第 ${g.turnNum} 轮：${esc(g.prompt || '对话操作')}">
              <span class="group-caret" aria-hidden="true">${caret}</span>
              <span class="group-label${g.turnsAgo === 0 ? ' current' : ''}">${esc(label)}</span>
              <span class="group-prompt">${esc(g.prompt || `第 ${g.turnNum} 轮`)}</span>
              <span class="group-count">${g.filtered.length}</span>
            </button>
            ${bodyHtml}
          </div>
        `;
      }).join('');
      restoreInlineScroll();
      applyFilesAnimations(listEl, prevInlineHeights);
      if (stagger) staggerFilesList(listEl);
      return;
    }

    const items = filterAndSortList(state.files);
    if (!items.length) {
      animOpenFileTurns.clear();
      animOpenInlineKeys.clear();
      listEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    listEl.innerHTML = items.map((item) => renderFileRow(item, null)).join('');
    restoreInlineScroll();
    applyFilesAnimations(listEl, prevInlineHeights);
    if (stagger) staggerFilesList(listEl);
  }

  function findFileItem(filePath) {
    return state.files.find((f) => f.path === filePath) || null;
  }

  function escWithHits(rawText, lowerQuery, hitCounter) {
    if (!lowerQuery) return esc(rawText);
    const lower = rawText.toLowerCase();
    const qLen = lowerQuery.length;
    let pos = 0;
    let out = '';
    while (true) {
      const idx = lower.indexOf(lowerQuery, pos);
      if (idx === -1) {
        out += esc(rawText.slice(pos));
        break;
      }
      out += esc(rawText.slice(pos, idx));
      const hitNum = hitCounter.count++;
      const cls = hitNum === hitCounter.active ? 'vhit current' : 'vhit';
      out += `<mark class="${cls}" data-hit="${hitNum}">${esc(rawText.slice(idx, idx + qLen))}</mark>`;
      pos = idx + qLen;
    }
    return out;
  }

  function formatInlineMd(raw) {
    // Tokenize code spans first so inline emphasis/links inside backticks stay literal.
    const parts = String(raw || '').split(/(`[^`\n]+`)/g);
    return parts.map((part, i) => {
      if (i % 2 === 1) {
        return `<code>${esc(part.slice(1, -1))}</code>`;
      }
      const links = [];
      const stash = (html) => {
        const idx = links.length;
        links.push(html);
        return `\u0000L${idx}\u0000`;
      };
      let safe = esc(part);
      safe = safe.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target, alias) => (
        stash(`<a href="#" class="md-wiki-link" data-wiki="${target}" title="跳转到笔记: ${target}">${alias || target}</a>`)
      ));
      safe = safe.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
        if (/^https?:\/\//i.test(href)) {
          return stash(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
        }
        if (/^file:\/\//i.test(href)) {
          return stash(`<a href="#" class="md-file-link" data-file-href="${href}">${label}</a>`);
        }
        return `${label} (${href})`;
      });
      safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      safe = safe.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
      return safe.replace(/\u0000L(\d+)\u0000/g, (_, idx) => links[Number(idx)] || '');
    }).join('');
  }

  function renderMarkdownSafe(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    if (lines[0]?.trim() === '---') {
      const fmEnd = lines.slice(1, 60).findIndex((l) => l.trim() === '---');
      if (fmEnd !== -1) {
        const fmBody = lines.slice(1, 1 + fmEnd).join('\n');
        out.push(`<details class="md-fm"><summary>笔记属性</summary><pre><code>${esc(fmBody)}</code></pre></details>`);
        i = fmEnd + 2;
      }
    }
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`);
        continue;
      }
      if (!line.trim()) {
        i += 1;
        continue;
      }
      if (/^(?:-{3,}|\*{3,})$/.test(line.trim())) {
        out.push('<hr>');
        i += 1;
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) {
        const lvl = h[1].length;
        out.push(`<h${lvl}>${formatInlineMd(h[2].trim())}</h${lvl}>`);
        i += 1;
        continue;
      }
      if (/^>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(formatInlineMd(lines[i].replace(/^>\s?/, '')));
          i += 1;
        }
        out.push(`<blockquote><p>${qLines.join('<br>')}</p></blockquote>`);
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
        const splitCells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        const headers = splitCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitCells(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((c) => `<th>${formatInlineMd(c)}</th>`).join('')}</tr></thead>`;
        const tbody = rows.length
          ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${formatInlineMd(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        out.push(`<table>${thead}${tbody}</table>`);
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const itemRaw = lines[i].replace(/^\s*[-*]\s+/, '');
          const task = itemRaw.match(/^\[( |x|X)\]\s+(.*)$/);
          if (task) {
            const box = task[1] === ' ' ? '☐' : '☑';
            items.push(`<li class="md-task">${box} ${formatInlineMd(task[2])}</li>`);
          } else {
            items.push(`<li>${formatInlineMd(itemRaw)}</li>`);
          }
          i += 1;
        }
        out.push(`<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${formatInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i += 1;
        }
        out.push(`<ol>${items.join('')}</ol>`);
        continue;
      }
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(?:```|#{1,4}\s|>\s?|[-*]\s|\d+\.\s|-{3,}$|\*{3,}$)/.test(lines[i].trim())
      ) {
        para.push(formatInlineMd(lines[i]));
        i += 1;
      }
      out.push(`<p>${para.join('<br>')}</p>`);
    }
    return `<div class="viewer-md">${out.join('')}</div>`;
  }

  function updateViewerHitUi(scrollToActive = false) {
    const { totalHits, hitIndex } = state.viewer;
    $('viewer-find-count').textContent = state.viewer.findQuery.trim()
      ? (totalHits > 0 ? `${hitIndex + 1}/${totalHits}` : '0/0')
      : '';
    const body = $('viewer-body');
    body.querySelectorAll('mark.vhit.current').forEach((el) => el.classList.remove('current'));
    if (totalHits > 0) {
      const target = body.querySelector(`mark.vhit[data-hit="${hitIndex}"]`);
      if (target) {
        target.classList.add('current');
        if (scrollToActive) target.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    }
  }

  function renderViewer() {
    const v = state.viewer;
    const overlay = $('file-viewer');
    if (!v.open || !v.item) {
      if (!overlay.classList.contains('ct-viewer-closing')) {
        overlay.classList.add('hidden');
      }
      return;
    }
    overlay.classList.remove('hidden', 'ct-viewer-closing');

    const item = v.item;
    const payload = v.payload;
    const role = item.role || 'reference';
    const roleMeta = ROLE_BADGE_MAP[role] || ROLE_BADGE_MAP.reference;
    const roleBadgeEl = $('viewer-role');
    roleBadgeEl.className = `role-badge ${role}`;
    roleBadgeEl.textContent = roleMeta.text;
    roleBadgeEl.title = roleMeta.title;
    $('viewer-name').textContent = item.name;
    $('viewer-name').title = item.path;

    const metaParts = [];
    const sizeVal = payload?.size ?? item.size;
    const mtimeVal = payload?.mtimeMs ?? item.mtimeMs;
    if (Number.isFinite(sizeVal)) metaParts.push(fmtBytes(sizeVal));
    if (Number.isFinite(mtimeVal)) metaParts.push(fmtMtime(mtimeVal));
    metaParts.push(item.dir);
    $('viewer-meta').textContent = metaParts.join(' · ');
    $('viewer-meta').title = `点击复制完整路径: ${item.path}`;

    const refreshBtn = $('viewer-refresh');
    refreshBtn.classList.toggle('stale', Boolean(v.stale));
    refreshBtn.textContent = v.loading && v.payload ? '↻ 加载中' : (v.stale ? '↻ 有更新' : '↻ 刷新');
    refreshBtn.title = v.stale ? '磁盘文件已更新，点击重新加载最新内容' : '重新加载文件内容';

    $('viewer-obsidian').classList.toggle('hidden', !item.obsidian);
    $('viewer-default').disabled = !item.exists;
    $('viewer-reveal').disabled = !item.exists;
    $('viewer-copy').disabled = !item.exists || payload?.kind === 'image';

    const bannerEl = $('viewer-banner');
    const toolsEl = $('viewer-tools');
    const bodyEl = $('viewer-body');
    const prevScroll = bodyEl.scrollTop;

    if (v.loading && v.payload) return;

    const lowerQ = v.findQuery.trim().toLowerCase();
    const hitCounter = { count: 0, active: v.hitIndex };
    const res = buildPreviewBodyHtml(item, v, {
      findQuery: v.findQuery,
      hitCounter,
      truncSuffix: '；如需查看完整内容可点击右上角「外部」。',
      fallbackActionHtml: '<p class="empty-sub"><button type="button" class="mini-btn" id="viewer-fallback-default">🚀 用默认程序打开</button></p>',
    });

    if (res.kind === 'loading' || res.kind === 'empty') {
      bannerEl.classList.add('hidden');
      toolsEl.classList.add('hidden');
      bodyEl.innerHTML = res.html;
      return;
    }

    if (res.kind === 'error') {
      bannerEl.textContent = res.banner;
      bannerEl.classList.remove('hidden');
      toolsEl.classList.add('hidden');
      bodyEl.innerHTML = res.html;
      return;
    }

    if (res.kind === 'image') {
      bannerEl.classList.add('hidden');
      toolsEl.classList.add('hidden');
      bodyEl.innerHTML = res.html;
      return;
    }

    if (res.banner) {
      bannerEl.textContent = res.banner;
      bannerEl.classList.remove('hidden');
    } else {
      bannerEl.classList.add('hidden');
    }

    toolsEl.classList.remove('hidden');
    const mdBtn = $('viewer-md-toggle');
    mdBtn.classList.toggle('hidden', !res.isMd);
    mdBtn.classList.toggle('active', res.showMd);
    mdBtn.textContent = res.showMd ? '源码' : '渲染';
    mdBtn.title = res.showMd ? '切换查看 Markdown 源码' : '切换 Markdown 排版渲染';

    const wrapBtn = $('viewer-wrap-toggle');
    wrapBtn.classList.toggle('hidden', res.showMd);
    wrapBtn.classList.toggle('active', v.wrap);

    bodyEl.innerHTML = res.html;
    if (res.showMd) {
      v.totalHits = 0;
      $('viewer-find-count').textContent = '';
      bodyEl.scrollTop = prevScroll;
      return;
    }

    v.totalHits = hitCounter.count;
    if (v.hitIndex >= v.totalHits) v.hitIndex = 0;
    if (!lowerQ) bodyEl.scrollTop = prevScroll;
    updateViewerHitUi(Boolean(lowerQ));
  }

  function buildPreviewBodyHtml(item, entry, opts = {}) {
    const {
      findQuery = '',
      hitCounter = { count: 0, active: 0 },
      maxCodeLines = 4000,
      fallbackActionHtml = '',
      truncSuffix = '',
    } = opts;
    if (entry.loading && !entry.payload) {
      return { html: '<div class="empty"><p>正在读取文件内容…</p></div>', banner: '', isMd: false, showMd: false, kind: 'loading', lineCount: 0 };
    }
    if (entry.error) {
      const html = item.exists
        ? `<div class="empty"><p>当前文件无法在内置查看器中直接渲染</p>${fallbackActionHtml}</div>`
        : '<div class="empty"><p>文件已不存在或已被移动</p></div>';
      return { html, banner: entry.error, isMd: false, showMd: false, kind: 'error', lineCount: 0 };
    }
    const payload = entry.payload;
    if (!payload) {
      return { html: '', banner: '', isMd: false, showMd: false, kind: 'empty', lineCount: 0 };
    }

    if (payload.kind === 'image') {
      return {
        html: `
          <div class="viewer-image-wrap">
            <img class="viewer-img" src="${payload.dataUrl}" alt="${esc(item.name)}">
            <div class="muted mono">${esc(payload.mimeType)} · ${esc(fmtBytes(payload.size))}</div>
          </div>
        `,
        banner: '',
        isMd: false,
        showMd: false,
        kind: 'image',
        lineCount: 0,
      };
    }

    const banner = payload.truncated
      ? `文件总大小 ${fmtBytes(payload.size)}，当前预览${payload.truncatedMode === 'tail' ? '末尾 256 KB' : '前 256 KB'}${truncSuffix}`
      : '';
    const isMd = /\.md$/i.test(item.name);
    const lowerQ = findQuery.trim().toLowerCase();
    const wrap = entry.wrap !== false;
    const mdRendered = entry.mdRendered !== false;
    const showMd = isMd && mdRendered && !lowerQ;

    const text = String(payload.content || '');
    const lines = text.replace(/\r\n/g, '\n').split('\n');

    if (showMd) {
      return {
        html: renderMarkdownSafe(text),
        banner,
        isMd,
        showMd: true,
        kind: 'text',
        lineCount: lines.length,
      };
    }

    if (lines.length <= maxCodeLines) {
      const htmlLines = lines.map((line, idx) => {
        const lineHtml = escWithHits(line, lowerQ, hitCounter);
        return `<div class="vline"><span class="vln">${idx + 1}</span><span class="vlc">${lineHtml || ' '}</span></div>`;
      });
      return {
        html: `<div class="viewer-code${wrap ? ' wrap' : ''}">${htmlLines.join('')}</div>`,
        banner,
        isMd,
        showMd: false,
        kind: 'text',
        lineCount: lines.length,
      };
    }

    const plainHtml = escWithHits(text, lowerQ, hitCounter);
    return {
      html: `<pre class="viewer-plain${wrap ? ' wrap' : ''}">${plainHtml}</pre>`,
      banner,
      isMd,
      showMd: false,
      kind: 'text',
      lineCount: lines.length,
    };
  }

  function closeViewer(immediate = false) {
    if (!state.viewer.open) return;
    const isImmediate = immediate === true;
    clearTimeout(viewerCloseTimer);
    viewerCloseTimer = 0;
    state.viewer.open = false;
    state.viewer.item = null;
    state.viewer.payload = null;
    state.viewer.error = '';
    state.viewer.stale = false;
    state.viewer.findQuery = '';
    $('viewer-find').value = '';
    const overlay = $('file-viewer');
    overlay.classList.remove('ct-viewer-open');
    if (isImmediate || !canAnimate(overlay) || overlay.classList.contains('hidden')) {
      overlay.classList.remove('ct-viewer-closing');
      overlay.classList.add('hidden');
      return;
    }
    overlay.classList.add('ct-viewer-closing');
    viewerCloseTimer = setTimeout(() => {
      viewerCloseTimer = 0;
      if (state.viewer.open) return;
      overlay.classList.add('hidden');
      overlay.classList.remove('ct-viewer-closing');
    }, 145);
  }

  async function openViewer(item, resetView = true) {
    if (!item) return;
    if (!item.exists) {
      showToast('文件不存在或已被删除');
      return;
    }
    if (item.isDir) {
      runFileAction(item, 'reveal');
      return;
    }
    const v = state.viewer;
    const wasOpen = v.open;
    const isSame = wasOpen && v.item?.path === item.path;
    clearTimeout(viewerCloseTimer);
    viewerCloseTimer = 0;
    v.open = true;
    v.item = item;
    v.loading = true;
    v.error = '';
    v.stale = false;
    if (resetView || !isSame) {
      v.payload = null;
      v.mdRendered = true;
      v.findQuery = '';
      v.hitIndex = 0;
      v.totalHits = 0;
      $('viewer-find').value = '';
    }
    renderViewer();
    if (!wasOpen) {
      restartCssAnim($('file-viewer'), 'ct-viewer-open');
    }

    try {
      const res = await apiPost('/api/file-read', {
        conversationId: currentConv(),
        path: item.path,
        preview: true,
      });
      if (!state.viewer.open || state.viewer.item?.path !== item.path) return;
      state.viewer.loading = false;
      state.viewer.stale = false;
      state.viewer.payload = res;
      renderViewer();
      if (resetView || !isSame) $('viewer-body').scrollTop = 0;
    } catch (err) {
      if (!state.viewer.open || state.viewer.item?.path !== item.path) return;
      state.viewer.loading = false;
      state.viewer.error = err?.message || '读取文件失败';
      renderViewer();
    }
  }

  async function runFileAction(item, action) {
    if (!item) return;
    const conv = currentConv();
    try {
      if (action === 'view') {
        await openViewer(item, true);
        return;
      }
      if (action === 'copy-path') {
        const ok = await writeClipboard(item.path);
        showToast(ok ? `已复制路径: ${item.name}` : '复制路径失败');
        return;
      }
      if (action === 'copy-content') {
        const res = await apiPost('/api/file-read', { conversationId: conv, path: item.path });
        const ok = await writeClipboard(res.content || '');
        showToast(ok ? `已复制全文 (${fmtBytes(res.size)})` : '写入剪贴板失败');
        return;
      }
      if (action === 'reveal' || action === 'default' || action === 'obsidian') {
        await apiPost('/api/file-open', { conversationId: conv, path: item.path, mode: action });
        const label = action === 'obsidian' ? 'Obsidian' : action === 'default' ? '默认程序' : '资源管理器';
        showToast(`已在${label}中打开: ${item.name}`);
      }
    } catch (err) {
      showToast(err?.message || '操作失败');
    }
  }

  function findInlineBoxByKey(rowKey) {
    const listEl = $('files-list');
    if (!listEl || typeof listEl.querySelectorAll !== 'function') return null;
    for (const el of listEl.querySelectorAll('.inline-preview[data-key]')) {
      if (el.dataset?.key === rowKey) return el;
    }
    return null;
  }

  function closeInlinePreview(rowKey, immediate = false) {
    if (!rowKey || !state.inlineMap.has(rowKey)) return false;
    state.inlineMap.delete(rowKey);
    const box = immediate !== true ? findInlineBoxByKey(rowKey) : null;
    if (!box || !canAnimate(box)) {
      closingInlineKeys.delete(rowKey);
      renderFiles();
      return true;
    }
    const card = box.closest?.('.file-card');
    card?.classList?.remove('is-open');
    card?.querySelector?.('.file-row')?.setAttribute('aria-expanded', 'false');
    closingInlineKeys.add(rowKey);
    animateCollapse(box, () => {
      if (!closingInlineKeys.has(rowKey)) return;
      closingInlineKeys.delete(rowKey);
      renderFiles();
    }, { duration: 180, slideY: -4 });
    return true;
  }

  async function loadInlinePreview(item, rowKey, { resetView = false } = {}) {
    const prev = state.inlineMap.get(rowKey);
    const reqId = ++inlineReqSeq;
    const entry = {
      key: rowKey,
      path: item.path,
      loading: true,
      error: '',
      payload: resetView ? null : (prev?.payload || null),
      mdRendered: resetView ? true : (prev?.mdRendered ?? true),
      wrap: prev?.wrap ?? state.viewer.wrap,
      stale: false,
      reqId,
    };
    closingInlineKeys.delete(rowKey);
    if (!prev) animOpenInlineKeys.add(rowKey);
    state.inlineMap.set(rowKey, entry);
    renderFiles();

    try {
      const res = await apiPost('/api/file-read', {
        conversationId: currentConv(),
        path: item.path,
        preview: true,
      });
      const cur = state.inlineMap.get(rowKey);
      if (!cur || cur.reqId !== reqId) return;
      cur.loading = false;
      cur.stale = false;
      cur.error = '';
      cur.payload = res;
      renderFiles();
    } catch (err) {
      const cur = state.inlineMap.get(rowKey);
      if (!cur || cur.reqId !== reqId) return;
      cur.loading = false;
      cur.error = err?.message || '读取文件失败';
      renderFiles();
    }
  }

  async function toggleInlinePreview(item, rowKey) {
    if (!rowKey) return;
    if (closeInlinePreview(rowKey)) return;
    if (!item) return;
    if (!item.exists) {
      showToast('文件不存在或已被删除');
      return;
    }
    if (item.isDir) {
      await runFileAction(item, 'reveal');
      return;
    }
    await loadInlinePreview(item, rowKey, { resetView: true });
  }

  function copyPayloadOrAction(item, payload) {
    if (!item) return;
    if (payload?.kind === 'text' && !payload.truncated) {
      writeClipboard(payload.content || '').then((ok) => {
        showToast(ok ? `已复制全文 (${fmtBytes(payload.size)})` : '写入剪贴板失败');
      });
      return;
    }
    runFileAction(item, payload?.truncated ? 'copy-path' : 'copy-content');
  }

  function handleMarkdownBodyLink(e) {
    const wiki = e.target.closest('a.md-wiki-link[data-wiki]');
    if (wiki) {
      e.preventDefault();
      const targetName = String(wiki.getAttribute('data-wiki') || '').trim().split('#')[0].toLowerCase();
      if (!targetName) return true;
      const match = state.files.find((f) => {
        if (f.isDir) return false;
        const lower = f.name.toLowerCase();
        return lower === targetName || lower === `${targetName}.md`;
      });
      if (match) {
        openViewer(match, true);
      } else {
        showToast(`未在当前会话文件中找到: ${targetName}`);
      }
      return true;
    }
    const link = e.target.closest('a.md-file-link[data-file-href]');
    if (!link) return false;
    e.preventDefault();
    const rawHref = link.getAttribute('data-file-href') || '';
    const cleaned = decodeURIComponent(rawHref.replace(/^file:\/\/\/?/i, ''))
      .split('#')[0]
      .replace(/:\d+(?::\d+)?$/, '')
      .replace(/^[\\/]+([A-Za-z]:)/, '$1');
    const lowerTarget = cleaned.replace(/\//g, '\\').toLowerCase();
    const match = state.files.find((f) => f.path.toLowerCase() === lowerTarget);
    if (match) {
      openViewer(match, true);
    } else {
      showToast('目标文件未在当前会话列表或无法直接跳转');
    }
    return true;
  }

  function handleInlineToolbarAction(act, rowKey, item) {
    const entry = state.inlineMap.get(rowKey);
    if (act === 'close') {
      closeInlinePreview(rowKey);
      return;
    }
    if (!item) return;
    if (act === 'default') {
      runFileAction(item, 'default');
      return;
    }
    if (act === 'fullscreen') {
      openViewer(item, true);
      return;
    }
    if (!entry) return;
    if (act === 'md-toggle') {
      entry.mdRendered = entry.mdRendered === false;
      renderFiles();
      return;
    }
    if (act === 'wrap') {
      entry.wrap = entry.wrap === false;
      savePref(WRAP_STORAGE_KEY, entry.wrap ? '1' : '0');
      renderFiles();
      return;
    }
    if (act === 'refresh') {
      loadInlinePreview(item, rowKey, { resetView: false });
      return;
    }
    if (act === 'copy') {
      copyPayloadOrAction(item, entry.payload);
    }
  }

  function cancelCtxAutoClose() {
    clearTimeout(ctxLeaveTimer);
    ctxLeaveTimer = 0;
  }

  function scheduleCtxAutoClose(delayMs = 180) {
    if (ctxLeaveTimer) return;
    ctxLeaveTimer = setTimeout(() => {
      ctxLeaveTimer = 0;
      const menu = $('ctx-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.classList.contains('ct-menu-closing')) {
        closeCtxMenu();
      }
    }, delayMs);
  }

  function closeCtxMenu(immediate = false) {
    const isImmediate = immediate === true;
    const menu = $('ctx-menu');
    cancelCtxAutoClose();
    clearTimeout(ctxCloseTimer);
    ctxCloseTimer = 0;
    document.querySelectorAll('.ctx-active').forEach((el) => el.classList.remove('ctx-active'));
    state.ctxTarget = null;
    state.ctxRowKey = '';
    if (menu.classList.contains('hidden')) {
      menu.classList.remove('ct-menu-open', 'ct-menu-closing');
      return;
    }
    menu.classList.remove('ct-menu-open');
    if (isImmediate || !canAnimate(menu)) {
      menu.classList.remove('ct-menu-closing');
      menu.classList.add('hidden');
      return;
    }
    menu.classList.add('ct-menu-closing');
    ctxCloseTimer = setTimeout(() => {
      ctxCloseTimer = 0;
      menu.classList.add('hidden');
      menu.classList.remove('ct-menu-closing');
    }, 115);
  }

  function openCtxMenu(item, x, y, cardEl = null, rowKey = '') {
    closeCtxMenu(true);
    state.ctxTarget = item;
    state.ctxRowKey = rowKey || '';
    if (cardEl) cardEl.classList.add('ctx-active');
    const menu = $('ctx-menu');
    const setBtn = (action, enabled, visible = true) => {
      const btn = menu.querySelector(`[data-action="${action}"]`);
      if (!btn) return;
      btn.classList.toggle('hidden', !visible);
      btn.disabled = !enabled;
    };

    const inlineBtn = menu.querySelector('[data-action="inline"]');
    if (inlineBtn) {
      const isOpen = Boolean(rowKey && state.inlineMap.has(rowKey));
      inlineBtn.textContent = isOpen ? '▲ 收起内联预览' : '📄 展开内联预览';
      inlineBtn.classList.toggle('hidden', Boolean(item.isDir));
      inlineBtn.disabled = !isOpen && (!item.exists || item.isDir);
    }
    setBtn('view', item.exists && !item.isDir, !item.isDir);
    setBtn('reveal', item.exists, true);
    setBtn('obsidian', Boolean(item.obsidian && item.exists), Boolean(item.obsidian));
    setBtn('default', item.exists, true);
    setBtn('copy-content', item.exists && !item.isDir, !item.isDir);
    setBtn('copy-path', true, true);

    const pill = $('ctx-hover-pill');
    if (pill) pill.style.opacity = '0';

    menu.classList.remove('hidden', 'ct-menu-closing', 'ct-menu-open');
    const rect = menu.getBoundingClientRect();
    const maxX = Math.max(6, window.innerWidth - rect.width - 6);
    const maxY = Math.max(6, window.innerHeight - rect.height - 6);
    const finalX = Math.min(x, maxX);
    const finalY = Math.min(y, maxY);
    menu.style.left = `${finalX}px`;
    menu.style.top = `${finalY}px`;
    const originX = finalX < x - 4 ? 'right' : 'left';
    const originY = finalY < y - 4 ? 'bottom' : 'top';
    menu.style.transformOrigin = `${originY} ${originX}`;
    restartCssAnim(menu, 'ct-menu-open');
    if (!prefersReducedMotion() && typeof menu.querySelectorAll === 'function') {
      const visibleItems = menu.querySelectorAll('.ctx-item:not(.hidden)');
      visibleItems.forEach((btn, idx) => {
        if (!canAnimate(btn)) return;
        stopActiveAnim(btn);
        const anim = btn.animate(
          [
            { opacity: 0, transform: 'translateX(-10px) translateY(-4px) scale(0.95)' },
            { offset: 0.72, opacity: 1, transform: 'translateX(1.5px) translateY(0) scale(1.01)' },
            { opacity: 1, transform: 'translateX(0) translateY(0) scale(1)' },
          ],
          {
            duration: 270,
            delay: 35 + idx * 55,
            easing: CT_SPRING,
            fill: 'backwards',
          },
        );
        const cleanup = () => { try { anim.cancel(); } catch {} };
        if (anim?.finished?.then) anim.finished.then(cleanup, cleanup);
      });
    }
  }

  $('ctx-menu')?.addEventListener('pointerenter', () => {
    cancelCtxAutoClose();
  });

  $('ctx-menu')?.addEventListener('pointermove', (e) => {
    cancelCtxAutoClose();
    if (prefersReducedMotion()) return;
    const item = e.target?.closest?.('.ctx-item');
    const pill = $('ctx-hover-pill');
    if (!item || !pill || item.disabled) return;
    pill.style.opacity = '1';
    pill.style.height = `${item.offsetHeight}px`;
    pill.style.transform = `translateY(${item.offsetTop}px)`;
  });

  $('ctx-menu')?.addEventListener('pointerleave', () => {
    const pill = $('ctx-hover-pill');
    if (pill) pill.style.opacity = '0';
    scheduleCtxAutoClose(180);
  });

  $('files-list').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.file-row');
    if (!row) return;
    e.preventDefault();
    const card = row.closest('.file-card');
    const rowKey = card?.dataset.key || '';
    const item = findFileItem(card?.dataset.path || '');
    if (item) openCtxMenu(item, e.clientX, e.clientY, card || row, rowKey);
  });

  $('files-list').addEventListener('click', (e) => {
    const groupBtn = e.target.closest('.group-header[data-turn]');
    if (groupBtn) {
      const turnNum = Number(groupBtn.dataset.turn);
      const currentlyExpanded = groupBtn.getAttribute('aria-expanded') === 'true';
      animateGroupToggle({
        headBtn: groupBtn,
        bodyClass: 'group-body',
        turnNum,
        foldMap: state.turnFoldMap,
        storageKey: FOLD_STORAGE_KEY,
        collapsed: currentlyExpanded,
        openSet: animOpenFileTurns,
        closingSet: closingFileTurns,
        renderFn: () => renderFiles(),
        includePadding: false,
      });
      return;
    }

    const actBtn = e.target.closest('[data-inline-act]');
    if (actBtn) {
      const box = actBtn.closest('.inline-preview');
      const rowKey = box?.dataset.key || '';
      const item = findFileItem(box?.dataset.path || '');
      handleInlineToolbarAction(actBtn.dataset.inlineAct, rowKey, item);
      return;
    }

    if (e.target.closest('.inline-preview')) {
      handleMarkdownBodyLink(e);
      return;
    }

    const row = e.target.closest('.file-row');
    if (!row) return;
    const card = row.closest('.file-card');
    const rowKey = card?.dataset.key || '';
    const item = findFileItem(card?.dataset.path || '');
    toggleInlinePreview(item, rowKey);
  });

  $('files-list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.file-row');
    if (!row || e.target.closest('.inline-preview')) return;
    e.preventDefault();
    const card = row.closest('.file-card');
    const rowKey = card?.dataset.key || '';
    const item = findFileItem(card?.dataset.path || '');
    toggleInlinePreview(item, rowKey);
  });

  $('ctx-menu').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    const item = state.ctxTarget;
    const rowKey = state.ctxRowKey;
    const action = btn.dataset.action;
    closeCtxMenu();
    if (action === 'inline') {
      toggleInlinePreview(item, rowKey);
      return;
    }
    runFileAction(item, action);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#ctx-menu')) closeCtxMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('ctx-menu').classList.contains('hidden')) {
        closeCtxMenu();
      } else if (state.viewer.open) {
        closeViewer();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && state.viewer.open && state.viewer.payload?.kind === 'text') {
      e.preventDefault();
      $('viewer-find').focus();
      $('viewer-find').select();
    }
  });

  $('viewer-close').addEventListener('click', () => closeViewer(false));
  $('viewer-refresh').addEventListener('click', () => {
    if (state.viewer.item) openViewer(state.viewer.item, false);
  });
  $('viewer-obsidian').addEventListener('click', () => runFileAction(state.viewer.item, 'obsidian'));
  $('viewer-default').addEventListener('click', () => runFileAction(state.viewer.item, 'default'));
  $('viewer-reveal').addEventListener('click', () => runFileAction(state.viewer.item, 'reveal'));
  $('viewer-copy').addEventListener('click', () => {
    copyPayloadOrAction(state.viewer.item, state.viewer.payload);
  });

  const stepViewerHit = (delta) => {
    if (!state.viewer.totalHits) return;
    state.viewer.hitIndex = (state.viewer.hitIndex + delta + state.viewer.totalHits) % state.viewer.totalHits;
    updateViewerHitUi(true);
  };

  $('viewer-find').addEventListener('input', (e) => {
    state.viewer.findQuery = e.target.value;
    state.viewer.hitIndex = 0;
    renderViewer();
  });
  $('viewer-find').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepViewerHit(e.shiftKey ? -1 : 1);
    }
  });
  $('viewer-prev').addEventListener('click', () => stepViewerHit(-1));
  $('viewer-next').addEventListener('click', () => stepViewerHit(1));

  $('viewer-md-toggle').addEventListener('click', () => {
    state.viewer.mdRendered = !state.viewer.mdRendered;
    if (state.viewer.mdRendered && state.viewer.findQuery) {
      state.viewer.findQuery = '';
      $('viewer-find').value = '';
    }
    renderViewer();
  });
  $('viewer-wrap-toggle').addEventListener('click', () => {
    state.viewer.wrap = !state.viewer.wrap;
    savePref(WRAP_STORAGE_KEY, state.viewer.wrap ? '1' : '0');
    renderViewer();
  });
  $('viewer-meta').addEventListener('click', () => {
    if (state.viewer.item) runFileAction(state.viewer.item, 'copy-path');
  });

  $('viewer-body').addEventListener('click', (e) => {
    if (e.target.closest('#viewer-fallback-default')) {
      runFileAction(state.viewer.item, 'default');
      return;
    }
    handleMarkdownBodyLink(e);
  });

  $('files-search').addEventListener('input', (e) => {
    state.fileQuery = e.target.value;
    renderFiles();
  });

  $('btn-ext-filter')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (extMenuOpen) closeExtMenu();
    else openExtMenu();
  });

  $('btn-ext-clear-inline')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.fileExts.size === 0) return;
    state.fileExts.clear();
    updateExtFilterButton();
    renderFiles({ stagger: true });
  });

  const rolePillButtons = Array.from(document.querySelectorAll('.filter-pill[data-role]'));
  rolePillButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.fileRole = btn.dataset.role || 'all';
      rolePillButtons.forEach((b) => b.classList.remove('active', 'is-pulsing'));
      btn.classList.add('active');
      void btn.offsetWidth;
      btn.classList.add('is-pulsing');
      syncFilterPillsSlider();
      savePref(ROLE_STORAGE_KEY, state.fileRole);
      renderFiles({ stagger: true });
    });
  });

  $('files-kind').value = state.fileKind;
  $('files-kind').addEventListener('change', (e) => {
    const val = e.target.value;
    state.fileKind = VALID_KINDS.has(val) ? val : 'all';
    savePref(KIND_STORAGE_KEY, state.fileKind);
    syncCustomSelect($('files-kind'));
    renderFiles({ stagger: true });
  });

  $('files-sort').value = state.fileSort;
  $('files-sort').addEventListener('change', (e) => {
    state.fileSort = e.target.value === 'step' ? 'step' : 'mtime';
    savePref(SORT_STORAGE_KEY, state.fileSort);
    syncCustomSelect($('files-sort'));
    renderFiles({ stagger: true });
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.fileView = btn.dataset.view === 'flat' ? 'flat' : 'grouped';
      savePref(VIEW_STORAGE_KEY, state.fileView);
      renderFiles({ stagger: true });
    });
  });

  function animateGroupToggle({ headBtn, bodyClass, turnNum, foldMap, storageKey, collapsed, openSet, closingSet, renderFn, includePadding }) {
    foldMap[turnFoldKey(turnNum)] = collapsed;
    savePref(storageKey, JSON.stringify(foldMap));
    if (!collapsed) {
      closingSet.delete(turnNum);
      openSet.add(turnNum);
      renderFn();
      return;
    }
    const body = headBtn?.nextElementSibling;
    if (!body || !body.classList?.contains(bodyClass) || !canAnimate(body)) {
      closingSet.delete(turnNum);
      renderFn();
      return;
    }
    headBtn.setAttribute('aria-expanded', 'false');
    closingSet.add(turnNum);
    animateCollapse(body, () => {
      if (!closingSet.has(turnNum)) return;
      closingSet.delete(turnNum);
      if (closingSet.size === 0) renderFn();
    }, { duration: 190, slideY: -4, includePadding });
  }

  function setGroupFoldAll({ listEl, headSelector, bodyClass, turnsList, foldMap, storageKey, collapsed, respectSearch, openSet, closingSet, renderFn, includePadding }) {
    if (!collapsed) {
      closingSet.clear();
      for (let i = 0; i < turnsList.length; i += 1) {
        const g = turnsList[i];
        if (isTurnCollapsed(g.turnNum, i, foldMap, respectSearch)) {
          openSet.add(g.turnNum);
        }
        foldMap[turnFoldKey(g.turnNum)] = false;
      }
      savePref(storageKey, JSON.stringify(foldMap));
      renderFn();
      return;
    }

    for (const g of turnsList) {
      foldMap[turnFoldKey(g.turnNum)] = true;
    }
    savePref(storageKey, JSON.stringify(foldMap));
    openSet.clear();

    const targets = [];
    if (listEl && typeof listEl.querySelectorAll === 'function') {
      listEl.querySelectorAll(headSelector).forEach((btn) => {
        const body = btn.nextElementSibling;
        const turnNum = Number(btn.dataset.turn ?? btn.dataset.mturn);
        if (body && body.classList?.contains(bodyClass) && canAnimate(body)) {
          targets.push({ btn, body, turnNum });
        }
      });
    }
    if (!targets.length) {
      closingSet.clear();
      renderFn();
      return;
    }
    for (const { btn, body, turnNum } of targets) {
      btn.setAttribute('aria-expanded', 'false');
      closingSet.add(turnNum);
      animateCollapse(body, () => {
        if (!closingSet.has(turnNum)) return;
        closingSet.delete(turnNum);
        if (closingSet.size === 0) renderFn();
      }, { duration: 185, slideY: -4, includePadding });
    }
  }

  $('btn-expand-all').addEventListener('click', () => {
    setGroupFoldAll({
      listEl: $('files-list'),
      headSelector: '.group-header[data-turn]',
      bodyClass: 'group-body',
      turnsList: state.turns,
      foldMap: state.turnFoldMap,
      storageKey: FOLD_STORAGE_KEY,
      collapsed: false,
      respectSearch: true,
      openSet: animOpenFileTurns,
      closingSet: closingFileTurns,
      renderFn: () => renderFiles(),
      includePadding: false,
    });
  });
  $('btn-collapse-all').addEventListener('click', () => {
    setGroupFoldAll({
      listEl: $('files-list'),
      headSelector: '.group-header[data-turn]',
      bodyClass: 'group-body',
      turnsList: state.turns,
      foldMap: state.turnFoldMap,
      storageKey: FOLD_STORAGE_KEY,
      collapsed: true,
      respectSearch: true,
      openSet: animOpenFileTurns,
      closingSet: closingFileTurns,
      renderFn: () => renderFiles(),
      includePadding: false,
    });
  });

  document.querySelectorAll('[data-mview]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.monitorView = btn.dataset.mview === 'flat' ? 'flat' : 'grouped';
      savePref(MONITOR_VIEW_KEY, state.monitorView);
      if (state.telemetry) renderMonitorTurns(state.telemetry);
    });
  });

  $('btn-monitor-expand').addEventListener('click', () => {
    setGroupFoldAll({
      listEl: $('turns-list'),
      headSelector: '.turn-head[data-mturn]',
      bodyClass: 'turn-body',
      turnsList: state.telemetry?.turns || [],
      foldMap: state.monitorFoldMap,
      storageKey: MONITOR_FOLD_KEY,
      collapsed: false,
      respectSearch: false,
      openSet: animOpenMonitorTurns,
      closingSet: closingMonitorTurns,
      renderFn: () => { if (state.telemetry) renderMonitorTurns(state.telemetry); },
      includePadding: true,
    });
  });
  $('btn-monitor-collapse').addEventListener('click', () => {
    setGroupFoldAll({
      listEl: $('turns-list'),
      headSelector: '.turn-head[data-mturn]',
      bodyClass: 'turn-body',
      turnsList: state.telemetry?.turns || [],
      foldMap: state.monitorFoldMap,
      storageKey: MONITOR_FOLD_KEY,
      collapsed: true,
      respectSearch: false,
      openSet: animOpenMonitorTurns,
      closingSet: closingMonitorTurns,
      renderFn: () => { if (state.telemetry) renderMonitorTurns(state.telemetry); },
      includePadding: true,
    });
  });

  $('turns-list').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-issue-copy]');
    if (copyBtn) {
      e.stopPropagation();
      const iss = state.issueById.get(copyBtn.dataset.issueCopy || '');
      const text = buildIssueCopyText(iss);
      if (text) {
        const ok = await writeClipboard(text);
        showToast(ok ? '已复制该条异常诊断到剪贴板' : '复制失败，请手动选中复制', { warn: !ok });
      }
      return;
    }
    const headBtn = e.target.closest('.turn-head[data-mturn]');
    if (!headBtn) return;
    const turnNum = Number(headBtn.dataset.mturn);
    const currentlyExpanded = headBtn.getAttribute('aria-expanded') === 'true';
    animateGroupToggle({
      headBtn,
      bodyClass: 'turn-body',
      turnNum,
      foldMap: state.monitorFoldMap,
      storageKey: MONITOR_FOLD_KEY,
      collapsed: currentlyExpanded,
      openSet: animOpenMonitorTurns,
      closingSet: closingMonitorTurns,
      renderFn: () => { if (state.telemetry) renderMonitorTurns(state.telemetry); },
      includePadding: true,
    });
  });

  // ---------- Runtime & active tools bar ----------
  function buildRuntimeSig(rt) {
    if (!rt) return '';
    const mcps = (rt.mcpServers || []).map((m) => `${m.name}:${m.status}:${m.alive}:${m.callCount}:${m.inActiveTurn}`).join('|');
    const plugins = (rt.plugins || []).map((p) => `${p.name}:${p.enabled}:${(p.sidecars || []).map((s) => `${s.id}=${s.alive}`).join(',')}`).join('|');
    const skills = (rt.skills || []).map((s) => `${s.name}:${s.usedInSession}:${s.inActiveTurn}:${s.callCount}`).join('|');
    const subs = (rt.usedSubagents || []).map((u) => `${u.key}:${u.count}:${u.inActiveTurn}`).join('|');
    return `${Boolean(rt.isTurnActive)}#${mcps}#${plugins}#${skills}#${subs}#${state.runtimeOpen}`;
  }

  function renderMcpPill(m) {
    const isAlive = Boolean(m.alive);
    const isReg = Boolean(m.registered);
    const liveCls = m.inActiveTurn ? ' is-live' : '';
    const stateCls = isAlive || isReg ? ' alive' : ' off';
    const usedCls = m.usedInSession ? ' is-used' : '';
    const statusLabel = isAlive
      ? `进程存活${m.pids?.length ? ` (PID ${m.pids.join(',')})` : ''}`
      : (isReg ? '已挂载未见独立子进程' : (m.disabled ? '已禁用' : '未运行'));
    const toolListText = m.tools?.length ? `工具: ${m.tools.join(', ')}` : '无本地 schema';
    const callText = m.callCount > 0 ? ` · 本会话 ${m.callCount} 次` : '';
    const title = `MCP ${m.name} (${m.source})\n状态: ${statusLabel}\n${toolListText}${callText}`;
    const cntHtml = m.callCount > 0 ? `<span class="rt-cnt">×${m.callCount}</span>` : '';
    return `<span class="rt-pill kind-mcp${stateCls}${usedCls}${liveCls}" title="${esc(title)}"><span class="rt-dot" aria-hidden="true"></span><span>MCP:${esc(m.name)}</span>${cntHtml}</span>`;
  }

  function renderRuntimeToolsBar() {
    const summaryEl = $('runtime-summary');
    const drawerEl = $('runtime-drawer');
    const toggleBtn = $('btn-runtime-expand');
    if (!summaryEl || !drawerEl) return;

    const rt = state.runtimeTools;
    if (!rt) return;

    const sig = buildRuntimeSig(rt);
    if (sig === state.lastRuntimeSig) return;
    state.lastRuntimeSig = sig;

    const mcps = rt.mcpServers || [];
    const activeMcps = mcps.filter((m) => m.alive || m.registered || m.usedInSession);
    const stoppedMcpCount = mcps.length - activeMcps.length;

    const liveSidecars = [];
    for (const p of rt.plugins || []) {
      for (const s of p.sidecars || []) {
        if (s.alive) liveSidecars.push({ ...s, pluginName: p.displayName || p.name });
      }
    }

    const allSkills = rt.skills || [];
    const usedSkills = allSkills.filter((s) => s.usedInSession);
    const totalSkills = allSkills.length;

    const subagents = [...(rt.usedSubagents || [])]
      .sort((a, b) => Number(b.inActiveTurn) - Number(a.inActiveTurn) || b.count - a.count);

    const enabledPluginCount = (rt.plugins || []).filter((p) => p.enabled).length;
    const subCallTotal = subagents.reduce((s, u) => s + (u.count || 0), 0);
    const activeTurnMcp = activeMcps.some((m) => m.inActiveTurn);
    const activeTurnSkill = usedSkills.some((sk) => sk.inActiveTurn);
    const activeTurnSub = subagents.some((u) => u.inActiveTurn);

    const summaryChips = [
      `<span class="rt-sum-chip${activeMcps.length > 0 ? ' is-active' : ''}" title="存活/挂载 MCP ${activeMcps.length} 个（共配置 ${mcps.length} 个）${activeTurnMcp ? ' · 本轮活跃中' : ''}">MCP ${activeMcps.length}/${mcps.length}</span>`,
      `<span class="rt-sum-chip${liveSidecars.length > 0 ? ' is-active' : ''}" title="已启用插件 ${enabledPluginCount} 个 · 运行中 Sidecar ${liveSidecars.length} 个">插件 ${enabledPluginCount}</span>`,
      `<span class="rt-sum-chip${usedSkills.length > 0 || activeTurnSkill ? ' is-active' : ''}" title="本会话激活 Skills ${usedSkills.length} 个 / 本地共 ${totalSkills} 个">Skills ${usedSkills.length}/${totalSkills}</span>`,
    ];
    if (subagents.length > 0) {
      summaryChips.push(
        `<span class="rt-sum-chip${activeTurnSub ? ' is-active' : ''}" title="本会话调用过 ${subagents.length} 类子代理共 ${subCallTotal} 次">子代理 ×${subCallTotal}</span>`,
      );
    }

    summaryEl.className = 'rt-summary-line';
    summaryEl.innerHTML = summaryChips.join('');

    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(state.runtimeOpen));
      const txtEl = toggleBtn.querySelector('.rt-toggle-txt');
      if (txtEl) txtEl.textContent = state.runtimeOpen ? '收起' : '详情';
    }

    if (drawerEl.dataset?.animClosing === '1') {
      return;
    }

    if (!state.runtimeOpen) {
      drawerEl.classList.add('hidden');
      drawerEl.innerHTML = '';
      return;
    }

    const mcpSection = mcps.length
      ? mcps.map(renderMcpPill).join('')
      : '<span class="rt-pill off">未配置 MCP 服务</span>';

    const pluginPills = (rt.plugins || []).map((p) => {
      const hasLiveSidecar = (p.sidecars || []).some((s) => s.alive);
      const cls = !p.enabled ? ' off' : ' alive';
      const note = !p.enabled ? '已禁用' : (hasLiveSidecar ? 'Sidecar 存活' : (p.hasHooks ? 'Hooks 启用' : '已启用'));
      return `<span class="rt-pill kind-plugin${cls}" title="${esc(p.name)}${p.version ? ` v${esc(p.version)}` : ''} · ${note}"><span class="rt-dot"></span><span>${esc(p.displayName || p.name)}</span><span class="rt-cnt">${esc(note)}</span></span>`;
    }).join('') || '<span class="rt-pill off">无插件</span>';

    const subagentPills = subagents.length
      ? subagents.map((sub) => {
          const liveCls = sub.inActiveTurn ? ' is-live' : '';
          return `<span class="rt-pill kind-subagent is-used${liveCls}" title="${esc(sub.details?.join(', ') || sub.label)}"><span class="rt-dot"></span><span>${esc(sub.label)}</span><span class="rt-cnt">×${sub.count}</span></span>`;
        }).join('')
      : '<span class="rt-pill off">当前会话尚未调用子代理</span>';

    const skillPills = allSkills.length
      ? allSkills.map((sk) => {
          const cls = sk.usedInSession ? ` is-used${sk.inActiveTurn ? ' is-live' : ''}` : ' off';
          const srcLabel = sk.source === 'builtin' ? '内置' : (sk.source === 'global' ? '全局' : sk.source.replace('plugin:', '插件:'));
          const cntHtml = sk.callCount > 0 ? `<span class="rt-cnt">×${sk.callCount}</span>` : `<span class="rt-cnt">${esc(srcLabel)}</span>`;
          const tip = `${sk.name} [${srcLabel}]${sk.usedInSession ? ` · 本会话已读取 ${sk.callCount} 次` : ' · 本地已挂载，本轮未触发'}${sk.description ? `\n${sk.description}` : ''}`;
          return `<span class="rt-pill kind-skill${cls}" title="${esc(tip)}"><span class="rt-dot"></span><span>${esc(sk.name)}</span>${cntHtml}</span>`;
        }).join('')
      : '<span class="rt-pill off">无可用 Skills</span>';

    drawerEl.classList.remove('hidden');
    drawerEl.innerHTML = `
      <div class="rt-sec">
        <div class="rt-sec-title"><span>MCP 服务 (进程 / 挂载检测)</span><span class="mono muted">${activeMcps.length}/${mcps.length}</span></div>
        <div class="rt-pills">${mcpSection}</div>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-title"><span>插件与 Sidecar</span><span class="mono muted">${(rt.plugins || []).filter((p) => p.enabled).length}/${(rt.plugins || []).length}</span></div>
        <div class="rt-pills">${pluginPills}</div>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-title"><span>子代理 (Subagents)</span><span class="mono muted">${subagents.length}</span></div>
        <div class="rt-pills">${subagentPills}</div>
      </div>
      <div class="rt-sec">
        <div class="rt-sec-title"><span>Skills 技能 (已激活优先 · 含未触发清单)</span><span class="mono muted">${usedSkills.length}/${totalSkills}</span></div>
        <div class="rt-pills">${skillPills}</div>
      </div>
    `;
  }

  $('btn-runtime-expand')?.addEventListener('click', () => {
    const drawerEl = $('runtime-drawer');
    const toggleBtn = $('btn-runtime-expand');
    state.runtimeOpen = !state.runtimeOpen;
    state.lastRuntimeSig = '';
    if (state.runtimeOpen) {
      renderRuntimeToolsBar();
      animateCaretOpen(toggleBtn, 0);
      animateOpen(drawerEl, { duration: 300, slideY: -6 });
      staggerPopAndRoll(drawerEl, '.rt-sec');
      const conv = currentConv();
      const rq = new URLSearchParams({ force: '1' });
      if (conv) rq.set('conversationId', conv);
      apiGet(`/api/runtime-tools?${rq}`).then((rt) => {
        if (rt) {
          state.runtimeTools = rt;
          state.lastRuntimePoll = Date.now();
          renderRuntimeToolsBar();
        }
      }).catch(() => {});
      return;
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'false');
      const txtEl = toggleBtn.querySelector('.rt-toggle-txt');
      if (txtEl) txtEl.textContent = '详情';
    }
    animateCollapse(drawerEl, () => {
      if (!state.runtimeOpen) renderRuntimeToolsBar();
    }, { duration: 180, slideY: -4 });
  });

  // ---------- Unified polling ----------
  async function poll() {
    try {
      const conv = currentConv();
      if (conv !== state.conv) {
        state.conv = conv;
        state.telemetryEtag = '';
        state.telemetry = null;
        state.filesEtag = '';
        state.files = [];
        state.turns = [];
        state.lastRuntimePoll = 0;
        state.lastRuntimeSig = '';
        state.ctxBreakdown = null;
        state.ctxBreakdownConv = '';
        state.ctxBreakdownStepKey = '';
        state.lastCtxBreakdownPoll = 0;
        state.lastStallAlertKey = '';
        state.lastHaltAlertKey = '';
        state.hasPolledConvOnce = false;
        state.issueHistoryOpen = false;
        state.openIssueDebugIds.clear();
        state.issueById.clear();
        clearStallFlash();
        state.inlineMap.clear();
        state.fileExts.clear();
        closeExtMenu();
        updateExtFilterButton();
        animOpenMonitorTurns.clear();
        animOpenFileTurns.clear();
        animOpenInlineKeys.clear();
        closingMonitorTurns.clear();
        closingFileTurns.clear();
        closingInlineKeys.clear();
        closeViewer(true);
      }

      const tq = new URLSearchParams({ etag: state.telemetryEtag });
      const fq = new URLSearchParams({ etag: state.filesEtag });
      if (conv) {
        tq.set('conversationId', conv);
        fq.set('conversationId', conv);
      }

      const [tRes, fRes] = await Promise.all([
        apiGet(`/api/telemetry?${tq}`),
        apiGet(`/api/files?${fq}`),
      ]);

      state.lastOk = Date.now();
      if (!tRes.unchanged) {
        state.telemetryEtag = tRes.etag || '';
        state.telemetry = tRes;
        renderMonitor(true);
      } else {
        updateStatusPill();
      }
      state.hasPolledConvOnce = true;

      const nowMs = Date.now();
      if (!state.lastQuotaPoll || nowMs - state.lastQuotaPoll >= QUOTA_POLL_MS) {
        state.lastQuotaPoll = nowMs;
        void refreshQuota({ force: false });
      }
      if (conv) {
        const stepKey = `${state.telemetry?.summary?.plannerSteps ?? 0}:${state.telemetry?.summary?.totalSteps ?? 0}`;
        const needBd = state.ctxBreakdownConv !== conv ||
          (stepKey !== state.ctxBreakdownStepKey && nowMs - state.lastCtxBreakdownPoll >= CTX_BD_THROTTLE_MS);
        if (needBd) {
          state.lastCtxBreakdownPoll = nowMs;
          void refreshContextBreakdown(conv, stepKey, { force: false });
        }
      }
      if (!tRes.unchanged || !state.runtimeTools || nowMs - state.lastRuntimePoll >= 3500) {
        state.lastRuntimePoll = nowMs;
        const rq = new URLSearchParams();
        if (conv) rq.set('conversationId', conv);
        apiGet(`/api/runtime-tools?${rq}`).then((rt) => {
          if (rt) {
            state.runtimeTools = rt;
            renderRuntimeToolsBar();
          }
        }).catch(() => {});
      }

      if (!fRes.unchanged) {
        state.filesEtag = fRes.etag || '';
        state.files = Array.isArray(fRes.files) ? fRes.files : [];
        state.turns = Array.isArray(fRes.turns) ? fRes.turns : [];
        for (const entry of state.inlineMap.values()) {
          const fresh = findFileItem(entry.path);
          if (fresh && entry.payload && !entry.loading &&
              (fresh.mtimeMs !== entry.payload.mtimeMs || fresh.size !== entry.payload.size)) {
            entry.stale = true;
          }
        }
        renderFiles({ fromPoll: true });
        if (state.viewer.open && state.viewer.item) {
          const fresh = findFileItem(state.viewer.item.path);
          if (fresh) {
            state.viewer.item = fresh;
            if (state.viewer.payload && !state.viewer.loading &&
                (fresh.mtimeMs !== state.viewer.payload.mtimeMs || fresh.size !== state.viewer.payload.size)) {
              state.viewer.stale = true;
              renderViewer();
            }
          }
        }
      }
    } catch (err) {
      console.warn(err);
      updateStatusPill();
    } finally {
      setTimeout(poll, POLL_MS);
    }
  }

  document.addEventListener('pointermove', (e) => {
    if (openDropdownRec) {
      const tRect = openDropdownRec.trigger.getBoundingClientRect();
      const mRect = openDropdownRec.menu.getBoundingClientRect();
      const pad = 16;
      const inTrigger =
        e.clientX >= tRect.left - pad &&
        e.clientX <= tRect.right + pad &&
        e.clientY >= tRect.top - pad &&
        e.clientY <= tRect.bottom + pad;
      const inMenu =
        e.clientX >= mRect.left - pad &&
        e.clientX <= mRect.right + pad &&
        e.clientY >= mRect.top - pad &&
        e.clientY <= mRect.bottom + pad;
      if (inTrigger || inMenu) cancelDdAutoClose();
      else scheduleDdAutoClose(180);
    }
    if (extMenuOpen) {
      const btnEl = $('btn-ext-filter');
      const pad = 16;
      const inBtn = btnEl ? (() => {
        const bRect = btnEl.getBoundingClientRect();
        return e.clientX >= bRect.left - pad && e.clientX <= bRect.right + pad && e.clientY >= bRect.top - pad && e.clientY <= bRect.bottom + pad;
      })() : false;
      const mRect = extMenuEl.getBoundingClientRect();
      const inMenu = e.clientX >= mRect.left - pad && e.clientX <= mRect.right + pad && e.clientY >= mRect.top - pad && e.clientY <= mRect.bottom + pad;
      if (inBtn || inMenu) cancelExtAutoClose();
      else scheduleExtAutoClose(220);
    }
    const ctxMenu = $('ctx-menu');
    if (ctxMenu && !ctxMenu.classList.contains('hidden') && !ctxMenu.classList.contains('ct-menu-closing')) {
      const mRect = ctxMenu.getBoundingClientRect();
      const margin = 20;
      const inBounds =
        e.clientX >= mRect.left - margin &&
        e.clientX <= mRect.right + margin &&
        e.clientY >= mRect.top - margin &&
        e.clientY <= mRect.bottom + margin;
      if (inBounds) cancelCtxAutoClose();
      else scheduleCtxAutoClose(180);
    }
    if (prefersReducedMotion()) return;
    const card = e.target?.closest?.('.card, .runtime-bar');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    card.style.setProperty('--my', `${e.clientY - rect.top}px`);
  });

  document.addEventListener('click', (e) => {
    if (openDropdownRec && !openDropdownRec.wrapper.contains(e.target) && !openDropdownRec.menu.contains(e.target)) {
      closeActiveDropdown();
    }
    if (extMenuOpen && !$('btn-ext-filter')?.contains(e.target) && !extMenuEl.contains(e.target)) {
      closeExtMenu();
    }
    const updModal = $('update-modal');
    if (updModal && !updModal.classList.contains('hidden') && e.target === updModal) {
      closeUpdateModal();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (openDropdownRec) closeActiveDropdown();
      if (extMenuOpen) closeExtMenu();
      if (!$('update-modal')?.classList.contains('hidden')) closeUpdateModal();
    }
  });

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      closeActiveDropdown();
      closeExtMenu();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSlidingTabs);
    });
    window.addEventListener('scroll', () => {
      if (openDropdownRec) closeActiveDropdown();
      if (extMenuOpen) closeExtMenu();
    }, { passive: true });
  }
  const primaryTabsEl = document.querySelector('.primary-tabs');
  if (primaryTabsEl && typeof ResizeObserver === 'function') {
    new ResizeObserver(syncSlidingTabs).observe(primaryTabsEl);
  }
  const filterPillsEl = document.querySelector('.filter-pills');
  if (filterPillsEl && typeof ResizeObserver === 'function') {
    new ResizeObserver(syncFilterPillsSlider).observe(filterPillsEl);
  }

  // ---------- Version & Built-in Online Updater ----------
  function fmtVersion(v) {
    const clean = String(v || '').trim().replace(/^v/i, '');
    return clean ? `v${clean}` : '—';
  }

  function renderUpdateUI() {
    const info = state.updateInfo || {
      currentVersion: '0.7.0',
      latestVersion: '0.7.0',
      hasUpdate: false,
      isVersionIgnored: false,
      autoCheck: true,
      showBadge: false,
      checkedAtMs: 0,
      releaseUrl: 'https://github.com/abosstt/antigravity-context-telemetry/releases',
      releaseNotes: '',
      source: '',
      lastBackup: null,
    };

    const btn = $('btn-update');
    const dot = $('update-dot');
    const lbl = $('update-btn-label');
    if (btn) btn.classList.toggle('has-update', Boolean(info.showBadge));
    if (dot) dot.classList.toggle('hidden', !info.showBadge);
    if (lbl) lbl.textContent = info.showBadge ? `⬆ ${fmtVersion(info.latestVersion)}` : fmtVersion(info.currentVersion);

    if ($('update-current-ver')) $('update-current-ver').textContent = fmtVersion(info.currentVersion);
    if ($('update-latest-ver')) $('update-latest-ver').textContent = fmtVersion(info.latestVersion || info.currentVersion);

    const statusPill = $('update-status-pill');
    if (statusPill) {
      statusPill.className = 'update-status-pill';
      if (info.hasUpdate && info.isVersionIgnored) {
        statusPill.classList.add('is-skipped');
        statusPill.textContent = '已跳过此版本';
      } else if (info.hasUpdate) {
        statusPill.classList.add('is-available');
        statusPill.textContent = '发现新版本';
      } else if (!info.autoCheck && !info.checkedAtMs) {
        statusPill.classList.add('is-muted');
        statusPill.textContent = '已关闭自动检查';
      } else {
        statusPill.classList.add('is-latest');
        statusPill.textContent = '已是最新版本';
      }
    }

    const metaEl = $('update-meta');
    if (metaEl) {
      if (info.checkedAtMs) {
        const src = info.source ? ` · ${info.source}` : '';
        const cacheTag = info.cached ? ' · 24h 缓存' : '';
        metaEl.textContent = `上次检查：${fmtMtime(info.checkedAtMs)}${src}${cacheTag}`;
      } else if (!info.autoCheck) {
        metaEl.textContent = '已关闭自动检查（可随时点击下方「检查更新」手动拉取）';
      } else {
        metaEl.textContent = '尚未检查远端版本';
      }
    }

    if ($('update-auto-check')) $('update-auto-check').checked = info.autoCheck !== false;
    $('update-disabled-note')?.classList.toggle('hidden', info.autoCheck !== false);

    $('btn-update-skip')?.classList.toggle('hidden', !(info.hasUpdate && !info.isVersionIgnored));
    $('btn-update-unskip')?.classList.toggle('hidden', !(info.hasUpdate && info.isVersionIgnored));
    $('btn-update-disable-auto')?.classList.toggle('hidden', !(info.autoCheck !== false && info.hasUpdate));

    const notesEl = $('update-notes');
    if (notesEl) {
      if (info.releaseNotes) notesEl.textContent = info.releaseNotes;
      else if (info.hasUpdate) notesEl.textContent = `发现新版本 ${fmtVersion(info.latestVersion)}，可点击下方「一键热更新」或前往 GitHub Releases 查看。`;
      else notesEl.textContent = '当前已是最新版本（点击「检查更新」可立即联网确认）。';
    }

    const linkEl = $('update-release-link');
    if (linkEl && info.releaseUrl) linkEl.href = info.releaseUrl;

    const backupBar = $('update-backup-bar');
    const backupMeta = $('update-backup-meta');
    if (backupBar && backupMeta) {
      const hasBackup = Boolean(info.lastBackup?.dir);
      backupBar.classList.toggle('hidden', !hasBackup);
      if (hasBackup) {
        const bVer = fmtVersion(info.lastBackup.version);
        const bTime = info.lastBackup.createdAtMs ? fmtMtime(info.lastBackup.createdAtMs) : '';
        backupMeta.textContent = `已自动备份 ${bVer}${bTime ? `（${bTime}）` : ''}`;
      }
    }

    const applyBtn = $('btn-update-apply');
    if (applyBtn) {
      applyBtn.disabled = !info.hasUpdate || state.applyingUpdate;
      applyBtn.textContent = state.applyingUpdate
        ? '正在热更新…'
        : (info.hasUpdate ? `⬇ 更新到 ${fmtVersion(info.latestVersion)}` : '⬇ 一键热更新');
    }
  }

  async function fetchUpdateStatus({ force = false, silent = false } = {}) {
    if (state.checkingUpdate) return state.updateInfo;
    state.checkingUpdate = true;
    const checkBtn = $('btn-update-check');
    if (checkBtn && !silent) {
      checkBtn.disabled = true;
      checkBtn.textContent = '检查中…';
    }
    try {
      const fetchFn = window.sidecar?.fetch || fetch;
      const qs = force ? 'force=1' : 'silent=1';
      const res = await fetchFn(`/api/update/check?${qs}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      state.updateInfo = json;
      renderUpdateUI();
      if (!silent) {
        if (json.hasUpdate) showToast(`发现新版本 ${fmtVersion(json.latestVersion)}`);
        else showToast(`当前已是最新版本 ${fmtVersion(json.currentVersion)}`);
      }
      return json;
    } catch (err) {
      if (!silent) showToast(`检查更新失败：${err?.message || err}`, { warn: true, duration: 3600 });
      return null;
    } finally {
      state.checkingUpdate = false;
      if (checkBtn) {
        checkBtn.disabled = false;
        checkBtn.textContent = '↻ 检查更新';
      }
    }
  }

  async function saveUpdatePrefs(patch, toastMsg) {
    try {
      const fetchFn = window.sidecar?.fetch || fetch;
      const res = await fetchFn('/api/update/prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      state.updateInfo = json;
      renderUpdateUI();
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      showToast(`保存更新偏好失败：${err?.message || err}`, { warn: true });
    }
  }

  async function getHealthSnapshot() {
    try {
      const fetchFn = window.sidecar?.fetch || fetch;
      const res = await fetchFn('/api/health');
      if (res.ok) return await res.json();
    } catch {}
    return null;
  }

  async function waitForSidecarReload(prevBoot, prevVersion) {
    const fetchFn = window.sidecar?.fetch || fetch;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 650));
      try {
        const res = await fetchFn(`/api/health?t=${Date.now()}`);
        if (!res.ok) continue;
        const health = await res.json().catch(() => null);
        if (health?.ok && ((prevBoot && health.boot !== prevBoot) || (prevVersion && health.version !== prevVersion))) {
          location.reload();
          return;
        }
      } catch {
        // Sidecar is restarting; keep polling.
      }
    }
    showToast('文件已切换，请手动刷新或重开插件完成加载', { duration: 4500 });
    await fetchUpdateStatus({ force: false, silent: true });
  }

  function openUpdateModal() {
    $('update-modal')?.classList.remove('hidden');
    renderUpdateUI();
    if (!state.updateInfo) fetchUpdateStatus({ force: false, silent: true });
  }

  function closeUpdateModal() {
    $('update-modal')?.classList.add('hidden');
  }

  $('btn-update')?.addEventListener('click', openUpdateModal);
  $('btn-update-close')?.addEventListener('click', closeUpdateModal);
  $('btn-update-check')?.addEventListener('click', () => fetchUpdateStatus({ force: true, silent: false }));

  $('update-auto-check')?.addEventListener('change', (e) => {
    const enabled = Boolean(e.target.checked);
    saveUpdatePrefs(
      { autoCheck: enabled },
      enabled ? '已恢复 24 小时自动检查更新' : '已永久关闭自动更新提示（仍可手动检查与更新）',
    );
  });

  $('btn-update-skip')?.addEventListener('click', () => {
    const latest = state.updateInfo?.latestVersion;
    if (!latest) return;
    saveUpdatePrefs({ ignoredVersion: latest }, `已跳过 ${fmtVersion(latest)}，有更新版本时再提示`);
  });

  $('btn-update-unskip')?.addEventListener('click', () => {
    saveUpdatePrefs({ ignoredVersion: '' }, '已取消跳过此版本');
  });

  $('btn-update-disable-auto')?.addEventListener('click', () => {
    saveUpdatePrefs({ autoCheck: false }, '已关闭自动检查更新（可随时在版本弹窗中重新开启或手动更新）');
  });

  $('btn-update-apply')?.addEventListener('click', async () => {
    if (state.applyingUpdate || !state.updateInfo?.hasUpdate) return;
    state.applyingUpdate = true;
    renderUpdateUI();
    const baseline = await getHealthSnapshot();
    try {
      const fetchFn = window.sidecar?.fetch || fetch;
      const res = await fetchFn('/api/update/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadUrl: state.updateInfo?.downloadUrl || '' }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      showToast(`已更新到 ${fmtVersion(json.toVersion)}，正在等待 Sidecar 重载…`, { duration: 4000 });
      await waitForSidecarReload(baseline?.boot || '', baseline?.version || '');
    } catch (err) {
      showToast(`热更新失败（当前版本未受影响）：${err?.message || err}`, { warn: true, duration: 4200 });
    } finally {
      state.applyingUpdate = false;
      renderUpdateUI();
    }
  });

  $('btn-update-rollback')?.addEventListener('click', async () => {
    if (state.applyingUpdate) return;
    state.applyingUpdate = true;
    renderUpdateUI();
    const baseline = await getHealthSnapshot();
    try {
      const fetchFn = window.sidecar?.fetch || fetch;
      const res = await fetchFn('/api/update/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      showToast(`已回滚到 ${fmtVersion(json.restoredVersion)}，正在等待 Sidecar 重载…`, { duration: 4000 });
      await waitForSidecarReload(baseline?.boot || '', baseline?.version || '');
    } catch (err) {
      showToast(`回滚失败：${err?.message || err}`, { warn: true, duration: 4000 });
    } finally {
      state.applyingUpdate = false;
      renderUpdateUI();
    }
  });

  $('btn-motion-toggle')?.addEventListener('click', () => {
    state.motionEnabled = !state.motionEnabled;
    savePref(MOTION_STORAGE_KEY, state.motionEnabled ? '1' : '0');
    applyMotionPref();
    showToast(state.motionEnabled ? '已开启流动与弹性动效' : '已关闭动效（切换为静态简洁视图）');
  });

  applyMotionPref();
  enhanceCustomSelect($('limit-select'), 'auto');
  enhanceCustomSelect($('files-kind'), 'all');
  enhanceCustomSelect($('files-sort'), 'mtime');
  syncSelectUi();
  selectTab(state.tab);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSlidingTabs);
  setTimeout(syncSlidingTabs, 120);
  setInterval(() => {
    if (state.telemetry?.activeRequest || state.telemetry?.waitingState) {
      updateStatusPill();
      updateActiveTurnElapsed();
    }
  }, 200);
  poll();
  setTimeout(() => {
    fetchUpdateStatus({ force: false, silent: true });
  }, 1500);
})();
