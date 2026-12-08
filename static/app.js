'use strict';

/* ============================================================================
 * TS Studio Pro — 프론트엔드
 * 구조: 유틸 → 상태 → 테마/사이드바 → 데이터셋 목록 → 차트 대시보드 → 분석 탭 → 시작
 * ========================================================================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const JSON_H = { 'Content-Type': 'application/json' };
const ALLOWED_EXT = ['.csv', '.tsv', '.tab', '.txt', '.parquet', '.pq'];
const BULK_MAX = 24;      // 필터 결과를 한 번에 체크할 수 있는 최대 개수
const DEF_H = 10;         // 차트 기본 높이 (그리드 행 단위, 1행 = 40px)

const store = {
  get(k, d) { try { const v = localStorage.getItem('tsp.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tsp.' + k, JSON.stringify(v)); } catch { /* 저장 불가 환경은 무시 */ } },
};

const THEMES = [
  { id: 'midnight', name: '미드나잇', desc: '어두운 남색' },
  { id: 'graphite', name: '그래파이트', desc: '어두운 무채색 · 앰버' },
  { id: 'daylight', name: '데이라이트', desc: '밝은 기본' },
  { id: 'sand', name: '샌드', desc: '따뜻한 밝은 톤' },
];

const ICONS = {
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  theme: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>',
  upload: '<path d="M12 16V4m0 0L8 8m4-4 4 4"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  reset: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2M8.5 11h5"/>',                 // 확대 해제(전체 구간)
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" opacity="0.45"/><path d="M3 3l18 18"/>',
  grip: '<g fill="currentColor" stroke="none"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></g>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
  flag: '<path d="M5 21V4m0 0h11l-2 4 2 4H5"/>',
  sliders: '<path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  download: '<path d="M12 4v11m0 0 4-4m-4 4-4-4"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  folder: '<path d="M3 7a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  fx: '<path d="M9 4c-2 0-3 1-3 3v10c0 2-1 3-3 3M5 11h5m3 0 6 7m0-7-6 7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;

/* ─────────────── 상태 ─────────────── */
const state = {
  datasets: [],
  charts: [],              // { id, title, series:{key:{dataset_id,column,yAxis}}, xMin, xMax, xType, fullSpan, statRows, el, card, plot, empty, foot, chips }
  activeId: null,          // 대상 차트: 사이드바 체크박스와 분석 탭이 이 차트를 따른다
  colors: {},              // 시리즈 key -> 색 번호 (차트가 달라도 같은 시리즈는 같은 색)
  hiddenDs: new Set(),     // '표시'가 꺼진 데이터셋 id
  syncZoom: store.get('syncZoom', true),
  collapsedDs: new Set(),
  colFilter: {},           // dsId -> 데이터셋별 필터
  gFilter: '',             // 전역 컬럼 필터
  activeTab: 'explorer',
  lastAnomalies: [],
  previewPage: 1, previewDs: null,
  markerCol: {},           // dsId -> 마커(주석) 컬럼
  sync: {},                // dsId -> { ref: dsId, anchors:[{src,dst,keep,label}] }  마커 기준 시간 맞춤
};
const defaultOpts = () => ({ norm: 'raw', smooth: 'none', smoothWin: 15, anom: false, anomMethod: 'zscore', anomThresh: 3, buckets: 1000 });

/* ─────────────── 유틸 ─────────────── */
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const seriesColor = (ci) => css('--s' + ((ci % 8) + 1));
const keyOf = (dsId, col) => `${dsId}::${col}`;
const dsById = (id) => state.datasets.find((d) => d.id === id);
const chartById = (id) => state.charts.find((c) => c.id === id);
const activeChart = () => chartById(state.activeId);
const colorIdx = (key) => state.colors[key] ?? 0;
const xKind = (dsId) => (dsById(dsId)?.x_type === 'datetime' ? 'datetime' : 'other');   // 날짜 축과 숫자 축은 한 차트에 섞을 수 없다
const xMismatch = (c, dsId) => Object.values(c.series).some((s) => dsById(s.dataset_id) && xKind(s.dataset_id) !== xKind(dsId));
const isShown = (s) => !!dsById(s.dataset_id) && !state.hiddenDs.has(s.dataset_id);
function specOf(s) {
  const o = { dataset_id: s.dataset_id, column: s.column };
  if (s.xshift) o.xshift = s.xshift;
  if (s.xscale && s.xscale !== 1) o.xscale = s.xscale;
  if (s.yscale !== undefined && s.yscale !== 1) o.yscale = s.yscale;
  if (s.yoffset) o.yoffset = s.yoffset;
  const sy = state.sync[s.dataset_id];
  if (sy && sy.anchors.length) o.warp = sy.anchors.map(({ src, dst, keep }) => ({ src, dst, keep }));
  return o;
}
const hasXf = (s) => !!(s.xshift || (s.xscale && s.xscale !== 1) || (s.yscale !== undefined && s.yscale !== 1) || s.yoffset);
const chartSpecs = (c) => Object.values(c.series).filter(isShown).map(specOf);
const markerColsFor = (specs) => { const m = {}; specs.forEach((sp) => { const col = state.markerCol[sp.dataset_id]; if (col) m[sp.dataset_id] = col; }); return m; };
const sColor = (key, cfg) => (cfg && cfg.color) || seriesColor(colorIdx(key));        // 실제 색 문자열 (Plotly용)
const cssColor = (key) => {                                                            // CSS 변수/색 (칩·사이드바용)
  const cfg = (activeChart() && activeChart().series[key]) || state.charts.map((c) => c.series[key]).find(Boolean);
  return (cfg && cfg.color) || `var(--s${(colorIdx(key) % 8) + 1})`;
};
const getActiveSpecs = () => { const c = activeChart(); return c ? chartSpecs(c) : []; };
const rangeOf = () => { const c = activeChart(); return { x_min: c ? c.xMin : null, x_max: c ? c.xMax : null }; };
const shortName = (n) => (n.length > 14 ? n.slice(0, 13) + '…' : n);
const labelOf = (spec) => `${dsById(spec.dataset_id)?.name} · ${spec.column}`;
const colorForLabel = (label, fallback = 0) => {
  const sp = getActiveSpecs().find((s) => labelOf(s) === label), ac = activeChart();
  if (!sp) return seriesColor(fallback);
  const key = keyOf(sp.dataset_id, sp.column);
  return sColor(key, ac && ac.series[key]);
};

function fmtNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e9 || a < 1e-4) return v.toExponential(3);
  return v.toLocaleString('ko-KR', { maximumFractionDigits: a < 1 ? 4 : a < 100 ? 3 : 2 });
}
// 서버의 epoch ms는 "표기된 그대로의 시각"(타임존 없음)이므로 UTC로 포맷해야 원본과 일치한다.
const toPlotlyX = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '').replace(/\.000$/, '');
function parseX(v) {
  if (typeof v === 'number') return v;
  let s = String(v).trim().replace(' ', 'T');
  if (!s.includes('T')) s += 'T00:00';
  s = s.replace(/(\.\d{3})\d+/, '$1');
  return Date.parse(s + 'Z');
}
const fmtX = (v, type) => (type === 'datetime' ? new Date(v).toISOString().replace('T', ' ').slice(0, 19) : fmtNum(v));
const fmtDur = (sec, isTime) => (!isTime ? `${sec.toFixed(1)} 샘플` : sec < 60 ? `${sec.toFixed(1)}초` : sec < 3600 ? `${(sec / 60).toFixed(1)}분` : sec < 86400 ? `${(sec / 3600).toFixed(2)}시간` : `${(sec / 86400).toFixed(2)}일`);

