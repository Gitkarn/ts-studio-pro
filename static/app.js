'use strict';

/* ============================================================================
 * TS Studio Pro — 프론트엔드
 * ========================================================================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const JSON_H = { 'Content-Type': 'application/json' };
const ALLOWED_EXT = ['.csv', '.tsv', '.tab', '.txt', '.parquet', '.pq'];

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
  reset: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;

const state = {
  datasets: [],
  selected: {},            // `${dsId}::${col}` -> { dataset_id, column, ci, yAxis }
  collapsedDs: new Set(),
  colFilter: {},           // dsId -> 검색어
  activeTab: 'explorer',
  xMin: null, xMax: null,
  fullSpan: null,          // 전체 구간 폭 (이상치 점프 시 확대 폭 계산용)
  lastAnomalies: [],
  previewPage: 1, previewDs: null,
};

/* ─────────────── 유틸 ─────────────── */
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const seriesColor = (ci) => css('--s' + ((ci % 8) + 1));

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
const setBusy = (card, on) => card.classList.toggle('busy', on);

function toast(msg, type = 'info', ms) {
  const box = $('#toasts');
  while (box.children.length >= 4) box.firstChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<div class="t-msg">${esc(msg)}</div><button type="button" aria-label="닫기">${icon('x')}</button>`;
  const close = () => el.remove();
  el.querySelector('button').addEventListener('click', close);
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
  document.addEventListener('keydown', (e) => {
    if (e.key === '[' && !e.ctrlKey && !e.metaKey && !e.altKey && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) toggle();
  });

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
}

/* 사이드바/창 크기가 변하면 보이는 차트를 다시 맞춘다. */
function initResizeObserver() {
  let t;
  new ResizeObserver(() => {
    clearTimeout(t);
    t = setTimeout(() => $$('.js-plotly-plot').forEach((el) => { if (el.offsetParent) Plotly.Plots.resize(el); }), 80);
  }).observe($('#workspace'));
}

/* ─────────────── 데이터셋 목록 ─────────────── */
const keyOf = (dsId, col) => `${dsId}::${col}`;
const getActiveSpecs = () => Object.values(state.selected).map((s) => ({ dataset_id: s.dataset_id, column: s.column }));

function nextColor() {
  const used = new Set(Object.values(state.selected).map((s) => s.ci % 8));
  for (let i = 0; i < 8; i++) if (!used.has(i)) return i;
  return Object.keys(state.selected).length % 8;
}

function colRowHTML(ds, col) {
  const key = keyOf(ds.id, col), sel = state.selected[key];
  const q = (state.colFilter[ds.id] || '').toLowerCase();
  const hidden = q && !col.toLowerCase().includes(q);
  return `
    <li class="col${sel ? ' on' : ''}${hidden ? ' filtered-out' : ''}" data-key="${esc(key)}" data-name="${esc(col.toLowerCase())}" ${sel ? `style="--c:var(--s${(sel.ci % 8) + 1})"` : ''}>
      <label class="col-lbl" title="${esc(col)}">
        <input type="checkbox" class="chk-series" data-ds="${esc(ds.id)}" data-col="${esc(col)}" ${sel ? 'checked' : ''} />
        <span class="sw" aria-hidden="true"></span>
        <span class="col-name">${esc(col)}</span>
      </label>
      <button type="button" class="yax" data-key="${esc(key)}" aria-label="${esc(col)}: ${sel && sel.yAxis === 'y2' ? '오른쪽(Y2)' : '왼쪽(Y1)'} 축 사용 중, 누르면 전환">${sel ? sel.yAxis.toUpperCase() : 'Y1'}</button>
    </li>`;
}

function dsCardHTML(ds) {
  const collapsed = state.collapsedDs.has(ds.id);
  const sel = Object.values(state.selected).filter((s) => s.dataset_id === ds.id).length;
  const xCols = ds.columns.filter((c) => ds.col_types[c] === 'datetime' || ds.col_types[c] === 'numeric');
  const xOpts = [`<option value="__index__"${ds.x_col === '__index__' ? ' selected' : ''}>행 번호 (index)</option>`]
    .concat(xCols.map((c) => `<option value="${esc(c)}"${c === ds.x_col ? ' selected' : ''}>${esc(c)}${ds.col_types[c] === 'datetime' ? ' · 시간' : ''}</option>`)).join('');
  return `
  <article class="ds" data-ds="${esc(ds.id)}">
    <div class="ds-head">
      <button type="button" class="ds-toggle" aria-expanded="${!collapsed}" aria-controls="dsb-${esc(ds.id)}" data-ds="${esc(ds.id)}">
        <span class="chev">${icon('chevron')}</span>
        <span class="badge">${esc(ds.format)}</span>
        <span class="ds-info">
          <span class="ds-name" title="${esc(ds.name)}">${esc(ds.name)}</span>
          <span class="ds-meta">${ds.row_count.toLocaleString()}행 · 숫자 컬럼 ${ds.numeric_cols.length}개</span>
        </span>
        <span class="ds-act" ${sel ? '' : 'hidden'}>${sel}</span>
      </button>
      <button type="button" class="icon-btn ds-del" data-id="${esc(ds.id)}" title="연결 해제 (원본 파일은 삭제되지 않습니다)" aria-label="${esc(ds.name)} 연결 해제">${icon('x')}</button>
    </div>
    <div class="ds-body" id="dsb-${esc(ds.id)}" ${collapsed ? 'hidden' : ''}>
      <div class="ds-x">
        <label for="x-${esc(ds.id)}">X축</label>
        <select id="x-${esc(ds.id)}" class="input x-select" data-ds="${esc(ds.id)}">${xOpts}</select>
      </div>
      ${ds.numeric_cols.length > 8 ? `<input type="search" class="input col-filter" data-ds="${esc(ds.id)}" placeholder="컬럼 검색 (${ds.numeric_cols.length}개)" value="${esc(state.colFilter[ds.id] || '')}" aria-label="컬럼 검색" />` : ''}
      <ul class="cols" data-ds="${esc(ds.id)}">
        ${ds.numeric_cols.length ? ds.numeric_cols.map((c) => colRowHTML(ds, c)).join('') : '<li class="ds-empty">그릴 수 있는 숫자 컬럼이 없습니다.</li>'}
      </ul>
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
  refreshActiveUI();
}