function errText(data) {
  const d = data && data.detail;
  if (!d) return '';
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) return d.map((x) => x.msg || JSON.stringify(x)).join('; ');
  return JSON.stringify(d);
}
async function api(url, opts = {}) {
  let res;
  try { res = await fetch(url, opts); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('서버에 연결할 수 없습니다. 터미널에서 서버가 실행 중인지 확인하세요.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  if (!res.ok) throw new Error(errText(data) || `요청 실패 (${res.status})`);
  return data;
}
const post = (url, body, signal) => api(url, { method: 'POST', headers: JSON_H, body: JSON.stringify(body), signal });

// 같은 종류의 요청이 겹치면 앞선 것을 취소해 늦게 도착한 응답이 최신 화면을 덮어쓰지 못하게 한다.
const inflight = {};
function guarded(key) { inflight[key]?.abort(); return (inflight[key] = new AbortController()); }
const setBusy = (card, on) => card && card.classList.toggle('busy', on);

function toast(msg, type = 'info', ms, action) {
  const box = $('#toasts');
  while (box.children.length >= 4) box.firstChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<div class="t-msg">${esc(msg)}</div><button type="button" aria-label="닫기">${icon('x')}</button>`;
  const close = () => el.remove();
  el.querySelector('button').addEventListener('click', close);
  if (action) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 't-act'; b.textContent = action.label;
    b.addEventListener('click', () => { close(); action.fn(); });
    el.querySelector('button').before(b);
  }
  box.append(el);
  setTimeout(close, ms || (type === 'error' ? 9000 : 4500));
}

function withLoading(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true; btn.classList.add('loading'); btn.textContent = label;
  return Promise.resolve().then(fn).finally(() => { btn.disabled = false; btn.classList.remove('loading'); btn.textContent = old; });
}

/* ─────────────── 테마 ─────────────── */
function applyTheme(id, persist = true) {
  if (!THEMES.some((t) => t.id === id)) id = 'midnight';
  document.documentElement.dataset.theme = id;
  if (persist) store.set('theme', id);
  $('#themeName').textContent = THEMES.find((t) => t.id === id).name;
  $$('.menu-item', $('#themeMenu')).forEach((b) => b.setAttribute('aria-checked', String(b.dataset.id === id)));
  if (state.datasets.length) renderActiveTab();   // 차트 색을 새 테마로 다시 그림
}
function initThemeMenu() {
  const menu = $('#themeMenu'), btn = $('#btnTheme');
  menu.innerHTML = THEMES.map((t) => `
    <button type="button" class="menu-item" role="menuitemradio" data-id="${t.id}" aria-checked="false">
      <span class="swatch" data-theme="${t.id}"><i></i></span>
      <span><span>${t.name}</span><small>${t.desc}</small></span>
      <span class="tick">${icon('check')}</span>
    </button>`).join('');
  const setOpen = (open) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); if (open) $('.menu-item[aria-checked="true"]', menu)?.focus(); };
  btn.addEventListener('click', () => setOpen(menu.hidden));
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('.menu-item'); if (!b) return;
    applyTheme(b.dataset.id); setOpen(false); btn.focus();
  });
  menu.addEventListener('keydown', (e) => {
    const items = $$('.menu-item', menu); const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('.menu-wrap')) setOpen(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { setOpen(false); btn.focus(); } });
  applyTheme(document.documentElement.dataset.theme, false);
}

/* ─────────────── 사이드바: 접기 · 너비 조절 · 섹션 ─────────────── */
const SB = { min: 260, max: 640, def: 340 };
const sidebarApi = { open() {}, openSection() {} };
function initSidebar() {
  const shell = $('#shell'), side = $('#sidebar'), resizer = $('#resizer'), btn = $('#btnSidebar');
  let width = store.get('sbWidth', SB.def);
  let collapsed = store.get('sbCollapsed', matchMedia('(max-width: 860px)').matches);

  const clamp = (w) => Math.max(SB.min, Math.min(Math.min(SB.max, innerWidth * 0.6), w));
  const apply = () => {
    shell.style.setProperty('--sb-w', width + 'px');
    shell.classList.toggle('collapsed', collapsed);
    side.inert = collapsed;
    btn.setAttribute('aria-expanded', String(!collapsed));
    resizer.setAttribute('aria-valuenow', String(Math.round(width)));
    resizer.setAttribute('aria-valuemin', String(SB.min));
    resizer.setAttribute('aria-valuemax', String(SB.max));
  };
  const toggle = () => { collapsed = !collapsed; store.set('sbCollapsed', collapsed); apply(); };
  btn.addEventListener('click', toggle);
  sidebarApi.open = () => { if (collapsed) toggle(); };

  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    shell.classList.add('resizing');
    const move = (ev) => { width = clamp(ev.clientX - shell.getBoundingClientRect().left); apply(); };
    const up = () => {
      shell.classList.remove('resizing');
      resizer.removeEventListener('pointermove', move); resizer.removeEventListener('pointerup', up); resizer.removeEventListener('pointercancel', up);
      store.set('sbWidth', width);
    };
    resizer.addEventListener('pointermove', move); resizer.addEventListener('pointerup', up); resizer.addEventListener('pointercancel', up);
  });
  resizer.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft') width = clamp(width - step);
    else if (e.key === 'ArrowRight') width = clamp(width + step);
    else if (e.key === 'Home') width = SB.min;
    else if (e.key === 'End') width = clamp(SB.max);
    else return;
    e.preventDefault(); apply(); store.set('sbWidth', width);
  });
  resizer.addEventListener('dblclick', () => { width = SB.def; apply(); store.set('sbWidth', width); });
  addEventListener('resize', () => { width = clamp(width); apply(); });
  apply();

  // 섹션 접기 (상태 기억)
  const secState = store.get('sec', {});
  $$('.sec').forEach((sec) => {
    const t = $('.sec-toggle', sec), body = $('.sec-body', sec);
    const set = (open) => { t.setAttribute('aria-expanded', String(open)); body.hidden = !open; };
    set(secState[sec.dataset.sec] !== false);
    t.addEventListener('click', () => {
      const open = t.getAttribute('aria-expanded') !== 'true'; set(open);
      secState[sec.dataset.sec] = open; store.set('sec', secState);
    });
  });
  sidebarApi.openSection = (name) => { const t = $(`.sec[data-sec="${name}"] .sec-toggle`); if (t && t.getAttribute('aria-expanded') !== 'true') t.click(); };
}

/* 창/사이드바 크기가 변하면 보이는 Plotly 차트를 다시 맞춘다. 차트 패널 자체의 크기 변화도 감지한다. */
let plotRO;
function initResizeObserver() {
  let t;
  const resizeAll = () => { clearTimeout(t); t = setTimeout(() => $$('.js-plotly-plot').forEach((el) => { if (el.offsetParent) Plotly.Plots.resize(el); }), 80); };
  plotRO = new ResizeObserver(resizeAll);
  plotRO.observe($('#workspace'));
}

/* ─────────────── 색 ─────────────── */
function ensureColor(key) {
  if (state.colors[key] === undefined) {
    const used = new Set(Object.values(state.colors).map((c) => c % 8));
    let i = 0; while (i < 8 && used.has(i)) i++;
    state.colors[key] = i < 8 ? i : Object.keys(state.colors).length % 8;
  }
  return state.colors[key];
}
function pruneColors() {
  const used = new Set(); state.charts.forEach((c) => Object.keys(c.series).forEach((k) => used.add(k)));
  Object.keys(state.colors).forEach((k) => { if (!used.has(k)) delete state.colors[k]; });
}

/* ─────────────── 데이터셋 목록 ─────────────── */
function colRowHTML(ds, col) {
  const key = keyOf(ds.id, col), ac = activeChart();
  const sel = ac && ac.series[key];
  const other = !sel && state.charts.some((c) => c.series[key]);
  const ci = state.colors[key];
  return `
    <li class="col${sel ? ' on' : ''}${other ? ' other' : ''}" data-key="${esc(key)}" data-name="${esc(col.toLowerCase())}" ${ci !== undefined ? `style="--c:${cssColor(key)}"` : ''}>
      <label class="col-lbl" title="${esc(col)}">
        <input type="checkbox" class="chk-series" data-ds="${esc(ds.id)}" data-col="${esc(col)}" ${sel ? 'checked' : ''} />
        <span class="sw" aria-hidden="true"></span>
        <span class="col-name">${esc(col)}</span>${(ds.derived || []).some((d) => d.name === col) ? '<span class="fx" title="파생 컬럼">fx</span>' : ''}
      </label>
      <button type="button" class="yax" data-key="${esc(key)}" aria-label="${esc(col)}: ${sel && sel.yAxis === 'y2' ? '오른쪽(Y2)' : '왼쪽(Y1)'} 축 사용 중, 누르면 전환">${sel ? sel.yAxis.toUpperCase() : 'Y1'}</button>
    </li>`;
}

function dsCardHTML(ds) {
  const collapsed = state.collapsedDs.has(ds.id), vis = !state.hiddenDs.has(ds.id);
  const ac = activeChart();
  const sel = ac ? Object.values(ac.series).filter((s) => s.dataset_id === ds.id).length : 0;
  const xCols = ds.columns.filter((c) => ds.col_types[c] === 'datetime' || ds.col_types[c] === 'numeric');
  const xOpts = [`<option value="__index__"${ds.x_col === '__index__' ? ' selected' : ''}>행 번호 (index)</option>`]
    .concat(xCols.map((c) => `<option value="${esc(c)}"${c === ds.x_col ? ' selected' : ''}>${esc(c)}${ds.col_types[c] === 'datetime' ? ' · 시간' : ''}</option>`)).join('');
  const many = ds.numeric_cols.length > 1;
  return `
  <article class="ds${vis ? '' : ' off'}" data-ds="${esc(ds.id)}">
    <div class="ds-head">
      <button type="button" class="ds-toggle" aria-expanded="${!collapsed}" aria-controls="dsb-${esc(ds.id)}" data-ds="${esc(ds.id)}">
        <span class="chev">${icon('chevron')}</span>
        <span class="badge">${esc(ds.format)}</span>
        <span class="ds-info">
          <span class="ds-name" title="${esc(ds.name)}">${esc(ds.name)}</span>
          <span class="ds-meta">${ds.row_count.toLocaleString()}행 · 숫자 컬럼 ${ds.numeric_cols.length}개</span>
        </span>
        <span class="ds-act" title="대상 차트에서 선택한 시리즈 수" ${sel ? '' : 'hidden'}>${sel}</span>
      </button>
      <button type="button" class="vis-btn" data-id="${esc(ds.id)}" aria-pressed="${vis}" title="${vis ? '차트에 표시 중 (누르면 숨김)' : '숨김 (누르면 차트에 표시)'}">
        <span class="eye-on">${icon('eye')}</span><span class="eye-off">${icon('eyeoff')}</span>표시
      </button>
      <button type="button" class="icon-btn ds-del" data-id="${esc(ds.id)}" title="연결 해제 (원본 파일은 삭제되지 않습니다)" aria-label="${esc(ds.name)} 연결 해제">${icon('x')}</button>
    </div>
    <div class="ds-body" id="dsb-${esc(ds.id)}" ${collapsed ? 'hidden' : ''}>
      <div class="ds-x">
        <label for="x-${esc(ds.id)}">X축</label>
        <select id="x-${esc(ds.id)}" class="input x-select" data-ds="${esc(ds.id)}">${xOpts}</select>
      </div>
      <div class="ds-tools">
        <button type="button" class="link-btn ds-tool" data-act="marker" data-ds="${esc(ds.id)}" title="마커(주석) 컬럼 선택, 차트에 수직선 표시, 다른 데이터셋과 시간 맞춤">${icon('flag')}마커 · 시간 맞춤${state.markerCol[ds.id] ? `<em class="tag">${esc(shortName(state.markerCol[ds.id]))}</em>` : ''}${state.sync[ds.id] ? '<em class="tag on">정렬됨</em>' : ''}</button>
        <button type="button" class="link-btn ds-tool" data-act="derived" data-ds="${esc(ds.id)}" title="두 컬럼의 차이·비율, 이동평균 같은 계산 컬럼 추가">${icon('fx')}파생 컬럼${(ds.derived || []).length ? `<em class="tag">${ds.derived.length}</em>` : ''}</button>
        ${ds.format === 'CSV' ? `<button type="button" class="link-btn ds-tool" data-act="parquet" data-ds="${esc(ds.id)}" title="Parquet 파일로 한 번 저장해 이후 조회를 빠르게 합니다">Parquet 변환</button>` : ''}
      </div>
      ${ds.numeric_cols.length > 4 ? `<input type="search" class="input col-filter" data-ds="${esc(ds.id)}" placeholder="이 데이터셋에서 필터" value="${esc(state.colFilter[ds.id] || '')}" aria-label="${esc(ds.name)} 컬럼 필터" autocomplete="off" spellcheck="false" />` : ''}
      ${many ? `<div class="ds-bulk"><button type="button" class="link-btn bulk-on" data-ds="${esc(ds.id)}">보이는 항목 모두 체크</button><button type="button" class="link-btn bulk-off" data-ds="${esc(ds.id)}">모두 해제</button></div>` : ''}
      <ul class="cols" data-ds="${esc(ds.id)}">
        ${ds.numeric_cols.length ? ds.numeric_cols.map((c) => colRowHTML(ds, c)).join('') : '<li class="ds-empty">그릴 수 있는 숫자 컬럼이 없습니다.</li>'}
      </ul>
      <p class="ds-nomatch note" hidden>일치하는 컬럼이 없습니다. 필터를 지우면 다시 나타납니다.</p>
    </div>
  </article>`;
}

// 전체를 다시 그릴 때(데이터셋 추가·삭제·X축 변경)만 호출. 스크롤·포커스를 복원해 위치가 튀지 않게 한다.
function renderDatasets() {
  const side = $('#sidebar'), list = $('#datasetList');
  const top = side.scrollTop;
  const colScroll = {};
  $$('.cols', list).forEach((el) => { colScroll[el.dataset.ds] = el.scrollTop; });
  const f = document.activeElement;
  const focusKey = f && list.contains(f) ? (f.dataset.key || (f.dataset.col && keyOf(f.dataset.ds, f.dataset.col)) || (f.id || '')) : '';

  list.innerHTML = state.datasets.length
    ? state.datasets.map(dsCardHTML).join('')
    : '<div class="ds-empty">연결된 데이터셋이 없습니다.<br />위에서 경로를 연결하거나 파일을 끌어다 놓으세요.</div>';

  $$('.cols', list).forEach((el) => { if (colScroll[el.dataset.ds] != null) el.scrollTop = colScroll[el.dataset.ds]; });
  side.scrollTop = top;
  if (focusKey) {
    const target = $$('.chk-series, .yax, .x-select', list).find((el) => (el.dataset.key || keyOf(el.dataset.ds, el.dataset.col)) === focusKey || el.id === focusKey);
    target?.focus({ preventScroll: true });
  }
  $('#datasetCount').textContent = state.datasets.length;
  applyFilters();
  refreshActiveUI();
}

function refreshActiveUI() {
  const keys = new Set();
  state.charts.forEach((c) => Object.values(c.series).forEach((s) => { if (isShown(s)) keys.add(keyOf(s.dataset_id, s.column)); }));
  $('#activeCount').textContent = keys.size;
  $('#activeChip').classList.toggle('on', keys.size > 0);
  const byFile = new Map(), seen = new Set();      // 툴팁: 활성 시리즈를 파일별로 묶어 보여 준다
  state.charts.forEach((c) => Object.values(c.series).forEach((x) => {
    const k = keyOf(x.dataset_id, x.column); if (!isShown(x) || seen.has(k)) return; seen.add(k);
    const n = dsById(x.dataset_id)?.name || x.dataset_id; byFile.set(n, [...(byFile.get(n) || []), x.column]);
  }));
  $('#activeChip').title = byFile.size ? '활성 파일 · 시리즈\n' + [...byFile].map(([n, cols]) => `• ${n} (${cols.length}개): ${cols.join(', ')}`).join('\n') : '차트에 표시 중인 시리즈가 없습니다';
  const ac = activeChart();
  $('#btnClearSel').disabled = !ac || !Object.keys(ac.series).length;
  $$('.ds', $('#datasetList')).forEach((card) => {
    const c = ac ? Object.values(ac.series).filter((s) => s.dataset_id === card.dataset.ds).length : 0;
    const b = $('.ds-act', card); b.textContent = c; b.hidden = !c;
  });
}

// 체크박스 한 개를 바꿀 때는 해당 행만 갱신한다 (목록 재생성·스크롤 초기화 없음).
function syncRow(key) {
  const li = $(`.col[data-key="${CSS.escape(key)}"]`);
  if (!li) return;
  const ac = activeChart(), sel = ac && ac.series[key];
  const other = !sel && state.charts.some((c) => c.series[key]);
  li.classList.toggle('on', !!sel); li.classList.toggle('other', other);
  const cb = $('.chk-series', li); if (cb) cb.checked = !!sel;
  const ci = state.colors[key];
  if (ci !== undefined && (sel || other)) li.style.setProperty('--c', cssColor(key)); else li.style.removeProperty('--c');
  const y = $('.yax', li);
  if (y) {
    const ax = sel ? sel.yAxis : 'y1';
    y.textContent = ax.toUpperCase();
    y.setAttribute('aria-label', `${li.dataset.name}: ${ax === 'y2' ? '오른쪽(Y2)' : '왼쪽(Y1)'} 축 사용 중, 누르면 전환`);
  }
}
const syncAllRows = () => $$('.col', $('#datasetList')).forEach((li) => syncRow(li.dataset.key));

/* 필터: 전역(맨 위) + 데이터셋별. 일치하는 컬럼만 보이고, 필터 중에는 일치 없는 카드를 숨기고 일치 있는 카드를 자동으로 펼친다. */
function applyFilters() {
  const list = $('#datasetList'), g = state.gFilter.toLowerCase().trim();
  let total = 0, shown = 0;
  $$('.ds', list).forEach((card) => {
    const id = card.dataset.ds, l = (state.colFilter[id] || '').toLowerCase().trim();
    let vis = 0;
    $$('.col', card).forEach((li) => {
      const ok = (!g || li.dataset.name.includes(g)) && (!l || li.dataset.name.includes(l));
      li.classList.toggle('filtered-out', !ok);
      total++; if (ok) { vis++; shown++; }
    });
    const active = !!(g || l);
    // 이 카드의 자체 필터 입력창이 카드와 함께 사라지면 지울 방법이 없다: 자체 필터가 있으면 카드를 그대로 열어 둔다.
    card.classList.toggle('no-match', active && vis === 0 && !l);
    $('.ds-nomatch', card).hidden = !(l && vis === 0);
    const open = active ? vis > 0 || !!l : !state.collapsedDs.has(id);
    $('.ds-body', card).hidden = !open;
    $('.ds-toggle', card).setAttribute('aria-expanded', String(open));
  });
  $('#matchInfo').textContent = g ? `${shown}개 일치 / 전체 ${total}개` : (total ? `컬럼 ${total}개` : '');
  $('#btnCheckMatched').disabled = !g || shown === 0;
}
const visibleRows = (scope) => $$('.col:not(.filtered-out)', scope).map((li) => ({ dsId: li.closest('.ds').dataset.ds, col: $('.chk-series', li).dataset.col }));

/* ─────────────── 데이터셋 '표시' 토글 · 시리즈 선택 ─────────────── */
let renderTimer; const pending = new Set();
function scheduleRender(ids) {
  if (ids) ids.forEach((i) => pending.add(i)); else pending.add('*');
  clearTimeout(renderTimer); renderTimer = setTimeout(flushRender, 150);
}
function flushRender() {
  const all = pending.has('*'), ids = [...pending]; pending.clear();
  if (state.activeTab === 'explorer') renderCharts(all ? null : ids); else renderActiveTab();
}

function setDatasetVisible(dsId, vis, render = true) {
  vis ? state.hiddenDs.delete(dsId) : state.hiddenDs.add(dsId);
  const card = $(`.ds[data-ds="${CSS.escape(dsId)}"]`);
  if (card) {
    card.classList.toggle('off', !vis);
    const b = $('.vis-btn', card); b.setAttribute('aria-pressed', String(vis)); b.title = vis ? '차트에 표시 중 (누르면 숨김)' : '숨김 (누르면 차트에 표시)';
  }
  state.charts.forEach(renderChips); refreshActiveUI();
  if (render) scheduleRender(state.charts.filter((c) => Object.values(c.series).some((s) => s.dataset_id === dsId)).map((c) => c.id));
  saveDash();
}

function setSeries(dsId, col, on) {
  let c = activeChart(); if (!c) c = addChart({});
  const key = keyOf(dsId, col);
  if (on && xMismatch(c, dsId)) { syncRow(key); toast(`“${c.title}”의 X축(날짜/숫자) 종류가 달라 넣지 않았습니다. 새 차트에 넣어 주세요.`, 'error'); return; }
  if (on) { c.series[key] = c.series[key] || { dataset_id: dsId, column: col, yAxis: 'y1' }; ensureColor(key); }
  else delete c.series[key];
  pruneColors(); renderChips(c); syncRow(key); refreshActiveUI(); saveDash();
  // 숨겨진 데이터셋의 컬럼을 체크하면 데이터셋을 자동으로 표시하고, 그 데이터셋을 쓰는 모든 차트를 다시 그린다.
  if (on && state.hiddenDs.has(dsId)) setDatasetVisible(dsId, true); else scheduleRender([c.id]);
}

function bulkSet(rows, on) {
  const c = activeChart(); if (!c || !rows.length) return;
  let n = 0, capped = false, mixed = 0; const revealed = new Set();
  rows.forEach(({ dsId, col }) => {
    const key = keyOf(dsId, col);
    if (on) {
      if (c.series[key]) return;
      if (xMismatch(c, dsId)) { mixed++; return; }
      if (n >= BULK_MAX) { capped = true; return; }
      c.series[key] = { dataset_id: dsId, column: col, yAxis: 'y1' }; ensureColor(key);
      if (state.hiddenDs.has(dsId)) revealed.add(dsId);
      n++;
    } else if (c.series[key]) { delete c.series[key]; n++; }
  });
  if (mixed) { syncAllRows(); toast(`X축(날짜/숫자) 종류가 달라 ${mixed}개는 넣지 않았습니다. 새 차트에 넣어 주세요.`, 'error'); }
  if (!n) return;
  pruneColors(); renderChips(c); syncAllRows(); refreshActiveUI(); scheduleRender([c.id]); saveDash();
  revealed.forEach((id) => setDatasetVisible(id, true));
  if (capped) toast(`한 번에 최대 ${BULK_MAX}개까지 체크합니다. 필터를 더 좁혀 주세요.`);
}

function initDatasetList() {
  const list = $('#datasetList');
  list.addEventListener('change', async (e) => {
    const cb = e.target.closest('.chk-series');
    if (cb) return setSeries(cb.dataset.ds, cb.dataset.col, cb.checked);
    const xs = e.target.closest('.x-select');
    if (xs) {
      try {
        await api(`/api/datasets/${xs.dataset.ds}/xaxis`, { method: 'PATCH', headers: JSON_H, body: JSON.stringify({ x_col: xs.value }) });
        state.charts.forEach((c) => { c.xMin = c.xMax = null; });
        // 시간 맞춤 앵커는 이전 X 컬럼의 값이라 X축이 바뀌면 의미가 없다: 이 데이터셋과 이를 기준으로 쓰는 데이터셋의 정렬을 해제
        const hit = Object.keys(state.sync).filter((id) => id === xs.dataset.ds || state.sync[id].ref === xs.dataset.ds);
        hit.forEach((id) => { delete state.sync[id]; persistMarkers(id); });   // 저장소를 먼저 비워야 refreshDatasets의 hydrateByPath가 되살리지 않는다
        await refreshDatasets(); renderActiveTab();
        if (hit.length) toast('X축이 바뀌어 마커 시간 맞춤을 해제했습니다. 새 X축 기준으로 다시 맞춰 주세요.');
      } catch (err) { toast(err.message, 'error'); await refreshDatasets(); }
    }
  });
  list.addEventListener('input', (e) => {
    const f = e.target.closest('.col-filter'); if (!f) return;
    state.colFilter[f.dataset.ds] = f.value; applyFilters();
  });
  list.addEventListener('keydown', (e) => {      // 자체 필터 입력창에서 Esc: 지우기 (전체 필터와 동일)
    const f = e.target.closest('.col-filter');
    if (f && e.key === 'Escape' && f.value) { f.value = ''; state.colFilter[f.dataset.ds] = ''; applyFilters(); }
  });
  list.addEventListener('click', async (e) => {
    const tool = e.target.closest('.ds-tool');
    if (tool) {
      const id = tool.dataset.ds;
      if (tool.dataset.act === 'parquet') convertToParquet(id); else openDrawer(tool.dataset.act, id);
      return;
    }
    const tg = e.target.closest('.ds-toggle');
    if (tg) {
      const id = tg.dataset.ds, open = tg.getAttribute('aria-expanded') !== 'true';
      open ? state.collapsedDs.delete(id) : state.collapsedDs.add(id);
      tg.setAttribute('aria-expanded', String(open));
      $(`#dsb-${CSS.escape(id)}`).hidden = !open;
      return;
    }
    const vb = e.target.closest('.vis-btn');
    if (vb) return setDatasetVisible(vb.dataset.id, vb.getAttribute('aria-pressed') !== 'true');
    const y = e.target.closest('.yax');
    if (y) {
      const c = activeChart(), s = c && c.series[y.dataset.key];
      if (s) { s.yAxis = s.yAxis === 'y1' ? 'y2' : 'y1'; syncRow(y.dataset.key); renderChips(c); scheduleRender([c.id]); saveDash(); }
      return;
    }
    const bo = e.target.closest('.bulk-on, .bulk-off');
    if (bo) return bulkSet(visibleRows(bo.closest('.ds')), bo.classList.contains('bulk-on'));
    const del = e.target.closest('.ds-del');
    if (del) {
      const name = dsById(del.dataset.id)?.name;
      try {
        const path = dsById(del.dataset.id)?.path;
        const { file_removed } = await api(`/api/datasets/${del.dataset.id}`, { method: 'DELETE' });
        if (file_removed) store.set('recent', store.get('recent', []).filter((p) => p !== path));   // 지운 업로드 사본은 최근 목록에서도 뺀다
        state.collapsedDs.delete(del.dataset.id);
        state.charts.forEach((c) => Object.entries(c.series).forEach(([k, s]) => { if (s.dataset_id === del.dataset.id) delete c.series[k]; }));
        await refreshDatasets(); renderActiveTab();
        toast(`연결 해제: ${name}${file_removed ? ' (업로드 사본도 삭제)' : ''}`);
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  $('#globalFilter').addEventListener('input', (e) => { state.gFilter = e.target.value; applyFilters(); });
  $('#globalFilter').addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target.value) { e.target.value = ''; state.gFilter = ''; applyFilters(); } });
  $('#btnCheckMatched').addEventListener('click', () => bulkSet(visibleRows($('#datasetList')), true));
  $('#btnClearSel').addEventListener('click', () => {
    const c = activeChart(); if (!c) return;
    c.series = {}; pruneColors(); renderChips(c); syncAllRows(); refreshActiveUI(); scheduleRender([c.id]); saveDash();
  });
  $('#selTarget').addEventListener('change', (e) => { setActive(e.target.value); chartById(e.target.value)?.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
}

// 서버가 다시 켜져 파생 컬럼이 사라졌다면 저장해 둔 정의로 다시 만든다.
async function replayDerived(datasets) {
  const saved = store.get('derived', {}); let changed = false;
  for (const ds of datasets) {
    const specs = saved[ds.path];
    if (!specs || !specs.length || (ds.derived || []).length) continue;
    for (const sp of specs) { try { await post(`/api/datasets/${ds.id}/derived`, sp); changed = true; } catch { /* 파일이 바뀌어 만들 수 없으면 건너뜀 */ } }
  }
  return changed ? (await api('/api/datasets')).datasets : datasets;
}
const saveDerived = (ds) => { const all = store.get('derived', {}); if (ds.derived && ds.derived.length) all[ds.path] = ds.derived; else delete all[ds.path]; store.set('derived', all); };

function persistMarkers(dsId) {
  const ds = dsById(dsId); if (!ds) return;
  const mc = store.get('markerCol', {}), sy = store.get('sync', {});
  if (state.markerCol[dsId]) mc[ds.path] = state.markerCol[dsId]; else delete mc[ds.path];
  const s = state.sync[dsId], ref = s && dsById(s.ref);
  if (s && ref) sy[ds.path] = { refPath: ref.path, anchors: s.anchors }; else delete sy[ds.path];
  store.set('markerCol', mc); store.set('sync', sy);
}

// 경로로 기억한 설정(마커 컬럼·시간 맞춤)과, 서버 재시작으로 끊겼던 시리즈를 파일이 다시 연결되는 순간 되돌린다.
function hydrateByPath() {
  const byPath = {}; state.datasets.forEach((d) => { if (!(d.path in byPath)) byPath[d.path] = d.id; });
  const mc = store.get('markerCol', {}), sy = store.get('sync', {});
  state.datasets.forEach((d) => {
    if (!state.markerCol[d.id] && mc[d.path] && d.columns.includes(mc[d.path])) state.markerCol[d.id] = mc[d.path];
    const sv = sy[d.path];
    const anchors = sv && Array.isArray(sv.anchors) ? sv.anchors.filter((x) => x && Number.isFinite(+x.src) && Number.isFinite(+x.dst)).map((x) => ({ src: +x.src, dst: +x.dst, keep: !!x.keep, label: String(x.label || '') })) : [];
    if (!state.sync[d.id] && anchors.length && byPath[sv.refPath]) state.sync[d.id] = { ref: byPath[sv.refPath], anchors };
  });
  state.charts.forEach((c) => {
    c.orphans = (c.orphans || []).filter((o) => {
      const id = byPath[o.path];
      if (!id || !dsById(id).columns.includes(o.column)) return true;
      const key = keyOf(id, o.column), { path, ...cfg } = o;
      c.series[key] = { ...cfg, dataset_id: id }; ensureColor(key);
      return false;
    });
  });
}

async function refreshDatasets() {
  const { datasets } = await api('/api/datasets');
  const oldPath = Object.fromEntries(state.datasets.map((d) => [d.id, d.path]));
  state.datasets = await replayDerived(datasets);
  const ids = new Set(state.datasets.map((d) => d.id));
  // 데이터셋이 사라진 시리즈(서버 재시작)는 경로와 함께 보관해 파일이 다시 연결되면 되살린다. 컬럼만 사라졌으면(파생 컬럼 삭제) 지운다.
  state.charts.forEach((c) => {
    Object.entries(c.series).forEach(([k, s]) => {
      const ds = dsById(s.dataset_id);
      if (ds && ds.columns.includes(s.column)) return;
      delete c.series[k];
      if (!ds && oldPath[s.dataset_id]) { const { dataset_id, ...cfg } = s; c.orphans.push({ ...cfg, path: oldPath[s.dataset_id] }); }
    });
  });
  state.hiddenDs.forEach((id) => { if (!ids.has(id)) state.hiddenDs.delete(id); });
  Object.keys(state.markerCol).forEach((id) => { if (!ids.has(id)) delete state.markerCol[id]; });
  Object.keys(state.sync).forEach((id) => { if (!ids.has(id) || !ids.has(state.sync[id].ref)) delete state.sync[id]; });
  hydrateByPath();
  pruneColors();
  state.charts.forEach(renderChips);
  renderDatasets();
}

/* ─────────────── 차트 대시보드 (GridStack) ─────────────── */
let grid = null, chartSeq = 0;

const panelHTML = (c) => `
  <section class="card chart-card" data-chart="${c.id}">
    <div class="chart-head">
      <span class="grip" role="button" tabindex="0" title="끌어서 이동 · 포커스 후 방향키로 이동, Shift+방향키로 크기 조절" aria-label="${esc(c.title)} 이동 (방향키: 이동, Shift+방향키: 크기 조절)">${icon('grip')}</span>
      <input class="chart-title" value="${esc(c.title)}" maxlength="40" aria-label="차트 이름" spellcheck="false" />
      <div class="chips" aria-label="이 차트의 시리즈"></div>
      <button type="button" class="btn add-series" title="이 차트를 대상으로 지정하고 왼쪽 필터로 이동">${icon('plus')}시리즈</button>
      <button type="button" class="icon-btn chart-mk" aria-pressed="true" hidden title="마커 수직선 표시/숨김" aria-label="마커 수직선 표시/숨김">${icon('flag')}</button>
      <button type="button" class="icon-btn chart-edit" title="시리즈 편집 · 이동/배율 · 기준선" aria-label="시리즈·기준선 편집">${icon('sliders')}</button>
      <button type="button" class="icon-btn chart-csv" title="현재 구간을 CSV로 내보내기" aria-label="CSV 내보내기">${icon('download')}</button>
      <button type="button" class="icon-btn chart-reset" title="이 차트 확대 해제 (전체 구간 보기)" aria-label="이 차트 전체 구간 보기">${icon('reset')}</button>
      <button type="button" class="icon-btn chart-full" title="이 차트를 전체 화면으로 보기" aria-label="전체 화면">${icon('expand')}</button>
      <button type="button" class="icon-btn chart-dup" title="차트 복제" aria-label="차트 복제">${icon('copy')}</button>
      <button type="button" class="icon-btn chart-del" title="차트 삭제 (삭제 직후 되돌리기 가능)" aria-label="차트 삭제">${icon('x')}</button>
    </div>
    <div class="busy-bar" aria-hidden="true"></div>
    <div class="chart-body"><div class="plot"></div><div class="empty" hidden></div></div>
    <div class="chart-foot" aria-live="polite"></div>
  </section>`;

function nextTitle() {
  const used = new Set(state.charts.map((c) => c.title)); let n = 1;
  while (used.has(`차트 ${n}`)) n++;
  return `차트 ${n}`;
}

function addChart({ title, series, pos, activate = true, opts, hlines, spans, mk, orphans } = {}) {
  const c = { id: 'c' + (++chartSeq), title: title || nextTitle(), series: series || {}, xMin: null, xMax: null, xType: null, fullSpan: null, statRows: [],
    opts: { ...defaultOpts(), ...(opts || {}) }, hlines: hlines || [], spans: spans || [], mk: mk !== false, orphans: orphans || [], _marks: [] };
  state.charts.push(c);
  const wopts = { id: c.id, w: pos?.w ?? (state.charts.length === 1 ? 12 : 6), h: pos?.h ?? DEF_H, content: panelHTML(c) };
  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) { wopts.x = pos.x; wopts.y = pos.y; }
  c.el = grid.addWidget(wopts);
  c.card = $('.chart-card', c.el); c.plot = $('.plot', c.el); c.empty = $('.empty', c.el);
  c.foot = $('.chart-foot', c.el); c.chips = $('.chips', c.el);
  plotRO.observe(c.plot);
  Object.keys(c.series).forEach(ensureColor);
  renderChips(c); renderTargetSelect(); updateChartButtons();
  if (activate) { state.activeId = null; setActive(c.id); }
  saveDash();
  return c;
}

function removeChart(id, { undoable = true } = {}) {
  if (state.charts.length <= 1) return;
  const c = chartById(id); if (!c) return;
  const n = c.el.gridstackNode || {};
  const snap = { title: c.title, series: JSON.parse(JSON.stringify(c.series)), opts: { ...c.opts }, hlines: [...c.hlines], spans: [...c.spans], mk: c.mk, orphans: [...c.orphans], pos: { x: n.x, y: n.y, w: n.w, h: n.h } };
  inflight['explorer:' + id]?.abort();
  plotRO.unobserve(c.plot); Plotly.purge(c.plot);
  grid.removeWidget(c.el);
  state.charts = state.charts.filter((x) => x.id !== id);
  pruneColors();
  if (state.activeId === id) { state.activeId = null; setActive(state.charts[0].id); }
  renderTargetSelect(); updateChartButtons(); syncAllRows(); refreshActiveUI(); renderStatsTable(); saveDash();
  if (undoable) toast(`“${c.title}” 차트를 삭제했습니다.`, 'info', 15000, { label: '되돌리기', fn: () => undoRemove(snap) });
}
function undoRemove(snap) {
  if (snap.done) { toast('이미 되돌린 차트입니다.'); return; }
  snap.done = true;
  const c = addChart({ ...snap, pos: snap.pos });
  scheduleRender([c.id]); toast(`“${c.title}” 차트를 되돌렸습니다.`, 'success');
}

function duplicateChart(id) {
  const c = chartById(id); if (!c) return;
  const n = c.el.gridstackNode || {};
  const copy = addChart({ title: `${c.title} (복사)`.slice(0, 40), series: JSON.parse(JSON.stringify(c.series)), pos: { w: n.w, h: n.h },
    opts: { ...c.opts }, hlines: [...c.hlines], spans: [...c.spans], mk: c.mk });
  copy.xMin = c.xMin; copy.xMax = c.xMax;
  scheduleRender([copy.id]);
}

function setActive(id) {
  if (state.activeId === id || !chartById(id)) return;
  state.activeId = id;
  state.charts.forEach((c) => c.card.classList.toggle('active', c.id === id));
  renderTargetSelect(); syncAllRows(); refreshActiveUI(); updateScope(); loadOptsToUI();
  if (state.activeTab !== 'explorer') renderActiveTab();
  if (typeof drawer !== 'undefined' && drawer.kind === 'chart') openDrawer('chart', { id, tab: drawer.arg.tab });
  saveDash();
}

function renderTargetSelect() {
  const sel = $('#selTarget');
  sel.innerHTML = state.charts.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('');
  if (state.activeId) sel.value = state.activeId;
}
const updateScope = () => { $$('.scope').forEach((el) => { el.textContent = activeChart() ? `대상: ${activeChart().title}` : ''; }); const o = $('#optScope'); if (o) o.textContent = activeChart() ? `대상 차트: ${activeChart().title}` : ''; };
const updateChartButtons = () => state.charts.forEach((c) => { $('.chart-del', c.el).disabled = state.charts.length <= 1; });

function renderChips(c) {
  if (!c.chips) return;
  const entries = Object.entries(c.series);
  c.chips.dataset.n = entries.length;
  c.chips.toggleAttribute('data-many', entries.length > 3);   // 시리즈가 많으면 칩 대신 '시리즈 N개' 한 개로 요약
  const anyMarker = entries.some(([, s]) => state.markerCol[s.dataset_id] && !state.hiddenDs.has(s.dataset_id));
  const mkBtn = $('.chart-mk', c.el); if (mkBtn) { mkBtn.hidden = !anyMarker; mkBtn.setAttribute('aria-pressed', String(c.mk)); }
  c.chips.innerHTML = (entries.length ? `<button type="button" class="chips-sum" data-act="edit" title="시리즈 편집">시리즈 ${entries.length}개</button>` : '') + entries.map(([key, s]) => {
    const ds = dsById(s.dataset_id), off = !ds || state.hiddenDs.has(s.dataset_id);
    const dup = entries.filter(([, x]) => x.column === s.column).length > 1;
    const tags = (state.sync[s.dataset_id] ? '<em class="tag on" title="마커 기준 시간 맞춤 적용 중">정렬</em>' : '') + (hasXf(s) ? '<em class="tag on" title="이동/배율 적용 중">변환</em>' : '');
    return `<span class="chip-s${off ? ' off' : ''}" style="--c:${s.color || `var(--s${(colorIdx(key) % 8) + 1})`}" title="${esc((ds ? ds.name : '?') + ' · ' + s.column)}${off ? ' (데이터셋 표시 꺼짐)' : ''}">
      <i class="sw" aria-hidden="true"></i><button type="button" class="chip-edit cn" data-key="${esc(key)}" aria-label="${esc(s.column)} 편집">${esc(s.column)}${dup && ds ? ` <small>${esc(shortName(ds.name))}</small>` : ''}${tags}</button>
      <button type="button" class="chip-y" data-key="${esc(key)}" aria-label="${esc(s.column)}: ${s.yAxis === 'y2' ? '오른쪽(Y2)' : '왼쪽(Y1)'} 축, 누르면 전환">${s.yAxis.toUpperCase()}</button>
      <button type="button" class="chip-x" data-key="${esc(key)}" aria-label="${esc(s.column)} 제거"><span class="svg-x">${icon('x')}</span></button>
    </span>`;
  }).join('');
}

/* 레이아웃/선택 상태를 브라우저에 저장. 데이터셋은 id가 서버 재시작마다 바뀌므로 파일 경로로 기억한다. */
const num = (v, d) => (v !== null && v !== '' && v !== undefined && Number.isFinite(+v) ? +v : d);
function cleanCfg(s) {          // 저장 파일/가져온 JSON을 믿지 않고 값을 다시 검증한다
  const o = { column: String(s.column), yAxis: s.yAxis === 'y2' ? 'y2' : 'y1' };
  if (typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color)) o.color = s.color;
  if (num(s.width, 0) > 0) o.width = Math.min(6, num(s.width, 0));
  if (num(s.xshift, 0)) o.xshift = num(s.xshift, 0);
  if (num(s.xscale, 1) > 0 && num(s.xscale, 1) !== 1) o.xscale = num(s.xscale, 1);
  if (num(s.yscale, 1) !== 1) o.yscale = num(s.yscale, 1);
  if (num(s.yoffset, 0)) o.yoffset = num(s.yoffset, 0);
  return o;
}
function cleanOpts(o) {
  const d = defaultOpts(), r = { ...d };
  if (!o) return r;
  if (['raw', 'minmax', 'zscore'].includes(o.norm)) r.norm = o.norm;
  if (['none', 'sma', 'ema'].includes(o.smooth)) r.smooth = o.smooth;
  r.smoothWin = Math.min(500, Math.max(2, num(o.smoothWin, d.smoothWin)));
  r.anom = !!o.anom;
  if (['zscore', 'iqr'].includes(o.anomMethod)) r.anomMethod = o.anomMethod;
  r.anomThresh = Math.min(10, Math.max(1, num(o.anomThresh, d.anomThresh)));
  if ([500, 1000, 2000].includes(+o.buckets)) r.buckets = +o.buckets;
  return r;
}
function dashSnapshot() {
  return {
    active: state.charts.findIndex((c) => c.id === state.activeId),
    hidden: [...state.hiddenDs].map((id) => dsById(id)?.path).filter(Boolean),
    charts: state.charts.map((c) => {
      const n = c.el?.gridstackNode || {};
      const cur = Object.values(c.series).map((s) => { const { dataset_id, ...cfg } = s; return { ...cfg, path: dsById(dataset_id)?.path }; }).filter((s) => s.path);
      return { title: c.title, x: n.x, y: n.y, w: n.w, h: n.h, opts: c.opts, hlines: c.hlines, spans: c.spans, mk: c.mk, series: [...cur, ...(c.orphans || [])] };
    }),
  };
}
let saveT;
const saveDash = () => { clearTimeout(saveT); saveT = setTimeout(() => store.set('dash', dashSnapshot()), 250); };

function clearCharts() {
  state.charts.forEach((c) => { inflight['explorer:' + c.id]?.abort(); plotRO.unobserve(c.plot); Plotly.purge(c.plot); });
  grid.removeAll(); state.charts = []; state.activeId = null;
}
function applyDash(d, { replace = false } = {}) {
  if (replace) clearCharts();
  const byPath = {};
  state.datasets.forEach((ds) => { if (!(ds.path in byPath)) byPath[ds.path] = ds.id; });
  if (d && Array.isArray(d.charts) && d.charts.length) {
    d.charts.slice(0, 24).forEach((sc) => {
      const series = {}, orphans = [];
      (Array.isArray(sc.series) ? sc.series : []).forEach((s) => {
        if (!s || typeof s.path !== 'string' || typeof s.column !== 'string') return;
        const cfg = cleanCfg(s), id = byPath[s.path];
        if (!id || !dsById(id).columns.includes(s.column)) { orphans.push({ ...cfg, path: s.path }); return; }   // 파일이 아직 연결되지 않음: 보관했다가 연결되면 복원
        series[keyOf(id, s.column)] = { ...cfg, dataset_id: id };
      });
      const clean = (arr, f) => (Array.isArray(arr) ? arr.map(f).filter(Boolean).slice(0, 50) : []);
      addChart({
        title: typeof sc.title === 'string' ? sc.title.slice(0, 40) : undefined, series, orphans, activate: false, opts: cleanOpts(sc.opts), mk: sc.mk !== false,
        hlines: clean(sc.hlines, (h) => (Number.isFinite(+h.y) ? { y: +h.y, label: String(h.label || '').slice(0, 40) } : null)),
        spans: clean(sc.spans, (h) => (Number.isFinite(+h.x0) && Number.isFinite(+h.x1) ? { x0: +h.x0, x1: +h.x1, label: String(h.label || '').slice(0, 40) } : null)),
        pos: Number.isFinite(sc.w) ? { x: sc.x, y: sc.y, w: sc.w, h: sc.h } : null,
      });
    });
    (d.hidden || []).forEach((p) => { if (byPath[p]) state.hiddenDs.add(byPath[p]); });
    setActive((state.charts[d.active] || state.charts[0]).id);
  } else addChart({ pos: { w: 12, h: DEF_H } });
}
const restoreDash = () => applyDash(store.get('dash', null));