function refreshActiveUI() {
  const n = Object.keys(state.selected).length;
  $('#activeCount').textContent = n;
  $('#activeChip').classList.toggle('on', n > 0);
  $('#btnClearSel').disabled = n === 0;
  $$('.ds', $('#datasetList')).forEach((card) => {
    const c = Object.values(state.selected).filter((s) => s.dataset_id === card.dataset.ds).length;
    const b = $('.ds-act', card); b.textContent = c; b.hidden = !c;
  });
}

// 체크박스 한 개를 바꿀 때는 해당 행만 갱신한다 (목록 재생성·스크롤 초기화 없음).
function syncRow(key) {
  const li = $(`.col[data-key="${CSS.escape(key)}"]`);
  if (!li) return;
  const sel = state.selected[key];
  li.classList.toggle('on', !!sel);
  const cb = $('.chk-series', li); if (cb) cb.checked = !!sel;
  if (sel) li.style.setProperty('--c', `var(--s${(sel.ci % 8) + 1})`); else li.style.removeProperty('--c');
  const y = $('.yax', li);
  if (y) {
    const ax = sel ? sel.yAxis : 'y1';
    y.textContent = ax.toUpperCase();
    y.setAttribute('aria-label', `${li.dataset.name}: ${ax === 'y2' ? '오른쪽(Y2)' : '왼쪽(Y1)'} 축 사용 중, 누르면 전환`);
  }
}

let renderTimer;
const scheduleRender = () => { clearTimeout(renderTimer); renderTimer = setTimeout(renderActiveTab, 150); };