function initDashboard() {
  GridStack.renderCB = (el, w) => { el.innerHTML = w.content || ''; };   // 패널 HTML은 panelHTML()이 이스케이프해서 만든다
  grid = GridStack.init({
    column: 12, cellHeight: 40, margin: 8, float: false, animate: true,
    draggable: { handle: '.chart-head' }, resizable: { handles: 'e, se, s, sw, w' },
  }, '#chartGrid');
  grid.on('change', saveDash);
  grid.on('dragstart resizestart', () => document.body.classList.add('grid-busy'));
  grid.on('dragstop resizestop', () => { document.body.classList.remove('grid-busy'); $$('.js-plotly-plot').forEach((el) => Plotly.Plots.resize(el)); });

  const root = $('#chartGrid');
  const cardOf = (t) => t.closest('.chart-card') || t.closest('.grid-stack-item')?.querySelector('.chart-card');   // 크기 조절 핸들을 잡아도 그 차트가 대상이 된다
  root.addEventListener('pointerdown', (e) => { const card = cardOf(e.target); if (card) setActive(card.dataset.chart); }, true);
  root.addEventListener('focusin', (e) => { const card = cardOf(e.target); if (card) setActive(card.dataset.chart); });
  root.addEventListener('click', (e) => {
    const card = cardOf(e.target); if (!card) return;
    const c = chartById(card.dataset.chart); if (!c) return;
    const x = e.target.closest('.chip-x'), y = e.target.closest('.chip-y');
    if (x) {
      delete c.series[x.dataset.key]; pruneColors(); renderChips(c); syncRow(x.dataset.key); refreshActiveUI(); scheduleRender([c.id]); saveDash();
      refreshDrawer('chart', c.id);
    } else if (y) {
      const s = c.series[y.dataset.key]; if (!s) return;
      s.yAxis = s.yAxis === 'y1' ? 'y2' : 'y1'; renderChips(c); if (c.id === state.activeId) syncRow(y.dataset.key); scheduleRender([c.id]); saveDash();
      refreshDrawer('chart', c.id);
    } else if (e.target.closest('.chip-edit')) {
      openDrawer('chart', { id: c.id, tab: 'series', key: e.target.closest('.chip-edit').dataset.key });
    } else if (e.target.closest('.chips-sum, .chart-edit')) {
      openDrawer('chart', { id: c.id, tab: 'series' });
    } else if (e.target.closest('.chart-mk')) {
      c.mk = !c.mk; renderChips(c); scheduleRender([c.id]); saveDash();
    } else if (e.target.closest('.chart-csv')) {
      exportCsv(c);
    } else if (e.target.closest('.add-series')) {
      setActive(c.id); sidebarApi.open(); sidebarApi.openSection('datasets'); $('#globalFilter').focus();
    } else if (e.target.closest('.chart-dup')) duplicateChart(c.id);
    else if (e.target.closest('.chart-del')) removeChart(c.id);
    else if (e.target.closest('.chart-reset')) resetZoom(linked(c));
    else if (e.target.closest('.chart-full')) {
      if (document.fullscreenElement === c.card) document.exitFullscreen();
      else if (c.card.requestFullscreen) c.card.requestFullscreen().catch(() => toast('이 브라우저에서는 전체 화면을 열 수 없습니다.', 'error'));
      else toast('이 브라우저에서는 전체 화면을 지원하지 않습니다.', 'error');
    }
  });
  document.addEventListener('fullscreenchange', () => {      // 전체 화면 종료는 브라우저가 Esc로 처리: 버튼 모양만 맞춘다
    state.charts.forEach((c) => {
      const on = document.fullscreenElement === c.card, b = $('.chart-full', c.card);
      b.innerHTML = icon(on ? 'shrink' : 'expand'); b.title = on ? '전체 화면 닫기' : '이 차트를 전체 화면으로 보기'; b.setAttribute('aria-label', b.title);
    });
  });
  root.addEventListener('input', (e) => {
    const t = e.target.closest('.chart-title'); if (!t) return;
    const c = chartById(cardOf(t).dataset.chart);
    c.title = t.value.trim() || c.title;
    renderTargetSelect(); updateScope(); renderStatsTable(); saveDash();
  });
  root.addEventListener('keydown', (e) => {      // 손잡이에 포커스를 두고 방향키: 이동, Shift+방향키: 크기 조절
    const g = e.target.closest('.grip'); if (!g || !e.key.startsWith('Arrow')) return;
    const c = chartById(cardOf(g).dataset.chart), n = c && c.el.gridstackNode; if (!n) return;
    e.preventDefault();
    const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    let { x, y, w, h } = n;
    if (e.shiftKey) { w = clamp(w + dx, 2, 12 - x); h = Math.max(3, h + dy); } else { x = clamp(x + dx, 0, 12 - w); y = Math.max(0, y + dy); }
    grid.update(c.el, { x, y, w, h }); saveDash();
  });
  root.addEventListener('focusout', (e) => {          // 비워 둔 채 나가면 이름 복원
    const t = e.target.closest('.chart-title'); if (t && !t.value.trim()) t.value = chartById(cardOf(t).dataset.chart).title;
  });

  $('#btnAddChart').addEventListener('click', () => {
    const c = addChart({});
    c.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    sidebarApi.open(); toast(`“${c.title}”을(를) 추가했습니다. 왼쪽에서 컬럼을 체크해 시리즈를 넣으세요.`);
  });
  $$('.seg [data-cols]').forEach((b) => b.addEventListener('click', () => {
    const n = +b.dataset.cols, w = 12 / n, h = chartHeight();
    const pos = (c) => c.el.gridstackNode || { x: 0, y: 0 };
    const visual = [...state.charts].sort((p, q) => pos(p).y - pos(q).y || pos(p).x - pos(q).x);   // 지금 보이는 순서 유지
    grid.batchUpdate();
    visual.forEach((c, i) => grid.update(c.el, { x: (i % n) * w, y: Math.floor(i / n) * h, w, h }));
    grid.batchUpdate(false); saveDash();
  }));
  $$('.seg [data-h]').forEach((b) => b.addEventListener('click', () => {
    const h = +b.dataset.h; store.set('chartH', h);
    grid.batchUpdate(); state.charts.forEach((c) => grid.update(c.el, { h })); grid.batchUpdate(false); saveDash();
  }));
  const sync = $('#chkSync'); sync.checked = state.syncZoom;
  sync.addEventListener('change', () => { state.syncZoom = sync.checked; store.set('syncZoom', sync.checked); });
  $('#btnResetZoom').addEventListener('click', () => resetZoom(state.charts));
}
const chartHeight = () => store.get('chartH', DEF_H);

/* ─────────────── 차트 공통 ─────────────── */
function plotBase() {
  const axis = { gridcolor: css('--grid'), zerolinecolor: css('--grid'), linecolor: css('--border-strong'), tickfont: { color: css('--text-2') }, title: { font: { color: css('--text-2') } } };
  return {
    paper_bgcolor: css('--surface'), plot_bgcolor: css('--plot-bg'),      // 투명이면 내보낸 PNG가 흰 배경에서 글자가 안 보인다
    font: { color: css('--text-2'), size: 12, family: getComputedStyle(document.body).fontFamily },
    hoverlabel: { bgcolor: css('--field'), bordercolor: css('--border-strong'), font: { color: css('--text') } },
    modebar: { bgcolor: 'transparent', color: css('--text-3'), activecolor: css('--accent') },
    legend: { font: { color: css('--text-2') } },
    axis,
  };
}
const PLOT_CFG = { responsive: true, displaylogo: false, scrollZoom: true, modeBarButtonsToRemove: ['select2d', 'lasso2d'], toImageButtonOptions: { filename: 'ts-studio-chart', scale: 2 } };

function showEmpty(el, kind, c) {
  const files = c ? [...new Set(c.orphans.map((o) => o.path.split(/[\\/]/).pop()))] : [];
  const msg = {
    orphans: { h: `연결이 끊긴 파일 ${files.length}개`, p: `서버가 다시 시작되어 ${esc(files.slice(0, 4).join(', '))}${files.length > 4 ? ' 외' : ''}의 시리즈가 보관 중입니다. 같은 경로로 다시 연결하면 차트가 그대로 돌아옵니다.`, act: ['reconnect', '다시 연결'] },
    nodata: { h: '먼저 데이터를 연결하세요', p: '왼쪽에서 파일 경로를 연결하거나 CSV · TSV · Parquet 파일을 끌어다 놓으면 됩니다. 바로 둘러보려면 샘플 데이터를 불러오세요.', btn: true },
    noseries: { h: '이 차트에 시리즈가 없습니다', p: '왼쪽 데이터셋에서 컬럼을 체크하면 대상 차트에 추가됩니다. 단위가 다른 컬럼은 Y2 버튼으로 오른쪽 축에 배치할 수 있어요.' },
    allhidden: { h: '표시 중인 시리즈가 없습니다', p: '이 차트의 시리즈가 속한 데이터셋의 “표시”가 꺼져 있습니다. 왼쪽에서 “표시”를 켜면 나타납니다.' },
    need2: { h: '시리즈를 2개 이상 선택하세요', p: '상관관계는 대상 차트의 시리즈끼리 비교합니다. 왼쪽에서 컬럼을 하나 더 체크해 주세요.' },
  }[kind];
  const act = msg.act || (msg.btn && ['sample', '샘플 데이터 불러오기']);
  el.innerHTML = `<h4>${msg.h}</h4><p>${msg.p}</p>${act ? `<div class="row"><button type="button" class="btn btn-primary" data-act="${act[0]}">${act[1]}</button></div>` : ''}`;
  el.hidden = false;
}
function toggleEmpty(plot, empty, need = 1) {
  const ac = activeChart(), n = getActiveSpecs().length;
  const kind = !state.datasets.length ? 'nodata' : !ac || !Object.keys(ac.series).length ? 'noseries' : n === 0 ? 'allhidden' : n < need ? 'need2' : null;
  if (kind) { Plotly.purge(plot); plot.hidden = true; showEmpty(empty, kind); return true; }
  empty.hidden = true; plot.hidden = false; return false;
}
document.addEventListener('click', (e) => { if (e.target.closest('[data-act="sample"]')) loadSample(); else if (e.target.closest('[data-act="reconnect"]')) reconnectOrphans(); });
// 보관 중인 시리즈의 파일을 저장된 경로로 한 번에 다시 연결한다.
async function reconnectOrphans() {
  const paths = [...new Set(state.charts.flatMap((c) => c.orphans.map((o) => o.path)))], failed = [];
  for (const path of paths) { try { await post('/api/datasets/register-path', { path }); } catch { failed.push(path); } }
  await refreshDatasets(); renderActiveTab(); saveDash();
  if (failed.length) toast(`다시 연결하지 못한 파일 ${failed.length}개 (옮겨졌거나 삭제됨): ${failed.join(', ')}`, 'error', 15000);
  else toast(`${paths.length}개 파일을 다시 연결했습니다.`, 'success');
}