function setSeries(dsId, col, on) {
  const key = keyOf(dsId, col);
  if (on) state.selected[key] = { dataset_id: dsId, column: col, ci: nextColor(), yAxis: 'y1' };
  else delete state.selected[key];
  syncRow(key); refreshActiveUI(); scheduleRender();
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
        state.xMin = state.xMax = null;
        await refreshDatasets(); renderActiveTab();
      } catch (err) { toast(err.message, 'error'); await refreshDatasets(); }
    }
  });
  list.addEventListener('input', (e) => {
    const f = e.target.closest('.col-filter'); if (!f) return;
    state.colFilter[f.dataset.ds] = f.value;
    const q = f.value.toLowerCase();
    $$('.col', f.closest('.ds')).forEach((li) => li.classList.toggle('filtered-out', !!q && !li.dataset.name.includes(q)));
  });
  list.addEventListener('click', async (e) => {
    const tg = e.target.closest('.ds-toggle');
    if (tg) {
      const id = tg.dataset.ds, open = tg.getAttribute('aria-expanded') !== 'true';
      open ? state.collapsedDs.delete(id) : state.collapsedDs.add(id);
      tg.setAttribute('aria-expanded', String(open));
      $(`#dsb-${CSS.escape(id)}`).hidden = !open;
      return;
    }
    const y = e.target.closest('.yax');
    if (y) {
      const s = state.selected[y.dataset.key];
      if (s) { s.yAxis = s.yAxis === 'y1' ? 'y2' : 'y1'; syncRow(y.dataset.key); scheduleRender(); }
      return;
    }
    const del = e.target.closest('.ds-del');
    if (del) {
      const name = state.datasets.find((d) => d.id === del.dataset.id)?.name;
      try {
        await api(`/api/datasets/${del.dataset.id}`, { method: 'DELETE' });
        Object.keys(state.selected).forEach((k) => { if (k.startsWith(del.dataset.id + '::')) delete state.selected[k]; });
        state.collapsedDs.delete(del.dataset.id);
        await refreshDatasets(); renderActiveTab();
        toast(`연결 해제: ${name}`);
      } catch (err) { toast(err.message, 'error'); }
    }
  });
  $('#btnClearSel').addEventListener('click', () => {
    Object.keys(state.selected).forEach((k) => { delete state.selected[k]; syncRow(k); });
    refreshActiveUI(); renderActiveTab();
  });
}

async function refreshDatasets() {
  const { datasets } = await api('/api/datasets');
  state.datasets = datasets;
  const ids = new Set(datasets.map((d) => d.id));
  Object.keys(state.selected).forEach((k) => { if (!ids.has(state.selected[k].dataset_id)) delete state.selected[k]; });
  renderDatasets();
}