/* ─────────────── 탭 1: 시계열 탐색기 (차트 여러 개) ─────────────── */
const renderExplorer = () => renderCharts(null);
const renderCharts = (ids) => Promise.all(state.charts.filter((c) => !ids || ids.includes(c.id)).map(renderChart));

// 줌 연동이 켜져 있으면 시간축 종류가 같은 차트끼리 같은 구간을 공유한다.
const linked = (c) => (state.syncZoom ? state.charts.filter((t) => !t.xType || !c.xType || t.xType === c.xType) : [c]);
function resetZoom(targets) { targets.forEach((t) => { t.xMin = t.xMax = null; }); renderCharts(targets.map((t) => t.id)); }

async function renderChart(c) {
  if (!c.plot || !c.plot.isConnected) return;
  const specs = chartSpecs(c);
  if (!specs.length) {
    Plotly.purge(c.plot); c.plot.hidden = true; c._marks = [];
    showEmpty(c.empty, c.orphans.length && !Object.keys(c.series).length ? 'orphans' : !state.datasets.length ? 'nodata' : Object.keys(c.series).length ? 'allhidden' : 'noseries', c);
    c.statRows = []; c.foot.textContent = ''; c.fullSpan = null; setBusy(c.card, false); renderStatsTable(); return;
  }
  c.empty.hidden = true; c.plot.hidden = false;
  const o = c.opts, ac = guarded('explorer:' + c.id); setBusy(c.card, true);
  const t0 = performance.now();
  let data;
  try {
    data = await post('/api/query/timeseries', {
      series: specs, x_min: c.xMin, x_max: c.xMax, max_buckets: o.buckets, normalization: o.norm,
      smoothing: o.smooth, smoothing_window: o.smoothWin,
      anomaly_enabled: o.anom, anomaly_method: o.anomMethod, anomaly_threshold: o.anomThresh,
      marker_columns: markerColsFor(specs),
    }, ac.signal);
  } catch (e) { if (e.name !== 'AbortError') { setBusy(c.card, false); toast(`${c.title}: ${e.message}`, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(c.card, false);
  const elapsed = Math.round(performance.now() - t0);
  if (c.id === state.activeId) state.lastAnomalies = data.top_anomalies || [];

  const isDt = data.series.length ? data.series[0].x_type === 'datetime' : false;
  const nAll = data.series.length;   // X축을 바꿔 날짜/숫자 축이 섞였으면 첫 시리즈와 같은 종류만 그린다
  data.series = data.series.filter((s) => (s.x_type === 'datetime') === isDt);
  const skipped = nAll - data.series.length;
  // WebGL 화면은 브라우저당 16개 정도라 차트가 많으면 오래된 차트가 지워진다. 점이 많은 차트 6개까지만 WebGL, 나머지는 SVG.
  c._gl = data.series.reduce((n, s) => n + s.returned_points, 0) > 30000 && state.charts.filter((t) => t !== c && t._gl).length < 6;
  const kind = c._gl ? 'scattergl' : 'scatter';
  c.xType = isDt ? 'datetime' : 'other'; c._isDt = isDt;
  const toX = (arr, type) => (type === 'datetime' ? arr.map(toPlotlyX) : arr);
  const toXv = (v) => (isDt ? toPlotlyX(v) : v);
  const traces = []; let hasY2 = false, origin = 0, drawn = 0, anomalies = 0, lo = Infinity, hi = -Infinity;
  const marks = [];

  data.series.forEach((s) => {
    const key = keyOf(s.dataset_id, s.column), cfg = c.series[key];
    const color = sColor(key, cfg), y2 = cfg && cfg.yAxis === 'y2';
    if (y2) hasY2 = true;
    origin += s.total_points; drawn += s.returned_points; anomalies += s.anomaly_total || 0;
    if (s.x.length) { lo = Math.min(lo, s.x[0]); hi = Math.max(hi, s.x[s.x.length - 1]); }
    if (s.markers) s.markers.x.forEach((x, i) => marks.push({ x, label: s.markers.label[i] }));
    traces.push({ type: kind, mode: 'lines', name: `${s.dataset_name} · ${s.column}${y2 ? '  [Y2]' : ''}`, x: toX(s.x, s.x_type), y: s.y, yaxis: y2 ? 'y2' : 'y', line: { color, width: (cfg && cfg.width) || 1.6 } });
    if (s.anomalies_x && s.anomalies_x.length) {
      traces.push({ type: kind, mode: 'markers', name: `${s.column} 이상치 (${s.anomaly_total})`, x: toX(s.anomalies_x, s.x_type), y: s.anomalies_y, yaxis: y2 ? 'y2' : 'y', marker: { color: css('--danger'), size: 9, symbol: 'circle-open', line: { width: 2, color: css('--danger') } } });
    }
  });
  if (c.xMin === null && Number.isFinite(hi - lo)) c.fullSpan = hi - lo;
  c._marks = marks;

  // 마커: 위쪽 가장자리의 다이아몬드(툴팁은 마우스 위치로 직접 계산) + 켜고 끌 수 있는 수직선. 0~1 고정 보조축에 그려 Y 스케일과 무관하다.
  const mx = toX(marks.map((m) => m.x), isDt ? 'datetime' : 'n');
  if (marks.length) {
    const mcolor = css('--accent');
    if (c.mk) {
      const lx = [], ly = []; mx.forEach((x) => { lx.push(x, x, null); ly.push(0, 1, null); });
      traces.push({ type: 'scatter', mode: 'lines', x: lx, y: ly, yaxis: 'y9', line: { color: mcolor, width: 1, dash: 'dot' }, hoverinfo: 'skip', showlegend: false });
    }
    traces.push({ type: 'scatter', mode: 'markers', x: mx, y: mx.map(() => 0.985), yaxis: 'y9', marker: { symbol: 'diamond', size: 8, color: mcolor }, hoverinfo: 'skip', showlegend: false });
  }

  // 기준선 · 구간 음영
  const shapes = [], annotations = [];
  c.hlines.forEach((h) => {
    shapes.push({ type: 'line', xref: 'paper', x0: 0, x1: 1, yref: 'y', y0: h.y, y1: h.y, line: { color: css('--danger'), width: 1.2, dash: 'dash' } });
    if (h.label) annotations.push({ xref: 'paper', x: 1, xanchor: 'right', yref: 'y', y: h.y, yanchor: 'bottom', text: esc(h.label), showarrow: false, font: { size: 10, color: css('--danger') } });
  });
  c.spans.forEach((sp) => {
    shapes.push({ type: 'rect', xref: 'x', x0: toXv(sp.x0), x1: toXv(sp.x1), yref: 'paper', y0: 0, y1: 1, fillcolor: css('--accent'), opacity: 0.14, line: { width: 0 }, layer: 'below' });
    if (sp.label) annotations.push({ xref: 'x', x: toXv(sp.x0), xanchor: 'left', yref: 'paper', y: 0, yanchor: 'bottom', text: esc(sp.label), showarrow: false, font: { size: 10, color: css('--text-2') } });
  });
  const labelMarks = c.mk && marks.length > 0 && marks.length <= 8;
  if (labelMarks) marks.forEach((m, i) => annotations.push({ xref: 'x', x: mx[i], xanchor: 'left', yref: 'paper', y: 1, yanchor: 'bottom', yshift: (i % 2) * 12, text: esc(String(m.label).slice(0, 28)), showarrow: false, font: { size: 10, color: css('--text-2') } }));   // 가까운 마커 라벨이 겹치지 않게 엇갈려 배치

  const base = plotBase();
  const normLabel = { raw: '', minmax: 'Min-Max 정규화 (0~1)', zscore: 'Z-Score' }[o.norm];
  const rangeSet = c.xMin !== null && c.xMax !== null;
  const layout = {
    paper_bgcolor: base.paper_bgcolor, plot_bgcolor: base.plot_bgcolor, font: base.font, hoverlabel: base.hoverlabel, modebar: base.modebar,
    hovermode: 'x unified', dragmode: 'zoom', showlegend: false,        // 이름·색·축은 패널 머리의 칩이 대신 보여준다
    margin: { l: 56, r: hasY2 ? 56 : 16, t: labelMarks ? (marks.length > 1 ? 38 : 26) : 14, b: 40 },
    shapes, annotations,
    xaxis: { ...base.axis, type: isDt ? 'date' : 'linear', ...(rangeSet ? { range: [toXv(c.xMin), toXv(c.xMax)], autorange: false } : { autorange: true }) },
    yaxis: { ...base.axis, title: { text: normLabel || (hasY2 ? 'Y1' : ''), font: { color: css('--text-2') } } },
    ...(hasY2 ? { yaxis2: { ...base.axis, overlaying: 'y', side: 'right', showgrid: false, title: { text: normLabel || 'Y2', font: { color: css('--text-2') } } } } : {}),
    ...(marks.length ? { yaxis9: { overlaying: 'y', range: [0, 1], visible: false, fixedrange: true } } : {}),
  };

  c._suppress = true;
  await Plotly.react(c.plot, traces, layout, PLOT_CFG);
  c._suppress = false;
  bindZoom(c); bindMarkerTip(c);

  const rangeTxt = rangeSet ? `${fmtX(c.xMin, isDt ? 'datetime' : 'n')} ~ ${fmtX(c.xMax, isDt ? 'datetime' : 'n')}` : '전체 구간';
  c.foot.textContent = `${rangeTxt} · 원본 ${origin.toLocaleString()} → 표시 ${drawn.toLocaleString()} 포인트${anomalies ? ` · 이상치 ${anomalies.toLocaleString()}` : ''}${marks.length ? ` · 마커 ${marks.length}` : ''}${skipped ? ` · X축 종류가 달라 ${skipped}개 제외` : ''}${drawn > 1 && lo === hi ? ' · X축 값이 모두 같습니다: 왼쪽 데이터셋의 X축을 다른 컬럼으로 바꾸세요' : ''}${c.orphans.length ? ` · 연결 끊긴 시리즈 ${c.orphans.length}` : ''} · ${elapsed}ms`;
  c.statRows = data.series.filter((s) => s.stats).map((s) => { const key = keyOf(s.dataset_id, s.column); return { label: `${s.dataset_name} · ${s.column}`, color: sColor(key, c.series[key]), st: s.stats }; });
  renderStatsTable();
}

// 마커 툴팁: 수직선 위 어디든(±6px) 마우스를 올리면 그 문자열을 보여준다. hovermode와 무관하게 동작한다.
function bindMarkerTip(c) {
  if (c._tipBound) return;
  c._tipBound = true;
  const body = c.plot.parentElement, tip = document.createElement('div');
  tip.className = 'mk-tip'; tip.hidden = true; body.append(tip);
  c.plot.addEventListener('mouseleave', () => { tip.hidden = true; });
  c.plot.addEventListener('mousemove', (e) => {
    const xa = c.plot._fullLayout && c.plot._fullLayout.xaxis;
    if (!xa || !c._marks.length || e.buttons) { tip.hidden = true; return; }
    const r = c.plot.getBoundingClientRect(), px = e.clientX - r.left - xa._offset;
    if (px < -4 || px > xa._length + 4) { tip.hidden = true; return; }
    const hits = c._marks.filter((m) => Math.abs(xa.l2p(m.x) - px) <= 6).slice(0, 4);
    if (!hits.length) { tip.hidden = true; return; }
    tip.innerHTML = hits.map((m) => `<b>${esc(m.label)}</b><span>${esc(fmtX(m.x, c._isDt ? 'datetime' : 'n'))}</span>`).join('');
    const br = body.getBoundingClientRect();
    tip.style.left = Math.min(e.clientX - br.left + 14, br.width - 200) + 'px'; tip.style.top = (e.clientY - br.top + 14) + 'px';
    tip.hidden = false;
  });
}

async function exportCsv(c) {
  const specs = chartSpecs(c);
  if (!specs.length) { toast('내보낼 시리즈가 없습니다.', 'error'); return; }
  try {
    const res = await fetch('/api/export/csv', { method: 'POST', headers: JSON_H, body: JSON.stringify({ series: specs, x_min: c.xMin, x_max: c.xMax }) });
    if (!res.ok) { let d = null; try { d = await res.json(); } catch { /* 본문 없음 */ } throw new Error(errText(d) || `내보내기 실패 (${res.status})`); }
    downloadBlob(await res.blob(), `${c.title.replace(/[\\/:*?"<>|]/g, '_')}.csv`);
    const cut = res.headers.get('X-Truncated');
    if (cut) { toast(`행이 너무 많아 앞 ${(+cut).toLocaleString()}행만 저장했습니다. 구간을 좁혀 나눠 내보내 주세요.`, 'error', 15000); return; }
    toast(`CSV로 내보냈습니다 (현재 구간의 원본 행, 시간 맞춤·이동·배율 반영): ${c.title}`, 'success');
  } catch (e) { toast(e.message, 'error'); }
}
function downloadBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function renderStatsTable() {
  const rows = state.charts.flatMap((c) => c.statRows.map((r) => ({ ...r, chart: c.title })));
  $('#statsBody').innerHTML = rows.length ? rows.map((r) => `<tr>
      <td><span class="name-cell"><span class="sw" style="background:${r.color};border-color:transparent"></span>${esc(r.chart)} · ${esc(r.label)}</span></td>
      <td>${r.st.count.toLocaleString()}</td><td>${fmtNum(r.st.mean)}</td><td>${fmtNum(r.st.std)}</td><td>${fmtNum(r.st.min)}</td>
      <td>${fmtNum(r.st.p50)}</td><td>${fmtNum(r.st.p95)}</td><td>${fmtNum(r.st.p99)}</td><td>${fmtNum(r.st.max)}</td>
      <td class="${r.st.anomalies ? 'danger' : ''}">${r.st.anomalies.toLocaleString()}</td></tr>`).join('')
    : '<tr><td colspan="10" class="empty-cell">표시 중인 시리즈가 없거나 현재 구간에 데이터가 없습니다.</td></tr>';
}

function bindZoom(c) {
  if (c._zoomBound) return;
  c._zoomBound = true;
  let timer;
  c.plot.on('plotly_relayout', (ev) => {
    if (c._suppress) return;
    let range = null;
    if (!ev['xaxis.autorange']) {
      const r0 = ev['xaxis.range[0]'] ?? ev['xaxis.range']?.[0], r1 = ev['xaxis.range[1]'] ?? ev['xaxis.range']?.[1];
      if (r0 === undefined || r1 === undefined) return;      // y축 조작 등은 재조회 불필요
      const a = parseX(r0), b = parseX(r1);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return;
      range = [Math.min(a, b), Math.max(a, b)];
    }
    const targets = linked(c);
    targets.forEach((t) => { t.xMin = range ? range[0] : null; t.xMax = range ? range[1] : null; });
    clearTimeout(timer); timer = setTimeout(() => renderCharts(targets.map((t) => t.id)), 140);
  });
}

/* ─────────────── 탭 2: 분포 · 이상치 ─────────────── */
async function fetchAnomalies() {
  const o = activeChart() && activeChart().opts;
  if (!o || !o.anom || !getActiveSpecs().length) { state.lastAnomalies = []; return; }
  const ac = guarded('anom');
  try {
    const d = await post('/api/query/timeseries', {
      series: getActiveSpecs(), ...rangeOf(), max_buckets: 100,
      anomaly_enabled: true, anomaly_method: o.anomMethod, anomaly_threshold: o.anomThresh, normalization: o.norm,
    }, ac.signal);
    state.lastAnomalies = d.top_anomalies || [];
  } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'error'); }
}

async function renderDistribution() {
  const chart = $('#histChart'), card = $('#distCard');
  if (toggleEmpty(chart, $('#emptyDist'))) {
    $('#distBody').innerHTML = '<tr><td colspan="8" class="empty-cell">선택한 시리즈가 없습니다.</td></tr>';
    renderAnomalyTable(); return;
  }
  const ac = guarded('dist'); setBusy(card, true);
  let res;
  try {
    [res] = await Promise.all([post('/api/query/distribution', { series: getActiveSpecs(), ...rangeOf(), bins: 50 }, ac.signal), fetchAnomalies()]);
  } catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);

  const dists = res.distributions, n = dists.length, cols = n > 1 ? 2 : 1, rows = Math.ceil(n / cols);
  const base = plotBase();
  chart.style.height = Math.max(380, rows * 270 + 40) + 'px';
  const layout = {
    paper_bgcolor: base.paper_bgcolor, plot_bgcolor: base.plot_bgcolor, font: base.font, hoverlabel: base.hoverlabel, modebar: base.modebar,
    showlegend: false, bargap: 0.04, margin: { l: 55, r: 20, t: 36, b: 40 },
    grid: { rows, columns: cols, pattern: 'independent', xgap: 0.1, ygap: 0.28 }, annotations: [],
  };
  const traces = dists.map((d, i) => {
    const k = i + 1, sfx = k === 1 ? '' : String(k);
    layout['xaxis' + sfx] = { ...base.axis }; layout['yaxis' + sfx] = { ...base.axis, title: { text: '행 수', font: { color: css('--text-2') } } };
    layout.annotations.push({ text: esc(d.label), xref: `x${sfx} domain`, yref: `y${sfx} domain`, x: 0, y: 1, xanchor: 'left', yanchor: 'bottom', yshift: 6, showarrow: false, font: { color: css('--text'), size: 12 } });
    return { type: 'bar', name: d.label, x: d.centers, y: d.counts, xaxis: 'x' + sfx, yaxis: 'y' + sfx, marker: { color: colorForLabel(d.label, i) } };
  });
  await Plotly.react(chart, traces, layout, PLOT_CFG);
  Plotly.Plots.resize(chart);

  $('#distBody').innerHTML = dists.map((d) => `<tr><td>${esc(d.label)}</td>${['min', 'q1', 'median', 'q3', 'max', 'mean', 'sd'].map((k) => `<td>${fmtNum(d.box[k])}</td>`).join('')}</tr>`).join('');
  renderAnomalyTable();
}

function renderAnomalyTable() {
  const body = $('#anomBody');
  if (!state.lastAnomalies.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty-cell">${activeChart() && activeChart().opts.anom ? '이 구간에서 탐지된 이상치가 없습니다.' : '왼쪽 옵션에서 “이상치 자동 탐지”를 켜면 여기에 심각도 순으로 표시됩니다.'}</td></tr>`;
    return;
  }
  body.innerHTML = state.lastAnomalies.map((a, i) => `
    <tr class="jump" tabindex="0" data-i="${i}" title="이 지점으로 확대">
      <td class="txt">${esc(a.dataset_name)}</td><td class="txt"><b>${esc(a.column)}</b></td>
      <td>${esc(fmtX(a.x, a.x_type))}</td><td>${fmtNum(a.raw_val)}</td><td class="danger">${a.score}</td></tr>`).join('');
}
function jumpToAnomaly(i) {
  const a = state.lastAnomalies[i], c = activeChart(); if (!a || !c) return;
  const half = Math.max(1, (c.fullSpan || (a.x_type === 'datetime' ? 3600000 : 1000)) * 0.01);
  linked(c).forEach((t) => { t.xMin = a.x - half; t.xMax = a.x + half; });
  setTab('explorer');
}
function initAnomalyTable() {
  const body = $('#anomBody');
  body.addEventListener('click', (e) => { const tr = e.target.closest('tr.jump'); if (tr) jumpToAnomaly(+tr.dataset.i); });
  body.addEventListener('keydown', (e) => { const tr = e.target.closest('tr.jump'); if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); jumpToAnomaly(+tr.dataset.i); } });
}

/* ─────────────── 탭 3: 상관관계 ─────────────── */
async function renderCorrelation() {
  const chart = $('#corrChart'), card = $('#corrCard');
  if (toggleEmpty(chart, $('#emptyCorr'), 2)) return;
  const ac = guarded('corr'); setBusy(card, true);
  let res;
  try { res = await post('/api/query/correlation', { series: getActiveSpecs(), ...rangeOf() }, ac.signal); }
  catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);

  const { labels, matrix } = res, base = plotBase();
  const short = labels.map((l) => (l.length > 34 ? l.slice(0, 16) + '…' + l.slice(-16) : l));
  const annotations = [];
  matrix.forEach((row, y) => row.forEach((v, x) => annotations.push({ x: short[x], y: short[y], text: v == null ? '–' : v.toFixed(2), showarrow: false, font: { size: 13, color: v == null ? css('--text-3') : Math.abs(v) > 0.55 ? '#fff' : '#1b1b1b' } })));
  const n = labels.length;
  chart.style.height = Math.max(380, n * 64 + 180) + 'px';
  await Plotly.react(chart, [{
    type: 'heatmap', z: matrix, x: short, y: short, zmin: -1, zmax: 1, colorscale: 'RdBu', reversescale: true,
    hovertemplate: '%{y}<br>↔ %{x}<br>r = %{z:.3f}<extra></extra>', hoverongaps: false,   // 빈 칸: 겹치는 시간이 없거나 값이 일정해 계산할 수 없음
    colorbar: { thickness: 12, tickfont: { color: css('--text-2') }, outlinewidth: 0 },
  }], {
    paper_bgcolor: base.paper_bgcolor, plot_bgcolor: base.plot_bgcolor, font: base.font, hoverlabel: base.hoverlabel, modebar: base.modebar,
    margin: { l: 220, r: 20, t: 20, b: 140 }, annotations,
    xaxis: { ...base.axis, tickangle: -35, automargin: true }, yaxis: { ...base.axis, autorange: 'reversed', automargin: true },
  }, PLOT_CFG);
  Plotly.Plots.resize(chart);
}

/* ─────────────── 탭 4: FFT ─────────────── */
async function renderFFT() {
  const chart = $('#fftChart'), card = $('#fftCard');
  if (toggleEmpty(chart, $('#emptyFft'))) { $('#fftBody').innerHTML = ''; return; }
  const ac = guarded('fft'); setBusy(card, true);
  let res;
  try { res = await post('/api/query/fft', { series: getActiveSpecs(), ...rangeOf(), window: $('#selFftWin').value, remove_mean: $('#chkFftMean').checked }, ac.signal); }
  catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);

  const base = plotBase(), spectra = res.spectra;
  if (!spectra.length) { Plotly.purge(chart); chart.hidden = true; $('#emptyFft').innerHTML = '<h4>스펙트럼을 계산할 수 없습니다</h4><p>유효한 데이터가 16개 미만이거나 선택한 구간이 너무 짧습니다.</p>'; $('#emptyFft').hidden = false; $('#fftBody').innerHTML = ''; return; }
  const traces = spectra.map((s, i) => ({ type: 'scatter', mode: 'lines', name: s.label, x: s.freqs, y: s.mags, line: { color: colorForLabel(s.label, i), width: 1.6 } }));
  await Plotly.react(chart, traces, {
    paper_bgcolor: base.paper_bgcolor, plot_bgcolor: base.plot_bgcolor, font: base.font, hoverlabel: base.hoverlabel, modebar: base.modebar,
    margin: { l: 60, r: 20, t: 36, b: 48 }, hovermode: 'x unified', legend: { orientation: 'h', y: 1.1, font: base.legend.font },
    xaxis: { ...base.axis, type: $('#chkFftLog').checked ? 'log' : 'linear', title: { text: spectra[0].unit, font: { color: css('--text-2') } } },
    yaxis: { ...base.axis, title: { text: '진폭', font: { color: css('--text-2') } } },
  }, PLOT_CFG);
  $('#fftBody').innerHTML = spectra.map((s) => `<tr><td><b>${esc(s.label)}</b></td><td>${fmtDur(s.dt_sec, s.is_time)}</td>${[0, 1, 2].map((i) => {
    const p = s.top_peaks[i]; return `<td>${p ? `${fmtDur(p.period_sec, s.is_time)} <span class="meta">(${p.freq} ${esc(s.unit)})</span>` : '-'}</td>`;
  }).join('')}</tr>`).join('');
}