/* ─────────────── 데이터 불러오기: 경로 / 업로드 / 샘플 ─────────────── */
async function registerPath() {
  const inp = $('#inputLocalPath'), path = inp.value.trim();
  if (!path) { toast('파일 경로를 입력해 주세요.', 'error'); inp.focus(); return; }
  try {
    const { dataset } = await withLoading($('#btnRegisterPath'), '연결 중…', () => post('/api/datasets/register-path', { path }));
    inp.value = '';
    await refreshDatasets();
    toast(`연결됨: ${dataset.name} · ${dataset.row_count.toLocaleString()}행`, 'success');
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
    const [a, b] = datasets;
    [[a, 'temp_c', 'y1'], [b, 'temp_c', 'y1'], [a, 'power_w', 'y2']].forEach(([d, col, yAxis]) => {
      state.selected[keyOf(d.id, col)] = { dataset_id: d.id, column: col, ci: nextColor(), yAxis };
      syncRow(keyOf(d.id, col));
    });
    $('#chkAnom').checked = true; syncOptionStates();
    refreshActiveUI(); renderActiveTab();
    toast('샘플 데이터(20만 행 × 2)를 불러왔습니다.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

/* ─────────────── 옵션 ─────────────── */
function syncOptionStates() {
  const sm = $('#selSmooth').value !== 'none', an = $('#chkAnom').checked, method = $('#selAnomMethod').value;
  $('#inpSmoothWin').disabled = !sm;
  $('#selAnomMethod').disabled = !an; $('#inpAnomThresh').disabled = !an;
  $('#anomNote').textContent = method === 'zscore'
    ? `평균에서 표준편차의 ${$('#inpAnomThresh').value || 3}배 이상 벗어난 값을 이상치로 봅니다.`
    : `Q1 − ${$('#inpAnomThresh').value || 3}×IQR 미만 또는 Q3 + ${$('#inpAnomThresh').value || 3}×IQR 초과를 이상치로 봅니다.`;
}
function initOptions() {
  ['selNorm', 'selSmooth', 'inpSmoothWin', 'chkAnom', 'selAnomMethod', 'inpAnomThresh', 'selBuckets'].forEach((id) =>
    $('#' + id).addEventListener('change', () => { syncOptionStates(); scheduleRender(); }));
  $('#inpAnomThresh').addEventListener('input', syncOptionStates);
  syncOptionStates();
}

/* ─────────────── 차트 공통 ─────────────── */
function plotBase() {
  const axis = { gridcolor: css('--grid'), zerolinecolor: css('--grid'), linecolor: css('--border-strong'), tickfont: { color: css('--text-2') }, title: { font: { color: css('--text-2') } } };
  return {
    paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: css('--plot-bg'),
    font: { color: css('--text-2'), size: 12, family: getComputedStyle(document.body).fontFamily },
    hoverlabel: { bgcolor: css('--field'), bordercolor: css('--border-strong'), font: { color: css('--text') } },
    modebar: { bgcolor: 'transparent', color: css('--text-3'), activecolor: css('--accent') },
    legend: { font: { color: css('--text-2') } },
    axis,
  };
}
const PLOT_CFG = { responsive: true, displaylogo: false, scrollZoom: true, modeBarButtonsToRemove: ['select2d', 'lasso2d'], toImageButtonOptions: { filename: 'ts-studio-chart', scale: 2 } };

function showEmpty(el, kind) {
  const msg = {
    nodata: { h: '먼저 데이터를 연결하세요', p: '왼쪽에서 파일 경로를 연결하거나 CSV · TSV · Parquet 파일을 끌어다 놓으면 됩니다. 바로 둘러보려면 샘플 데이터를 불러오세요.', btn: true },
    noseries: { h: '그릴 시리즈를 선택하세요', p: '왼쪽 데이터셋에서 컬럼을 체크하면 이 영역에 차트가 그려집니다. 단위가 다른 컬럼은 Y2 버튼으로 오른쪽 축에 배치할 수 있어요.' },
    need2: { h: '시리즈를 2개 이상 선택하세요', p: '상관관계는 선택한 시리즈들끼리 비교합니다. 왼쪽에서 컬럼을 하나 더 체크해 주세요.' },
  }[kind];
  el.innerHTML = `<h4>${msg.h}</h4><p>${msg.p}</p>${msg.btn ? '<div class="row"><button type="button" class="btn btn-primary" data-act="sample">샘플 데이터 불러오기</button></div>' : ''}`;
  el.hidden = false;
}
function toggleEmpty(chart, empty, specsNeeded = 1) {
  const n = Object.keys(state.selected).length;
  const kind = !state.datasets.length ? 'nodata' : n === 0 ? 'noseries' : n < specsNeeded ? 'need2' : null;
  if (kind) { Plotly.purge(chart); chart.hidden = true; showEmpty(empty, kind); return true; }
  empty.hidden = true; chart.hidden = false; return false;
}
document.addEventListener('click', (e) => { if (e.target.closest('[data-act="sample"]')) loadSample(); });

/* ─────────────── 탭 1: 시계열 탐색기 ─────────────── */
let suppressRelayout = false;
async function renderExplorer() {
  const chart = $('#mainChart'), card = $('#explorerCard'), statsBody = $('#statsBody');
  if (toggleEmpty(chart, $('#emptyExplorer'))) {
    statsBody.innerHTML = '<tr><td colspan="10" class="empty-cell">선택한 시리즈가 없습니다.</td></tr>';
    $('#zoomMeta').textContent = ''; return;
  }
  const ac = guarded('explorer'); setBusy(card, true);
  const t0 = performance.now();
  let data;
  try {
    data = await post('/api/query/timeseries', {
      series: getActiveSpecs(), x_min: state.xMin, x_max: state.xMax,
      max_buckets: Number($('#selBuckets').value), normalization: $('#selNorm').value,
      smoothing: $('#selSmooth').value, smoothing_window: Number($('#inpSmoothWin').value) || 15,
      anomaly_enabled: $('#chkAnom').checked, anomaly_method: $('#selAnomMethod').value, anomaly_threshold: Number($('#inpAnomThresh').value) || 3,
    }, ac.signal);
  } catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);
  const elapsed = Math.round(performance.now() - t0);
  state.lastAnomalies = data.top_anomalies || [];

  const isDt = data.series.length ? data.series[0].x_type === 'datetime' : false;
  const toX = (arr, type) => (type === 'datetime' ? arr.map(toPlotlyX) : arr);
  const traces = []; let hasY2 = false, origin = 0, drawn = 0, lo = Infinity, hi = -Infinity;

  data.series.forEach((s) => {
    const cfg = state.selected[keyOf(s.dataset_id, s.column)];
    const color = seriesColor(cfg ? cfg.ci : 0), y2 = cfg && cfg.yAxis === 'y2';
    if (y2) hasY2 = true;
    origin += s.total_points; drawn += s.returned_points;
    if (s.x.length) { lo = Math.min(lo, s.x[0]); hi = Math.max(hi, s.x[s.x.length - 1]); }
    traces.push({ type: 'scattergl', mode: 'lines', name: `${s.dataset_name} · ${s.column}${y2 ? '  [Y2]' : ''}`, x: toX(s.x, s.x_type), y: s.y, yaxis: y2 ? 'y2' : 'y', line: { color, width: 1.6 } });
    if (s.anomalies_x && s.anomalies_x.length) {
      traces.push({ type: 'scattergl', mode: 'markers', name: `${s.column} 이상치 (${s.anomaly_total})`, x: toX(s.anomalies_x, s.x_type), y: s.anomalies_y, yaxis: y2 ? 'y2' : 'y', marker: { color: css('--danger'), size: 9, symbol: 'circle-open', line: { width: 2, color: css('--danger') } } });
    }
  });
  if (state.xMin === null && Number.isFinite(hi - lo)) state.fullSpan = hi - lo;

  const base = plotBase();
  const normLabel = { raw: '', minmax: 'Min-Max 정규화 (0~1)', zscore: 'Z-Score' }[$('#selNorm').value];
  const rangeSet = state.xMin !== null && state.xMax !== null;
  const layout = {
    paper_bgcolor: base.paper_bgcolor, plot_bgcolor: base.plot_bgcolor, font: base.font, hoverlabel: base.hoverlabel, modebar: base.modebar,
    hovermode: 'x unified', dragmode: 'zoom',
    margin: { l: 60, r: hasY2 ? 60 : 20, t: 36, b: 44 },
    legend: { orientation: 'h', y: 1.1, font: base.legend.font },
    xaxis: { ...base.axis, type: isDt ? 'date' : 'linear', ...(rangeSet ? { range: [isDt ? toPlotlyX(state.xMin) : state.xMin, isDt ? toPlotlyX(state.xMax) : state.xMax], autorange: false } : { autorange: true }) },
    yaxis: { ...base.axis, title: { text: normLabel || (hasY2 ? '왼쪽 축 (Y1)' : ''), font: { color: css('--text-2') } } },
    ...(hasY2 ? { yaxis2: { ...base.axis, overlaying: 'y', side: 'right', showgrid: false, title: { text: normLabel || '오른쪽 축 (Y2)', font: { color: css('--text-2') } } } } : {}),
  };

  suppressRelayout = true;
  await Plotly.react(chart, traces, layout, PLOT_CFG);
  suppressRelayout = false;
  bindZoom(chart);

  const rangeTxt = rangeSet ? `${fmtX(state.xMin, isDt ? 'datetime' : 'n')} ~ ${fmtX(state.xMax, isDt ? 'datetime' : 'n')} · ` : '전체 구간 · ';
  $('#zoomMeta').textContent = `${rangeTxt}원본 ${origin.toLocaleString()} → 표시 ${drawn.toLocaleString()} 포인트 · ${elapsed}ms`;

  statsBody.innerHTML = data.series.map((s) => {
    const st = s.stats; if (!st) return '';
    const cfg = state.selected[keyOf(s.dataset_id, s.column)];
    return `<tr>
      <td><span class="name-cell"><span class="sw" style="background:${seriesColor(cfg ? cfg.ci : 0)};border-color:transparent"></span>${esc(s.dataset_name)} · ${esc(s.column)}</span></td>
      <td>${st.count.toLocaleString()}</td><td>${fmtNum(st.mean)}</td><td>${fmtNum(st.std)}</td><td>${fmtNum(st.min)}</td>
      <td>${fmtNum(st.p50)}</td><td>${fmtNum(st.p95)}</td><td>${fmtNum(st.p99)}</td><td>${fmtNum(st.max)}</td>
      <td class="${st.anomalies ? 'danger' : ''}">${st.anomalies.toLocaleString()}</td></tr>`;
  }).join('') || '<tr><td colspan="10" class="empty-cell">이 구간에는 데이터가 없습니다. “전체 구간 보기”를 눌러 보세요.</td></tr>';
}

function bindZoom(chart) {
  if (chart._zoomBound) return;
  chart._zoomBound = true;
  let timer;
  chart.on('plotly_relayout', (ev) => {
    if (suppressRelayout) return;
    if (ev['xaxis.autorange']) { state.xMin = state.xMax = null; }
    else {
      const r0 = ev['xaxis.range[0]'] ?? ev['xaxis.range']?.[0], r1 = ev['xaxis.range[1]'] ?? ev['xaxis.range']?.[1];
      if (r0 === undefined || r1 === undefined) return;      // y축 조작 등은 재조회 불필요
      const a = parseX(r0), b = parseX(r1);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return;
      state.xMin = Math.min(a, b); state.xMax = Math.max(a, b);
    }
    clearTimeout(timer); timer = setTimeout(renderExplorer, 140);
  });
}

/* ─────────────── 탭 2: 분포 · 이상치 ─────────────── */
async function fetchAnomalies() {
  if (!$('#chkAnom').checked || !getActiveSpecs().length) { state.lastAnomalies = []; return; }
  const ac = guarded('anom');
  try {
    const d = await post('/api/query/timeseries', {
      series: getActiveSpecs(), x_min: state.xMin, x_max: state.xMax, max_buckets: 100,
      anomaly_enabled: true, anomaly_method: $('#selAnomMethod').value, anomaly_threshold: Number($('#inpAnomThresh').value) || 3, normalization: $('#selNorm').value,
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
    [res] = await Promise.all([post('/api/query/distribution', { series: getActiveSpecs(), x_min: state.xMin, x_max: state.xMax, bins: 50 }, ac.signal), fetchAnomalies()]);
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
    const cfg = Object.values(state.selected).find((s) => `${state.datasets.find((x) => x.id === s.dataset_id)?.name} · ${s.column}` === d.label);
    layout['xaxis' + sfx] = { ...base.axis }; layout['yaxis' + sfx] = { ...base.axis, title: { text: '행 수', font: { color: css('--text-2') } } };
    layout.annotations.push({ text: esc(d.label), xref: `x${sfx} domain`, yref: `y${sfx} domain`, x: 0, y: 1, xanchor: 'left', yanchor: 'bottom', yshift: 6, showarrow: false, font: { color: css('--text'), size: 12 } });
    return { type: 'bar', name: d.label, x: d.centers, y: d.counts, xaxis: 'x' + sfx, yaxis: 'y' + sfx, marker: { color: seriesColor(cfg ? cfg.ci : i) } };
  });
  await Plotly.react(chart, traces, layout, PLOT_CFG);
  Plotly.Plots.resize(chart);

  $('#distBody').innerHTML = dists.map((d) => `<tr><td>${esc(d.label)}</td>${['min', 'q1', 'median', 'q3', 'max', 'mean', 'sd'].map((k) => `<td>${fmtNum(d.box[k])}</td>`).join('')}</tr>`).join('');
  renderAnomalyTable();
}

function renderAnomalyTable() {
  const body = $('#anomBody');
  if (!state.lastAnomalies.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty-cell">${$('#chkAnom').checked ? '이 구간에서 탐지된 이상치가 없습니다.' : '왼쪽 옵션에서 “이상치 자동 탐지”를 켜면 여기에 심각도 순으로 표시됩니다.'}</td></tr>`;
    return;
  }
  body.innerHTML = state.lastAnomalies.map((a, i) => `
    <tr class="jump" tabindex="0" data-i="${i}" title="이 지점으로 확대">
      <td class="txt">${esc(a.dataset_name)}</td><td class="txt"><b>${esc(a.column)}</b></td>
      <td>${esc(fmtX(a.x, a.x_type))}</td><td>${fmtNum(a.raw_val)}</td><td class="danger">${a.score}</td></tr>`).join('');
}
function jumpToAnomaly(i) {
  const a = state.lastAnomalies[i]; if (!a) return;
  const half = Math.max(1, (state.fullSpan || (a.x_type === 'datetime' ? 3600000 : 1000)) * 0.01);
  state.xMin = a.x - half; state.xMax = a.x + half;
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
  try { res = await post('/api/query/correlation', { series: getActiveSpecs(), x_min: state.xMin, x_max: state.xMax }, ac.signal); }
  catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);

  const { labels, matrix } = res, base = plotBase();
  const short = labels.map((l) => (l.length > 34 ? l.slice(0, 16) + '…' + l.slice(-16) : l));
  const annotations = [];
  matrix.forEach((row, y) => row.forEach((v, x) => annotations.push({ x: short[x], y: short[y], text: v.toFixed(2), showarrow: false, font: { size: 13, color: Math.abs(v) > 0.55 ? '#fff' : '#1b1b1b' } })));
  const n = labels.length;
  chart.style.height = Math.max(380, n * 64 + 180) + 'px';
  await Plotly.react(chart, [{
    type: 'heatmap', z: matrix, x: short, y: short, zmin: -1, zmax: 1, colorscale: 'RdBu', reversescale: true, customdata: labels.map(() => labels),
    hovertemplate: '%{customdata[0]}<extra></extra>'.replace('%{customdata[0]}', '%{y}<br>↔ %{x}<br>r = %{z:.3f}'),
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
  try { res = await post('/api/query/fft', { series: getActiveSpecs(), x_min: state.xMin, x_max: state.xMax, window: $('#selFftWin').value, remove_mean: $('#chkFftMean').checked }, ac.signal); }
  catch (e) { if (e.name !== 'AbortError') { setBusy(card, false); toast(e.message, 'error'); } return; }
  if (ac.signal.aborted) return;
  setBusy(card, false);

  const base = plotBase(), spectra = res.spectra;
  if (!spectra.length) { Plotly.purge(chart); chart.hidden = true; $('#emptyFft').innerHTML = '<h4>스펙트럼을 계산할 수 없습니다</h4><p>유효한 데이터가 16개 미만이거나 선택한 구간이 너무 짧습니다.</p>'; $('#emptyFft').hidden = false; $('#fftBody').innerHTML = ''; return; }
  const traces = spectra.map((s) => {
    const cfg = Object.values(state.selected).find((x) => `${state.datasets.find((d) => d.id === x.dataset_id)?.name} · ${x.column}` === s.label);
    return { type: 'scatter', mode: 'lines', name: s.label, x: s.freqs, y: s.mags, line: { color: seriesColor(cfg ? cfg.ci : 0), width: 1.6 } };
  });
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
  const ds = state.datasets.find((d) => d.id === keep);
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

/* ─────────────── 탭 전환 ─────────────── */
const RENDERERS = { explorer: renderExplorer, distribution: renderDistribution, correlation: renderCorrelation, fft: renderFFT, preview: renderPreview };
function renderActiveTab() { return RENDERERS[state.activeTab](); }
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
  $('#btnResetZoom').addEventListener('click', () => { state.xMin = state.xMax = null; renderExplorer(); });
  ['selFftWin', 'chkFftMean', 'chkFftLog'].forEach((id) => $('#' + id).addEventListener('change', renderFFT));
}

/* ─────────────── 시작 ─────────────── */
async function init() {
  $$('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
  initThemeMenu(); initSidebar(); initResizeObserver(); initDatasetList(); initUpload(); initOptions(); initTabs(); initPreview(); initAnomalyTable();
  $('#btnRegisterPath').addEventListener('click', registerPath);
  $('#inputLocalPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') registerPath(); });
  $('#btnSample').addEventListener('click', loadSample);
  api('/api/info').then((d) => { $('#appVersion').textContent = 'v' + d.version; }).catch(() => {});
  try { await refreshDatasets(); } catch (e) { toast(e.message, 'error'); }
  renderActiveTab();
}
document.addEventListener('DOMContentLoaded', init);