/* ─────────────── 탭 5: 미리보기 ─────────────── */
async function renderPreview() {
  const sel = $('#selPreviewDs'), wrap = $('#previewWrap'), empty = $('#emptyPreview');
  const keep = state.previewDs && state.datasets.some((d) => d.id === state.previewDs) ? state.previewDs : state.datasets[0]?.id;
  sel.innerHTML = state.datasets.map((d) => `<option value="${esc(d.id)}">${esc(d.name)} (${d.row_count.toLocaleString()}행)</option>`).join('');
  if (!keep) { wrap.hidden = true; $('#pageLabel').textContent = ''; showEmpty(empty, 'nodata'); updatePager(1, 1); return; }
  empty.hidden = true; wrap.hidden = false;
  sel.value = state.previewDs = keep;

  const ac = guarded('preview');
  const ds = dsById(keep);
  const pageSize = 50, totalPages = Math.max(1, Math.ceil(ds.row_count / pageSize));
  state.previewPage = Math.min(Math.max(1, state.previewPage), totalPages);
  let data;
  try { data = await api(`/api/datasets/${keep}/preview?page=${state.previewPage}&page_size=${pageSize}`, { signal: ac.signal }); }
  catch (e) { if (e.name !== 'AbortError') toast(e.message, 'error'); return; }
  if (ac.signal.aborted) return;
  const off = (data.page - 1) * data.page_size;
  $('#pageLabel').textContent = `${data.page.toLocaleString()} / ${totalPages.toLocaleString()} 페이지 · 전체 ${data.total_rows.toLocaleString()}행`;
  $('#previewHead').innerHTML = `<tr><th>#</th>${data.columns.map((c) => `<th>${esc(c)}<small>${{ numeric: '숫자', datetime: '시간', string: '문자' }[data.col_types[c]] || ''}</small></th>`).join('')}</tr>`;
  $('#previewBody').innerHTML = data.rows.map((r, i) => `<tr><td class="meta">${(off + i + 1).toLocaleString()}</td>${r.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('');
  updatePager(data.page, totalPages);
}
function updatePager(page, total) {
  $('#btnFirst').disabled = $('#btnPrevPage').disabled = page <= 1;
  $('#btnNextPage').disabled = $('#btnLast').disabled = page >= total;
  state.previewTotal = total;
}
function initPreview() {
  $('#selPreviewDs').addEventListener('change', (e) => { state.previewDs = e.target.value; state.previewPage = 1; renderPreview(); });
  $('#btnFirst').addEventListener('click', () => { state.previewPage = 1; renderPreview(); });
  $('#btnPrevPage').addEventListener('click', () => { state.previewPage--; renderPreview(); });
  $('#btnNextPage').addEventListener('click', () => { state.previewPage++; renderPreview(); });
  $('#btnLast').addEventListener('click', () => { state.previewPage = state.previewTotal; renderPreview(); });
}

/* ─────────────── 데이터 불러오기: 경로 / 업로드 / 샘플 ─────────────── */
async function registerPath() {
  const inp = $('#inputLocalPath'), path = inp.value.trim();
  if (!path) { toast('파일 경로를 입력해 주세요.', 'error'); inp.focus(); return; }
  try {
    const { dataset } = await withLoading($('#btnRegisterPath'), '연결 중…', () => post('/api/datasets/register-path', { path }));
    inp.value = '';
    rememberPaths([path]);
    await refreshDatasets();
    toast(`연결됨: ${dataset.name} · ${dataset.row_count.toLocaleString()}행`, 'success');
    suggestParquet(dataset);
  } catch (e) { toast(e.message, 'error'); }
}

const rememberPaths = (paths) => store.set('recent', [...new Set([...paths, ...store.get('recent', [])])].slice(0, 12));
function suggestParquet(ds) {
  if (ds.format === 'CSV' && ds.row_count >= 500000) toast(`${ds.name}은(는) ${ds.row_count.toLocaleString()}행입니다. Parquet으로 한 번 변환하면 이후 조회가 훨씬 빨라집니다.`, 'info', 15000, { label: 'Parquet 변환', fn: () => convertToParquet(ds.id) });
}
// 변환하면 데이터셋 id가 바뀌므로 차트·표시·마커·시간 맞춤 설정을 새 id로 옮긴다.
function remapDataset(oldId, newId) {
  state.charts.forEach((c) => {
    Object.entries(c.series).forEach(([k, s]) => {
      if (s.dataset_id !== oldId) return;
      const nk = keyOf(newId, s.column); delete c.series[k]; c.series[nk] = { ...s, dataset_id: newId };
      if (state.colors[k] !== undefined) { state.colors[nk] = state.colors[k]; delete state.colors[k]; }
    });
  });
  [state.hiddenDs, state.collapsedDs].forEach((set) => { if (set.delete(oldId)) set.add(newId); });
  if (state.markerCol[oldId]) { state.markerCol[newId] = state.markerCol[oldId]; delete state.markerCol[oldId]; }
  if (state.sync[oldId]) { state.sync[newId] = state.sync[oldId]; delete state.sync[oldId]; }
  Object.values(state.sync).forEach((sy) => { if (sy.ref === oldId) sy.ref = newId; });
}
async function convertToParquet(id) {
  const ds = dsById(id); if (!ds) return;
  toast(`Parquet으로 변환하는 중… ${ds.name}`, 'info', 3000);
  try {
    const { dataset, replaced } = await post(`/api/datasets/${id}/to-parquet`, {});
    remapDataset(replaced, dataset.id);
    await refreshDatasets();
    persistMarkers(dataset.id); saveDerived(dsById(dataset.id) || dataset); saveDash();
    renderActiveTab(); toast(`변환 완료: ${dataset.name}`, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

let uploading = false;
function uploadFiles(files) {
  const ok = files.filter((f) => ALLOWED_EXT.some((x) => f.name.toLowerCase().endsWith(x)));
  const bad = files.filter((f) => !ok.includes(f));
  if (bad.length) toast(`지원하지 않는 형식이라 제외했습니다: ${bad.map((f) => f.name).join(', ')}`, 'error');
  if (!ok.length) return;
  if (uploading) { toast('업로드가 진행 중입니다. 끝난 뒤 다시 시도해 주세요.'); return; }
  uploading = true;
  const dz = $('#dropzone'), bar = $('#dzBar'), pct = $('#dzPct');
  dz.classList.add('uploading'); $('#dzProgress').hidden = false; bar.style.width = '0'; pct.textContent = '0%';

  const fd = new FormData();
  ok.forEach((f) => fd.append('files', f));
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/datasets/upload');
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const p = Math.round((e.loaded / e.total) * 100); bar.style.width = p + '%'; pct.textContent = p >= 100 ? '처리 중…' : p + '%';
  };
  const done = () => { uploading = false; dz.classList.remove('uploading'); $('#dzProgress').hidden = true; };
  xhr.onerror = () => { done(); toast('업로드 실패: 서버에 연결할 수 없습니다.', 'error'); };
  xhr.onload = async () => {
    done();
    let data = null; try { data = JSON.parse(xhr.responseText); } catch { /* 본문 없음 */ }
    if (xhr.status >= 200 && xhr.status < 300) {
      rememberPaths(data.datasets.map((d) => d.path));
      await refreshDatasets();
      toast(`${data.datasets.length}개 파일을 추가했습니다.`, 'success');
    } else toast(errText(data) || `업로드 실패 (${xhr.status})`, 'error');
  };
  xhr.send(fd);
}

function initUpload() {
  const dz = $('#dropzone'), input = $('#inputUpload');
  dz.addEventListener('click', () => { if (!uploading) input.click(); });
  dz.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && !uploading) { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { uploadFiles([...input.files]); input.value = ''; });

  // 창 어디에 놓아도 업로드된다 (놓친 파일을 브라우저가 열어버리는 것도 방지).
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; document.body.classList.add('is-dragging'); });
  addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) document.body.classList.remove('is-dragging'); });
  addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; document.body.classList.remove('is-dragging');
    uploadFiles([...e.dataTransfer.files]);
  });
}

async function loadSample() {
  try {
    const { datasets } = await withLoading($('#btnSample'), '생성 중…', () => api('/api/datasets/sample?rows=200000', { method: 'POST' }));
    await refreshDatasets();
    const [a, b] = datasets, add = (c, d, col, yAxis = 'y1') => { c.series[keyOf(d.id, col)] = { dataset_id: d.id, column: col, yAxis }; ensureColor(keyOf(d.id, col)); };
    const first = state.charts[0];
    if (state.charts.length === 1 && !Object.keys(first.series).length) {
      // 처음이면 시간축이 정렬된 두 차트로 보여 준다: 온도 / 전력
      first.title = '온도'; $('.chart-title', first.el).value = '온도';
      add(first, a, 'temp_c'); add(first, b, 'temp_c');
      const second = addChart({ title: '전력', pos: { w: 12, h: DEF_H - 2 }, activate: false });
      add(second, a, 'power_w'); add(second, b, 'power_w');
      first.el.gridstackNode && grid.update(first.el, { h: DEF_H - 2 });
      state.charts.forEach(renderChips);
    } else {
      const c = activeChart() || first;
      add(c, a, 'temp_c'); add(c, b, 'temp_c'); add(c, a, 'power_w', 'y2'); renderChips(c);
    }
    state.charts.forEach((c) => { c.opts.anom = true; }); loadOptsToUI();
    syncAllRows(); renderTargetSelect(); updateScope(); refreshActiveUI(); renderActiveTab(); saveDash();
    toast('샘플 데이터(20만 행 × 2)를 불러왔습니다.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

/* ─────────────── 옵션 (대상 차트별) ─────────────── */
function syncOptionStates() {
  const sm = $('#selSmooth').value !== 'none', an = $('#chkAnom').checked, method = $('#selAnomMethod').value;
  $('#inpSmoothWin').disabled = !sm;
  $('#selAnomMethod').disabled = !an; $('#inpAnomThresh').disabled = !an;
  $('#anomNote').textContent = method === 'zscore'
    ? `평균에서 표준편차의 ${$('#inpAnomThresh').value || 3}배 이상 벗어난 값을 이상치로 봅니다.`
    : `Q1 − ${$('#inpAnomThresh').value || 3}×IQR 미만 또는 Q3 + ${$('#inpAnomThresh').value || 3}×IQR 초과를 이상치로 봅니다.`;
}
function loadOptsToUI() {
  const c = activeChart(); if (!c) return;
  const o = c.opts;
  $('#selNorm').value = o.norm; $('#selSmooth').value = o.smooth; $('#inpSmoothWin').value = o.smoothWin;
  $('#chkAnom').checked = o.anom; $('#selAnomMethod').value = o.anomMethod; $('#inpAnomThresh').value = o.anomThresh; $('#selBuckets').value = String(o.buckets);
  syncOptionStates();
}
const readOpts = () => cleanOpts({
  norm: $('#selNorm').value, smooth: $('#selSmooth').value, smoothWin: $('#inpSmoothWin').value, anom: $('#chkAnom').checked,
  anomMethod: $('#selAnomMethod').value, anomThresh: $('#inpAnomThresh').value, buckets: $('#selBuckets').value,
});
function initOptions() {
  ['selNorm', 'selSmooth', 'inpSmoothWin', 'chkAnom', 'selAnomMethod', 'inpAnomThresh', 'selBuckets'].forEach((id) =>
    $('#' + id).addEventListener('change', () => {
      syncOptionStates();
      const c = activeChart(); if (!c) return;
      c.opts = readOpts(); scheduleRender([c.id]); saveDash();
    }));
  $('#inpAnomThresh').addEventListener('input', syncOptionStates);
  $('#btnOptAll').addEventListener('click', () => {
    const c = activeChart(); if (!c) return;
    state.charts.forEach((t) => { t.opts = { ...c.opts }; }); scheduleRender(); saveDash();
    toast('이 옵션을 모든 차트에 적용했습니다.', 'success');
  });
  syncOptionStates();
}

/* ─────────────── 탭 전환 ─────────────── */
const RENDERERS = { explorer: renderExplorer, distribution: renderDistribution, correlation: renderCorrelation, fft: renderFFT, preview: renderPreview };
function renderActiveTab() { updateScope(); return RENDERERS[state.activeTab](); }
function setTab(name, focus = false) {
  state.activeTab = name;
  $$('.tab').forEach((b) => { const on = b.dataset.tab === name; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
  $$('.panel').forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
  renderActiveTab();
}
function initTabs() {
  const tabs = $$('.tab');
  tabs.forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('.tabs').addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement); if (i < 0) return;
    if (e.key === 'ArrowRight') setTab(tabs[(i + 1) % tabs.length].dataset.tab, true);
    else if (e.key === 'ArrowLeft') setTab(tabs[(i - 1 + tabs.length) % tabs.length].dataset.tab, true);
  });
  ['selFftWin', 'chkFftMean', 'chkFftLog'].forEach((id) => $('#' + id).addEventListener('change', renderFFT));
}

/* ─────────────── 시작 ─────────────── */
async function init() {
  $$('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
  initThemeMenu(); initSidebar(); initResizeObserver(); initDashboard(); initDatasetList(); initUpload(); initOptions(); initTabs(); initPreview(); initAnomalyTable(); initTools();
  $('#btnRegisterPath').addEventListener('click', registerPath);
  $('#inputLocalPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') registerPath(); });
  $('#btnSample').addEventListener('click', loadSample);
  api('/api/info').then((d) => { $('#appVersion').textContent = 'v' + d.version; }).catch(() => {});
  try { await refreshDatasets(); } catch (e) { toast(e.message, 'error'); }
  restoreDash();
  renderDatasets(); renderTargetSelect(); refreshActiveUI();
  renderActiveTab();
}
document.addEventListener('DOMContentLoaded', init);
