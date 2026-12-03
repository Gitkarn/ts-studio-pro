'use strict';

/* ============================================================================
 * 도구 모음 (app.js 다음에 로드): 오른쪽 서랍 · 파일 탐색기 · 레이아웃 저장 · 단축키
 *   서랍 종류: chart(시리즈 편집·이동/배율 + 기준선·음영) · marker(마커·시간 맞춤) · derived(파생 컬럼) · range(구간·북마크) · help
 * ========================================================================== */
const drawer = { kind: null, arg: null };
const DRAWERS = {};       // kind -> (arg) => { title, html }
const DRAWER_INIT = {};   // kind -> (arg) => void   (열 때 한 번만: 비동기 로딩 등)
const DH = {};            // kind -> { change, input, click }  서랍 안 이벤트

function openDrawer(kind, arg) {
  drawer.kind = kind; drawer.arg = arg;
  if (DRAWER_INIT[kind]) DRAWER_INIT[kind](arg);
  $('#drawer').hidden = false; renderDrawer();
  const f = $('#drawerBody .focus'); if (f) f.scrollIntoView({ block: 'nearest' });
}
function closeDrawer() { drawer.kind = null; drawer.arg = null; $('#drawer').hidden = true; }
function renderDrawer() {
  if (!drawer.kind) return;
  const out = DRAWERS[drawer.kind](drawer.arg);
  if (!drawer.kind) return;                       // 렌더 중에 대상이 사라져 닫힌 경우
  const body = $('#drawerBody'), top = body.scrollTop;
  $('#drawerTitle').textContent = out.title; body.innerHTML = out.html; body.scrollTop = top;
  if (out.after) out.after(body);
}
function refreshDrawer(kind, id) {
  if (drawer.kind !== kind) return;
  if (!id || drawer.arg === id || (drawer.arg && drawer.arg.id === id)) renderDrawer();
}

const _cv = document.createElement('canvas').getContext('2d');
const toHex = (col) => { _cv.fillStyle = '#000'; _cv.fillStyle = col; return /^#[0-9a-f]{6}$/i.test(_cv.fillStyle) ? _cv.fillStyle : '#888888'; };
const fld = (label, inner) => `<label class="fld"><span>${label}</span>${inner}</label>`;
const opt = (v, text, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(text)}</option>`;
const fmtSize = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B');
const affectedCharts = (dsId) => state.charts.filter((c) => Object.values(c.series).some((s) => s.dataset_id === dsId));
const viewRange = (c) => {
  if (!c) return null;
  if (c.xMin !== null && c.xMax !== null) return [c.xMin, c.xMax];
  const r = c.plot && c.plot._fullLayout && c.plot._fullLayout.xaxis && c.plot._fullLayout.xaxis.range;
  if (!r) return null;
  const a = parseX(r[0]), b = parseX(r[1]);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
};
const WIDTHS = [[1, '가늘게'], [1.6, '보통'], [2.5, '굵게'], [4, '아주 굵게']];

/* ─────────────── 차트 편집 서랍: 시리즈(색·굵기·축·이동/배율) + 기준선·음영 ─────────────── */
DRAWERS.chart = (arg) => {
  const c = chartById(arg.id);
  if (!c) { closeDrawer(); return { title: '', html: '' }; }
  const tab = arg.tab || 'series';
  const tabs = `<div class="dtabs" role="tablist">
    <button type="button" class="dtab" role="tab" data-tab="series" aria-selected="${tab === 'series'}">시리즈</button>
    <button type="button" class="dtab" role="tab" data-tab="refs" aria-selected="${tab === 'refs'}">기준선 · 구간 음영</button></div>`;
  return { title: `${c.title} · 편집`, html: tabs + (tab === 'series' ? seriesTab(c, arg) : refsTab(c)) };
};

function seriesTab(c, arg) {
  const entries = Object.entries(c.series);
  if (!entries.length) return '<p class="note">이 차트에 시리즈가 없습니다. 왼쪽 목록에서 컬럼을 체크하세요.</p>';
  const bulk = entries.length > 1 ? `
    <div class="bulk" aria-label="선택한 시리즈 일괄 편집">
      <span class="meta">체크한 시리즈에</span>
      <input type="color" id="bulkColor" value="#5aa9ff" aria-label="일괄 색" /><button type="button" class="btn" data-act="bulk-color">색</button>
      <select id="bulkWidth" class="input sm" aria-label="일괄 굵기">${WIDTHS.map(([v, t]) => opt(v, t, 1.6)).join('')}</select><button type="button" class="btn" data-act="bulk-width">굵기</button>
      <select id="bulkY" class="input sm" aria-label="일괄 축"><option value="y1">Y1</option><option value="y2">Y2</option></select><button type="button" class="btn" data-act="bulk-y">축</button>
      <button type="button" class="link-btn" data-act="sel-all">전체 선택</button>
    </div>` : '';
  const rows = entries.map(([key, s]) => {
    const ds = dsById(s.dataset_id), isT = !!ds && ds.x_type === 'datetime', cur = sColor(key, s);
    const w = s.width || 1.6;
    return `
    <div class="srs${arg.key === key ? ' focus' : ''}" data-key="${esc(key)}">
      <div class="srs-h">
        <input type="checkbox" class="srs-sel" aria-label="${esc(s.column)} 일괄 편집에 포함" />
        <i class="sw" style="background:${cur};border-color:${cur}"></i><b>${esc(s.column)}</b><small>${esc(ds ? ds.name : '?')}</small>
        <span class="grow"></span>
        <button type="button" class="link-btn srs-reset" ${hasXf(s) || s.color || s.width ? '' : 'disabled'} title="색·굵기·이동·배율을 기본값으로">초기화</button>
        <button type="button" class="icon-btn srs-del" aria-label="${esc(s.column)} 제거">${icon('x')}</button>
      </div>
      <div class="srs-g">
        ${fld('색', `<input type="color" class="srs-color" value="${toHex(cur)}" />`)}
        ${fld('굵기', `<select class="input sm srs-width">${WIDTHS.map(([v, t]) => opt(v, t, w)).join('')}</select>`)}
        ${fld('축', `<select class="input sm srs-yax">${opt('y1', 'Y1 왼쪽', s.yAxis)}${opt('y2', 'Y2 오른쪽', s.yAxis)}</select>`)}
        ${fld(isT ? 'X 이동 (초)' : 'X 이동', `<input class="input sm srs-xshift" type="number" step="any" value="${isT ? (s.xshift || 0) / 1000 : s.xshift || 0}" />`)}
        ${fld('X 배율', `<input class="input sm srs-xscale" type="number" step="any" min="0.0001" value="${s.xscale || 1}" />`)}
        ${fld('Y 배율', `<input class="input sm srs-yscale" type="number" step="any" value="${s.yscale ?? 1}" />`)}
        ${fld('Y 이동', `<input class="input sm srs-yoffset" type="number" step="any" value="${s.yoffset || 0}" />`)}
      </div>
      ${state.sync[s.dataset_id] ? `<p class="note">이 데이터셋은 마커 기준 시간 맞춤이 적용되어 있습니다. 이동/배율은 그 위에 더해집니다.</p>` : ''}
    </div>`;
  }).join('');
  return `<p class="note">이동·배율은 이 차트의 해당 시리즈에만 적용됩니다. X 배율은 데이터셋의 첫 시각을 기준으로 늘이거나 줄입니다(0보다 큰 값).</p>${bulk}${rows}`;
}

function refsTab(c) {
  const isDt = c.xType === 'datetime', fx = (v) => (isDt ? fmtX(v, 'datetime') : String(v));
  const hrows = c.hlines.map((h, i) => `
    <div class="refrow" data-i="${i}"><input class="input sm ref-y" type="number" step="any" value="${h.y}" aria-label="기준선 값" /><input class="input sm ref-label" value="${esc(h.label)}" placeholder="라벨" aria-label="기준선 라벨" /><button type="button" class="icon-btn ref-del" aria-label="기준선 삭제">${icon('x')}</button></div>`).join('');
  const srows = c.spans.map((s, i) => `
    <div class="refrow span" data-i="${i}"><input class="input sm span-x0" value="${esc(fx(s.x0))}" aria-label="구간 시작" /><input class="input sm span-x1" value="${esc(fx(s.x1))}" aria-label="구간 끝" /><input class="input sm span-label" value="${esc(s.label)}" placeholder="라벨" aria-label="구간 라벨" /><button type="button" class="icon-btn span-del" aria-label="구간 삭제">${icon('x')}</button></div>`).join('');
  return `
    <h4 class="dh">가로 기준선</h4>
    <p class="note">Y 값에 점선을 긋습니다(정규화를 켠 차트는 정규화된 값 기준).</p>
    ${hrows}
    <div class="refrow add"><input id="newY" class="input sm" type="number" step="any" placeholder="값 (예: 80)" /><input id="newYLabel" class="input sm" placeholder="라벨 (선택)" /><button type="button" class="btn" data-act="add-h">추가</button></div>
    <h4 class="dh">구간 음영</h4>
    <p class="note">${isDt ? '시간은 “2026-01-01 00:00:30” 형식으로 입력합니다.' : 'X 값을 숫자로 입력합니다.'} 확대한 구간을 그대로 음영으로 저장할 수도 있어요.</p>
    ${srows}
    <div class="refrow add span"><input id="newX0" class="input sm" placeholder="시작" /><input id="newX1" class="input sm" placeholder="끝" /><input id="newXLabel" class="input sm" placeholder="라벨 (선택)" /><button type="button" class="btn" data-act="add-span">추가</button></div>
    <button type="button" class="btn wide" data-act="add-span-view">현재 보이는 구간을 음영으로 추가</button>`;
}

const afterSeriesEdit = (c, key) => { renderChips(c); if (c.id === state.activeId && key) syncRow(key); scheduleRender([c.id]); saveDash(); };
const afterRefsEdit = (c) => { scheduleRender([c.id]); saveDash(); };

DH.chart = {
  input(e) {
    if (!e.target.classList.contains('srs-color')) return;     // 색은 고르는 동안 바로 반영
    const c = chartById(drawer.arg.id), row = e.target.closest('.srs'), s = c && row && c.series[row.dataset.key];
    if (!s) return;
    s.color = e.target.value; const sw = $('.srs-h .sw', row); sw.style.background = sw.style.borderColor = s.color;
    afterSeriesEdit(c, row.dataset.key);
  },
  change(e) {
    const c = chartById(drawer.arg.id); if (!c) return;
    const t = e.target, cl = t.classList;
    const row = t.closest('.srs');
    if (row) {
      const key = row.dataset.key, s = c.series[key]; if (!s) return;
      const ds = dsById(s.dataset_id), isT = !!ds && ds.x_type === 'datetime', v = Number(t.value);
      if (cl.contains('srs-width')) s.width = v === 1.6 ? undefined : v;
      else if (cl.contains('srs-yax')) s.yAxis = t.value === 'y2' ? 'y2' : 'y1';
      else if (cl.contains('srs-xshift')) { if (!Number.isFinite(v)) { t.value = 0; return; } s.xshift = isT ? Math.round(v * 1000) : v; }
      else if (cl.contains('srs-xscale')) { if (!(v > 0)) { toast('X 배율은 0보다 커야 합니다.', 'error'); t.value = s.xscale || 1; return; } s.xscale = v; }
      else if (cl.contains('srs-yscale')) { if (!Number.isFinite(v)) { t.value = 1; return; } s.yscale = v; }
      else if (cl.contains('srs-yoffset')) { if (!Number.isFinite(v)) { t.value = 0; return; } s.yoffset = v; }
      else return;
      afterSeriesEdit(c, key); renderDrawer(); return;
    }
    const rr = t.closest('.refrow:not(.add)'); if (!rr) return;
    const i = +rr.dataset.i, isDt = c.xType === 'datetime', px = (str) => (isDt ? parseX(str) : Number(str));
    if (cl.contains('ref-y')) { const y = Number(t.value); if (!Number.isFinite(y)) { t.value = c.hlines[i].y; return; } c.hlines[i].y = y; }
    else if (cl.contains('ref-label')) c.hlines[i].label = t.value.slice(0, 40);
    else if (cl.contains('span-label')) c.spans[i].label = t.value.slice(0, 40);
    else if (cl.contains('span-x0') || cl.contains('span-x1')) {
      const k = cl.contains('span-x0') ? 'x0' : 'x1', v = px(t.value);
      if (!Number.isFinite(v)) { toast('시간/숫자 형식을 확인하세요.', 'error'); renderDrawer(); return; }
      c.spans[i][k] = v;
    } else return;
    afterRefsEdit(c);
  },
  click(e) {
    const c = chartById(drawer.arg.id); if (!c) return;
    const t = e.target;
    const tab = t.closest('.dtab'); if (tab) { openDrawer('chart', { id: c.id, tab: tab.dataset.tab }); return; }
    const row = t.closest('.srs');
    if (row) {
      const key = row.dataset.key, s = c.series[key];
      if (t.closest('.srs-del')) { delete c.series[key]; pruneColors(); renderChips(c); syncRow(key); refreshActiveUI(); scheduleRender([c.id]); saveDash(); renderDrawer(); }
      else if (t.closest('.srs-reset') && s) { ['color', 'width', 'xshift', 'xscale', 'yscale', 'yoffset'].forEach((k) => delete s[k]); afterSeriesEdit(c, key); renderDrawer(); }
      return;
    }
    const act = t.closest('[data-act]') && t.closest('[data-act]').dataset.act;
    if (act && act.startsWith('bulk-')) {
      const keys = $$('.srs-sel:checked', $('#drawerBody')).map((el) => el.closest('.srs').dataset.key);
      if (!keys.length) { toast('일괄 편집할 시리즈를 체크하세요.'); return; }
      keys.forEach((k) => {
        const s = c.series[k]; if (!s) return;
        if (act === 'bulk-color') s.color = $('#bulkColor').value;
        else if (act === 'bulk-width') { const w = Number($('#bulkWidth').value); s.width = w === 1.6 ? undefined : w; }
        else if (act === 'bulk-y') s.yAxis = $('#bulkY').value;
      });
      renderChips(c); syncAllRows(); scheduleRender([c.id]); saveDash();
      const checked = new Set(keys); renderDrawer(); $$('.srs', $('#drawerBody')).forEach((r) => { if (checked.has(r.dataset.key)) $('.srs-sel', r).checked = true; });
      return;
    }
    if (act === 'sel-all') { const boxes = $$('.srs-sel', $('#drawerBody')), all = boxes.every((b) => b.checked); boxes.forEach((b) => { b.checked = !all; }); return; }
    const isDt = c.xType === 'datetime', px = (str) => (isDt ? parseX(str) : Number(str));
    if (t.closest('.ref-del')) { c.hlines.splice(+t.closest('.refrow').dataset.i, 1); afterRefsEdit(c); renderDrawer(); }
    else if (t.closest('.span-del')) { c.spans.splice(+t.closest('.refrow').dataset.i, 1); afterRefsEdit(c); renderDrawer(); }
    else if (act === 'add-h') {
      const y = Number($('#newY').value); if ($('#newY').value === '' || !Number.isFinite(y)) { toast('기준선 값을 입력하세요.', 'error'); $('#newY').focus(); return; }
      if (c.hlines.length >= 20) { toast('기준선은 차트당 20개까지입니다.', 'error'); return; }
      c.hlines.push({ y, label: $('#newYLabel').value.trim().slice(0, 40) }); afterRefsEdit(c); renderDrawer();
    } else if (act === 'add-span') {
      const a = px($('#newX0').value), b = px($('#newX1').value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) { toast('시작/끝을 형식에 맞게 입력하세요.', 'error'); return; }
      c.spans.push({ x0: Math.min(a, b), x1: Math.max(a, b), label: $('#newXLabel').value.trim().slice(0, 40) }); afterRefsEdit(c); renderDrawer();
    } else if (act === 'add-span-view') {
      const r = viewRange(c); if (!r) { toast('차트가 아직 그려지지 않았습니다.', 'error'); return; }
      c.spans.push({ x0: r[0], x1: r[1], label: $('#newXLabel') ? $('#newXLabel').value.trim().slice(0, 40) : '' }); afterRefsEdit(c); renderDrawer();
    }
  },
};

/* ─────────────── 마커 · 시간 맞춤 서랍 ─────────────── */
const mkState = { dsId: null, cols: null, tList: [], refId: '', rList: [], rows: [] };
const START_RE = /start|begin|시작/i, END_RE = /end|stop|finish|종료|끝/i;

async function loadMarkerList(dsId) {
  const col = state.markerCol[dsId]; if (!col) return [];
  return (await api(`/api/datasets/${dsId}/markers?column=${encodeURIComponent(col)}&limit=2000`)).markers;
}
function buildMarkerRows() {
  const m = mkState, saved = state.sync[m.dsId], same = saved && saved.ref === m.refId;
  const seen = {}, byLabel = {};
  m.rList.forEach((q, j) => (byLabel[q.label] = byLabel[q.label] || []).push(j));
  const smart = m.tList.some((x) => START_RE.test(x.label) || END_RE.test(x.label));
  m.rows = m.tList.slice(0, 300).map((mk) => {
    seen[mk.label] = (seen[mk.label] ?? -1) + 1;
    const auto = (byLabel[mk.label] || [])[seen[mk.label]] ?? -1;
    const a = same ? saved.anchors.find((x) => x.src === mk.x) : null;
    const j = a ? m.rList.findIndex((q) => q.x === a.dst) : auto;
    return { m: mk, j, use: a ? j >= 0 : same ? false : auto >= 0, keep: a ? a.keep : smart && END_RE.test(mk.label) };
  });
}
DRAWER_INIT.marker = (dsId) => {
  Object.assign(mkState, { dsId, cols: null, tList: [], refId: (state.sync[dsId] && state.sync[dsId].ref) || '', rList: [], rows: [] });
  (async () => {
    try {
      mkState.cols = (await api(`/api/datasets/${dsId}/marker-columns`)).columns;
      mkState.tList = await loadMarkerList(dsId);
      if (mkState.refId) { mkState.rList = await loadMarkerList(mkState.refId); buildMarkerRows(); }
    } catch (e) { toast(e.message, 'error'); mkState.cols = mkState.cols || []; }
    refreshDrawer('marker', dsId);
  })();
};

function analyzeSync(ds) {
  const m = mkState, rows = m.rows.filter((r) => r.use && r.j >= 0).sort((a, b) => a.m.x - b.m.x);
  const isT = ds.x_type === 'datetime', unit = isT ? 1000 : 1, dur = (v) => fmtDur(Math.abs(v) / unit, isT);
  const lines = []; let err = '';
  if (!rows.length) return { anchors: [], lines, err: '맞출 마커 쌍을 하나 이상 선택하세요.' };
  if (new Set(rows.map((r) => r.j)).size !== rows.length) err = '같은 기준 마커가 두 번 선택되었습니다.';
  const anchors = rows.map((r, i) => ({ src: r.m.x, dst: m.rList[r.j].x, keep: i < rows.length - 1 ? r.keep : false, label: r.m.label }));
  let out = anchors[0].dst;
  anchors.forEach((a, i) => {
    const drift = out - a.dst;
    if (i > 0 && Math.abs(drift) > 0.5) lines.push({ warn: true, text: `‘${a.label}’ 위치가 기준보다 ${drift > 0 ? '+' : '−'}${dur(drift)} 어긋남 (쉬는 구간 길이가 달라서)` });
    if (i === anchors.length - 1) return;
    const nx = anchors[i + 1], srcLen = nx.src - a.src, dstLen = nx.dst - a.dst;
    if (a.keep) { out += srcLen; lines.push({ text: `${a.label} → ${nx.label}: 길이 유지 (${dur(srcLen)})` }); }
    else {
      if (dstLen <= 0) err = err || `‘${a.label}’ → ‘${nx.label}’: 기준 마커의 순서가 대상과 달라 구간 길이가 0 이하입니다.`;
      out += dstLen;
      lines.push({ text: `${a.label} → ${nx.label}: ${dur(srcLen)} → ${dur(dstLen)}${dstLen > 0 ? ` (×${(dstLen / srcLen).toFixed(3)})` : ''}` });
    }
  });
  return { anchors, lines, err };
}

DRAWERS.marker = (dsId) => {
  const ds = dsById(dsId), m = mkState;
  if (!ds) { closeDrawer(); return { title: '', html: '' }; }
  const title = `${ds.name} · 마커`;
  const intro = `<p class="note">데이터에 <b>주석(마커) 문자열</b>이 드문드문 들어 있는 컬럼(예: <code>workload_start</code>)을 고르면, 그 시점에 수직선과 툴팁이 표시되고 다른 데이터셋의 마커와 시간을 맞출 수 있습니다.</p>`;
  if (!m.cols) return { title, html: intro + '<p class="meta">마커 후보를 찾는 중…</p>' };
  const col = state.markerCol[dsId] || '';
  let h = intro + `<h4 class="dh">1. 마커 컬럼</h4>`;
  if (!m.cols.length) return { title, html: h + '<p class="note">문자열 컬럼 중 값이 들어 있는 행이 있는 컬럼이 없습니다.</p>' };
  h += `<select id="mkCol" class="input">${opt('', '사용 안 함', col)}${m.cols.map((c) => opt(c.column, `${c.column} · ${c.count.toLocaleString()}행${c.likely ? ' (마커로 보임)' : ''}`, col)).join('')}</select>`;
  if (col) {
    const shown = m.tList.slice(0, 6);
    h += `<p class="meta mk-found">마커 ${m.tList.length.toLocaleString()}개${m.tList.length >= 2000 ? ' 이상' : ''}${shown.length ? ' · ' + shown.map((x) => esc(x.label)).join(', ') + (m.tList.length > 6 ? ' …' : '') : ''}</p>`;
  }
  if (!col) return { title, html: h };

  const usedAsRef = Object.values(state.sync).some((s) => s.ref === dsId);
  const refs = state.datasets.filter((d) => d.id !== dsId && state.markerCol[d.id] && !state.sync[d.id] && d.x_type === ds.x_type);
  h += `<h4 class="dh">2. 시간 맞춤</h4>`;
  if (usedAsRef) return { title, html: h + '<p class="note">이 데이터셋은 다른 데이터셋의 기준으로 쓰이고 있어 시간을 옮길 수 없습니다. 먼저 그쪽 정렬을 해제하세요.</p>' };
  h += `<p class="note">이 데이터셋(대상)의 마커를 기준 데이터셋의 같은 마커 위치로 맞춥니다. “길이 맞춤”은 두 마커 사이를 기준 길이로 늘이고 줄이며, 쉬는 구간처럼 제외하고 싶은 곳은 “길이 유지”로 두면 배율의 영향을 받지 않습니다.</p>`;
  if (!refs.length) return { title, html: h + '<p class="note">기준으로 삼을 다른 데이터셋이 없습니다. 기준 데이터셋의 “마커 · 시간 맞춤”에서 마커 컬럼을 먼저 선택하세요(같은 종류의 X축이어야 합니다).</p>' };
  h += `<select id="mkRef" class="input" aria-label="기준 데이터셋">${opt('', '맞추지 않음', m.refId)}${refs.map((d) => opt(d.id, `${d.name} (기준)`, m.refId)).join('')}</select>`;
  if (!m.refId) return { title, html: h + (state.sync[dsId] ? '<button type="button" class="btn wide" data-act="mk-clear">정렬 해제</button>' : '') };

  const an = analyzeSync(ds), isT = ds.x_type === 'datetime', tm = (x) => (isT ? fmtX(x, 'datetime').slice(5) : fmtX(x, 'n'));
  const lastIdx = (() => { const used = m.rows.map((r, i) => (r.use && r.j >= 0 ? i : -1)).filter((i) => i >= 0); return used.length ? used.reduce((a, b) => (m.rows[a].m.x > m.rows[b].m.x ? a : b)) : -1; })();
  const groups = new Map();
  m.rows.forEach((r) => { const g = groups.get(r.m.label) || { n: 0, on: 0, ok: 0 }; g.n++; if (r.j >= 0) g.ok++; if (r.use && r.j >= 0) g.on++; groups.set(r.m.label, g); });
  h += `<div class="mklabels" role="group" aria-label="시간 맞춤에 쓸 마커 이름"><span class="meta">시간 맞춤에 쓸 마커 이름 (이름별로 한 번에 켜고 끔)</span>${[...groups].slice(0, 60).map(([label, g]) => `<label class="chip-check" title="${esc(label)} · ${g.n}개 중 ${g.on}개 사용 (기준에 대응 ${g.ok}개)"><input type="checkbox" class="mkl-use" data-label="${esc(label)}" ${g.on === g.ok && g.ok > 0 ? 'checked' : ''} ${g.ok === 0 ? 'disabled' : ''} data-part="${g.on > 0 && g.on < g.ok ? 1 : 0}" />${esc(label)}<small>${g.n}</small></label>`).join('')}</div>`;
  h += `<div class="mkhead"><span>사용</span><span>대상 마커</span><span>기준 마커</span><span>다음 구간</span></div><div class="mkrows">` + m.rows.map((r, i) => `
    <div class="mkrow${r.use ? '' : ' off'}" data-i="${i}">
      <input type="checkbox" class="mkr-use" ${r.use ? 'checked' : ''} ${r.j < 0 ? 'disabled' : ''} aria-label="${esc(r.m.label)} 사용" />
      <span class="mkr-t"><b>${esc(r.m.label)}</b><small>${esc(tm(r.m.x))}</small></span>
      <select class="input sm mkr-ref" aria-label="${esc(r.m.label)}에 대응하는 기준 마커"><option value="-1">—</option>${m.rList.map((q, j) => opt(j, `${q.label} · ${tm(q.x)}`, r.j)).join('')}</select>
      <select class="input sm mkr-keep" ${!r.use || i === lastIdx ? 'disabled' : ''} aria-label="${esc(r.m.label)} 다음 구간 처리"><option value="0"${r.keep ? '' : ' selected'}>길이 맞춤</option><option value="1"${r.keep ? ' selected' : ''}>길이 유지</option></select>
    </div>`).join('') + '</div>';
  if (m.tList.length > 300) h += '<p class="note">마커가 많아 앞의 300개만 표시합니다.</p>';
  h += `<div class="mksum" aria-live="polite">${an.err ? `<p class="err">${esc(an.err)}</p>` : ''}${an.lines.map((l) => `<p class="${l.warn ? 'warn' : ''}">${esc(l.text)}</p>`).join('')}</div>
    <div class="row"><button type="button" class="btn btn-primary" data-act="mk-apply" ${an.err || !an.anchors.length ? 'disabled' : ''}>적용</button>
    <button type="button" class="btn" data-act="mk-clear" ${state.sync[dsId] ? '' : 'disabled'}>정렬 해제</button></div>`;
  return { title, html: h, after: (body) => $$('.mkl-use[data-part="1"]', body).forEach((el) => { el.indeterminate = true; }) };
};

function afterMarkerChange(dsId, { resetRange = false } = {}) {
  persistMarkers(dsId);
  if (resetRange) (state.syncZoom ? state.charts : affectedCharts(dsId)).forEach((c) => { c.xMin = c.xMax = null; });
  state.charts.forEach(renderChips);
  renderDatasets();
  scheduleRender(affectedCharts(dsId).map((c) => c.id)); saveDash();
}
DH.marker = {
  async change(e) {
    const t = e.target, dsId = mkState.dsId, m = mkState;
    try {
      if (t.id === 'mkCol') {
        if (t.value) state.markerCol[dsId] = t.value; else { delete state.markerCol[dsId]; delete state.sync[dsId]; m.refId = ''; }
        m.tList = await loadMarkerList(dsId); m.rows = [];
        if (m.refId) buildMarkerRows();
        afterMarkerChange(dsId); renderDrawer();
      } else if (t.id === 'mkRef') {
        m.refId = t.value; m.rList = m.refId ? await loadMarkerList(m.refId) : []; if (m.refId) buildMarkerRows(); renderDrawer();
      } else {
        if (t.classList.contains('mkl-use')) { m.rows.forEach((r) => { if (r.m.label === t.dataset.label && r.j >= 0) r.use = t.checked; }); renderDrawer(); return; }
        const row = t.closest('.mkrow'); if (!row) return;
        const r = m.rows[+row.dataset.i];
        if (t.classList.contains('mkr-use')) r.use = t.checked;
        else if (t.classList.contains('mkr-ref')) { r.j = Number(t.value); r.use = r.j >= 0; }
        else if (t.classList.contains('mkr-keep')) r.keep = t.value === '1';
        renderDrawer();
      }
    } catch (err) { toast(err.message, 'error'); }
  },
  click(e) {
    const act = e.target.closest('[data-act]') && e.target.closest('[data-act]').dataset.act, dsId = mkState.dsId, ds = dsById(dsId);
    if (act === 'mk-apply') {
      const an = analyzeSync(ds); if (an.err || !an.anchors.length) return;
      state.sync[dsId] = { ref: mkState.refId, anchors: an.anchors };
      afterMarkerChange(dsId, { resetRange: true }); renderDrawer();
      toast(`${ds.name}: ${dsById(mkState.refId).name} 기준으로 시간을 맞췄습니다 (마커 ${an.anchors.length}개).`, 'success');
    } else if (act === 'mk-clear') {
      delete state.sync[dsId]; mkState.refId = ''; mkState.rList = []; mkState.rows = [];
      afterMarkerChange(dsId, { resetRange: true }); renderDrawer(); toast('시간 맞춤을 해제했습니다.');
    }
  },
};

/* ─────────────── 파생 컬럼 서랍 ─────────────── */
const dv = { kind: 'diff', name: '', a: '', b: '', window: 10, expr: '' };
const DV_KINDS = { diff: 'A − B', sum: 'A + B', ratio: 'A ÷ B', ma: '이동평균 (A)', mstd: '이동 표준편차 (A)', delta: '변화량 (A − 직전 A)', expr: '사용자 수식' };
DRAWER_INIT.derived = (dsId) => {
  const ds = dsById(dsId), n = ds ? ds.numeric_cols : [];
  Object.assign(dv, { kind: 'diff', name: '', a: n[0] || '', b: n[1] || n[0] || '', window: 10, expr: '' });
};
const dvAuto = () => ({ diff: `${dv.a}_minus_${dv.b}`, sum: `${dv.a}_plus_${dv.b}`, ratio: `${dv.a}_per_${dv.b}`, ma: `${dv.a}_ma${dv.window}`, mstd: `${dv.a}_std${dv.window}`, delta: `${dv.a}_delta`, expr: 'expr' }[dv.kind]);
DRAWERS.derived = (dsId) => {
  const ds = dsById(dsId);
  if (!ds) { closeDrawer(); return { title: '', html: '' }; }
  const cols = ds.numeric_cols, sel = (id, cur) => `<select id="${id}" class="input">${cols.map((c) => opt(c, c, cur)).join('')}</select>`;
  const two = ['diff', 'sum', 'ratio'].includes(dv.kind), win = ['ma', 'mstd'].includes(dv.kind);
  const existing = (ds.derived || []).map((d) => `<li><span><b>${esc(d.name)}</b> <small>${esc(DV_KINDS[d.kind])}${d.kind === 'expr' ? ' · ' + esc(d.expr) : d.a ? ' · ' + esc(d.a) + (d.b && ['diff', 'sum', 'ratio'].includes(d.kind) ? ', ' + esc(d.b) : '') : ''}</small></span><button type="button" class="icon-btn dv-del" data-name="${esc(d.name)}" aria-label="${esc(d.name)} 삭제">${icon('x')}</button></li>`).join('');
  return {
    title: `${ds.name} · 파생 컬럼`,
    html: `<p class="note">기존 컬럼으로 계산한 새 컬럼을 만들어 일반 컬럼처럼 차트에 그립니다. 원본 파일은 바뀌지 않습니다.</p>
      ${existing ? `<ul class="dvlist">${existing}</ul>` : ''}
      <h4 class="dh">새 파생 컬럼</h4>
      ${fld('종류', `<select id="dvKind" class="input">${Object.entries(DV_KINDS).map(([k, t]) => opt(k, t, dv.kind)).join('')}</select>`)}
      ${dv.kind === 'expr'
        ? fld('수식', `<input id="dvExpr" class="input mono" value="${esc(dv.expr)}" placeholder="예: (power_w - 30) / temp_c" autocomplete="off" spellcheck="false" />`) + `<p class="note">컬럼 이름을 그대로 쓰고(공백이 있으면 “큰따옴표”로 감쌈), 숫자 · + − * / % · 괄호와 abs, sqrt, ln, log10, exp, power, round, floor, ceil, least, greatest, sin, cos를 쓸 수 있습니다.</p>`
        : fld(two ? 'A' : '대상 컬럼', sel('dvA', dv.a)) + (two ? fld('B', sel('dvB', dv.b)) : '') + (win ? fld('창 크기 (행 수)', `<input id="dvWin" class="input" type="number" min="2" max="100000" value="${dv.window}" />`) : '')}
      ${fld('이름', `<input id="dvName" class="input" value="${esc(dv.name)}" placeholder="${esc(dvAuto())}" maxlength="64" autocomplete="off" />`)}
      ${win || dv.kind === 'delta' ? '<p class="note">이동 통계·변화량은 X축 순서대로 계산합니다. 아주 큰 파일에서는 조회가 느려질 수 있어요.</p>' : ''}
      <button type="button" class="btn btn-primary wide" data-act="dv-add" ${cols.length || dv.kind === 'expr' ? '' : 'disabled'}>만들기</button>`,
  };
};
DH.derived = {
  input(e) {
    const t = e.target;
    if (t.id === 'dvName') dv.name = t.value; else if (t.id === 'dvExpr') dv.expr = t.value;
    else if (t.id === 'dvWin') dv.window = Number(t.value) || 10;
  },
  change(e) {
    const t = e.target;
    if (t.id === 'dvKind') { dv.kind = t.value; renderDrawer(); }
    else if (t.id === 'dvA') { dv.a = t.value; renderDrawer(); } else if (t.id === 'dvB') { dv.b = t.value; renderDrawer(); }
  },
  async click(e) {
    const dsId = drawer.arg, del = e.target.closest('.dv-del');
    try {
      if (del) {
        await api(`/api/datasets/${dsId}/derived/${encodeURIComponent(del.dataset.name)}`, { method: 'DELETE' });
        await refreshDatasets(); saveDerived(dsById(dsId)); renderDrawer(); toast(`삭제했습니다: ${del.dataset.name}`);
      } else if (e.target.closest('[data-act="dv-add"]')) {
        const body = { name: (dv.name.trim() || dvAuto()), kind: dv.kind, a: dv.a, b: dv.b, window: dv.window, expr: dv.expr };
        await post(`/api/datasets/${dsId}/derived`, body);
        await refreshDatasets(); saveDerived(dsById(dsId));
        dv.name = ''; renderDrawer(); toast(`파생 컬럼을 만들었습니다: ${body.name}. 왼쪽 목록에서 체크하면 차트에 그려집니다.`, 'success');
      }
    } catch (err) { toast(err.message, 'error'); }
  },
};

/* ─────────────── 시간 구간 · 북마크 서랍 ─────────────── */
const bookmarks = () => store.get('bookmarks', []);
DRAWERS.range = () => {
  const c = activeChart(), isDt = !!c && c.xType === 'datetime', r = viewRange(c), fx = (v) => (isDt ? fmtX(v, 'datetime') : fmtNum(v));
  const bms = bookmarks().map((b, i) => `<li><button type="button" class="bm-go" data-i="${i}"><b>${esc(b.name)}</b><small>${esc(b.dt ? fmtX(b.a, 'datetime') + ' ~ ' + fmtX(b.b, 'datetime') : fmtNum(b.a) + ' ~ ' + fmtNum(b.b))}</small></button><button type="button" class="icon-btn bm-del" data-i="${i}" aria-label="${esc(b.name)} 삭제">${icon('x')}</button></li>`).join('');
  return {
    title: '시간 구간 · 북마크',
    html: `<p class="note">대상 차트${c ? `(${esc(c.title)})` : ''}의 X 구간을 직접 지정합니다. 줌 연동이 켜져 있으면 시간축이 같은 차트가 함께 움직입니다.</p>
      <div class="grid2">${fld('시작', `<input id="rgFrom" class="input mono" value="${r ? esc(fx(r[0])) : ''}" placeholder="${isDt ? '2026-01-01 00:00:00' : '숫자'}" autocomplete="off" />`)}${fld('끝', `<input id="rgTo" class="input mono" value="${r ? esc(fx(r[1])) : ''}" placeholder="${isDt ? '2026-01-01 01:00:00' : '숫자'}" autocomplete="off" />`)}</div>
      <div class="row"><button type="button" class="btn btn-primary" data-act="rg-apply">구간 적용</button><button type="button" class="btn" data-act="rg-full">전체 구간</button></div>
      <h4 class="dh">북마크</h4>
      <div class="row"><input id="bmName" class="input" maxlength="40" placeholder="이름 (예: workload 1)" autocomplete="off" /><button type="button" class="btn" data-act="bm-save">현재 구간 저장</button></div>
      ${bms ? `<ul class="bmlist">${bms}</ul>` : '<p class="note">저장한 구간이 없습니다. 확대한 상태에서 이름을 붙여 저장하면 한 번에 다시 이동할 수 있어요.</p>'}`,
  };
};
function applyRange(a, b) {
  const c = activeChart(); if (!c) return;
  const targets = linked(c); targets.forEach((t) => { t.xMin = Math.min(a, b); t.xMax = Math.max(a, b); });
  renderCharts(targets.map((t) => t.id));
}
DH.range = {
  click(e) {
    const c = activeChart(), isDt = !!c && c.xType === 'datetime', px = (s) => (isDt ? parseX(s) : Number(s));
    const act = e.target.closest('[data-act]') && e.target.closest('[data-act]').dataset.act;
    if (act === 'rg-apply') {
      const a = px($('#rgFrom').value), b = px($('#rgTo').value);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) { toast('시작/끝 형식을 확인하세요.', 'error'); return; }
      applyRange(a, b);
    } else if (act === 'rg-full') { resetZoom(c ? linked(c) : state.charts); }
    else if (act === 'bm-save') {
      const r = viewRange(c); if (!r) { toast('차트가 아직 그려지지 않았습니다.', 'error'); return; }
      const name = $('#bmName').value.trim() || `구간 ${bookmarks().length + 1}`, all = bookmarks();
      if (all.length >= 50) { toast('북마크는 50개까지입니다.', 'error'); return; }
      all.push({ name: name.slice(0, 40), a: r[0], b: r[1], dt: isDt }); store.set('bookmarks', all); renderDrawer();
    } else {
      const go = e.target.closest('.bm-go'), del = e.target.closest('.bm-del');
      if (go) { const b = bookmarks()[+go.dataset.i]; if (b) { if (c && (c.xType === 'datetime') !== b.dt) toast('이 북마크는 다른 종류의 X축(시간/숫자)에서 저장했습니다.', 'error'); else applyRange(b.a, b.b); } }
      else if (del) { const all = bookmarks(); all.splice(+del.dataset.i, 1); store.set('bookmarks', all); renderDrawer(); }
    }
  },
};

/* ─────────────── 단축키 안내 서랍 ─────────────── */
const SHORTCUTS = [
  ['N', '차트 추가'], ['D', '대상 차트 복제'], ['E', '대상 차트 편집 서랍'], ['M', '대상 차트의 마커 수직선 켜고 끄기'], ['R', '전체 구간 보기'],
  [', .', '이전 / 다음 차트 선택'], ['1 – 9', 'n번째 차트 선택'], ['/', '컬럼 필터로 이동'], ['T', '시간 구간 · 북마크'], ['[', '사이드바 접기/펴기'],
  ['Ctrl+Z', '삭제한 차트 되돌리기'], ['Esc', '서랍 닫기'], ['?', '이 안내'],
  ['손잡이(⋮⋮) + 방향키', '차트 이동 (Shift와 함께: 크기 조절)'],
];
DRAWERS.help = () => ({ title: '키보드 단축키', html: `<p class="note">입력 칸에 커서가 있을 때는 동작하지 않습니다.</p><dl class="keys">${SHORTCUTS.map(([k, t]) => `<dt><kbd>${esc(k)}</kbd></dt><dd>${esc(t)}</dd>`).join('')}</dl>` });

/* ─────────────── 파일 탐색기 (경로만 연결, 복사 없음) ─────────────── */
const bw = { path: '', parent: null, entries: [], sel: new Set() };
async function browseTo(p) {
  try {
    const d = await api('/api/fs/list?path=' + encodeURIComponent(p));
    Object.assign(bw, { path: d.path, parent: d.parent, entries: d.entries }); store.set('lastDir', d.path);
  } catch (e) { toast(e.message, 'error'); }
  renderBrowse();
}
function renderBrowse() {
  $('#bwPath').value = bw.path; $('#bwUp').disabled = !bw.parent;
  $('#bwList').innerHTML = bw.entries.length ? bw.entries.map((e) => e.kind === 'dir'
    ? `<li><button type="button" class="bw-dir" data-p="${esc(e.full)}">${icon('folder')}<span>${esc(e.name)}</span></button></li>`
    : `<li><label class="bw-file"><input type="checkbox" data-p="${esc(e.full)}" ${bw.sel.has(e.full) ? 'checked' : ''} /><span>${esc(e.name)}</span><small>${fmtSize(e.size)}</small></label></li>`).join('')
    : '<li class="meta">CSV · TSV · Parquet 파일이 없는 폴더입니다.</li>';
  const recent = store.get('recent', []);
  $('#bwRecent').innerHTML = recent.length ? '<h4 class="dh">최근 연결 (누르면 바로 연결)</h4><div class="bw-chips">' + recent.map((p) => `<button type="button" class="chip-btn" data-p="${esc(p)}" title="${esc(p)}">${esc(p.split(/[\\/]/).pop())}</button>`).join('') + '</div>' : '';
  $('#bwConnect').disabled = !bw.sel.size; $('#bwConnect').textContent = bw.sel.size ? `선택한 ${bw.sel.size}개 연결` : '파일을 선택하세요';
}
async function openBrowse() { bw.sel.clear(); $('#dlgBrowse').showModal(); await browseTo(store.get('lastDir', '')); }
async function connectPaths(paths) {
  const ok = [];
  for (const path of paths) {
    try { const { dataset } = await post('/api/datasets/register-path', { path }); ok.push(dataset); }
    catch (e) { toast(`${path.split(/[\\/]/).pop()}: ${e.message}`, 'error'); }
  }
  if (!ok.length) return;
  rememberPaths(ok.map((d) => d.path));
  $('#dlgBrowse').close();
  await refreshDatasets(); renderActiveTab();
  toast(`${ok.length}개 파일을 연결했습니다.`, 'success'); ok.forEach(suggestParquet);
}
function initBrowse() {
  const dlg = $('#dlgBrowse');
  $('#btnBrowse').addEventListener('click', openBrowse);
  $('#bwClose').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  $('#bwUp').addEventListener('click', () => bw.parent && browseTo(bw.parent));
  $('#bwPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') browseTo(e.target.value.trim()); });
  $('#bwList').addEventListener('click', (e) => { const d = e.target.closest('.bw-dir'); if (d) browseTo(d.dataset.p); });
  $('#bwList').addEventListener('change', (e) => { const cb = e.target.closest('input[data-p]'); if (cb) { cb.checked ? bw.sel.add(cb.dataset.p) : bw.sel.delete(cb.dataset.p); renderBrowse(); } });
  $('#bwList').addEventListener('dblclick', (e) => { const f = e.target.closest('.bw-file'); if (f) connectPaths([$('input', f).dataset.p]); });
  $('#bwRecent').addEventListener('click', (e) => { const b = e.target.closest('.chip-btn'); if (b) connectPaths([b.dataset.p]); });
  $('#bwConnect').addEventListener('click', () => connectPaths([...bw.sel]));
}

/* ─────────────── 레이아웃 저장 / 불러오기 ─────────────── */
function exportLayout() {
  const doc = {
    app: 'ts-studio-pro', version: $('#appVersion').textContent, saved: new Date().toISOString(),
    dash: dashSnapshot(), markerCol: store.get('markerCol', {}), sync: store.get('sync', {}), derived: store.get('derived', {}), bookmarks: bookmarks(),
  };
  downloadBlob(new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' }), 'ts-studio-layout.json');
  toast('레이아웃을 저장했습니다. 데이터 파일은 경로로만 기억하므로 같은 경로의 파일을 연결하면 그대로 복원됩니다.', 'success');
}
async function importLayout(file) {
  let doc;
  try { doc = JSON.parse(await file.text()); } catch { toast('JSON 파일을 읽을 수 없습니다.', 'error'); return; }
  if (!doc || doc.app !== 'ts-studio-pro' || !doc.dash || !Array.isArray(doc.dash.charts)) { toast('TS Studio Pro 레이아웃 파일이 아닙니다.', 'error'); return; }
  if (!confirm('현재 차트 배치를 불러온 레이아웃으로 바꿉니다. 계속할까요?')) return;
  const merge = (k, v) => { if (v && typeof v === 'object' && !Array.isArray(v)) store.set(k, { ...store.get(k, {}), ...v }); };
  merge('markerCol', doc.markerCol); merge('sync', doc.sync); merge('derived', doc.derived);
  if (Array.isArray(doc.bookmarks)) store.set('bookmarks', doc.bookmarks.filter((b) => b && Number.isFinite(+b.a) && Number.isFinite(+b.b)).slice(0, 50).map((b) => ({ name: String(b.name || '').slice(0, 40), a: +b.a, b: +b.b, dt: !!b.dt })));
  try {
    state.markerCol = {}; state.sync = {};
    await refreshDatasets();
    applyDash(doc.dash, { replace: true });
    renderDatasets(); renderTargetSelect(); renderActiveTab(); saveDash();
    const missing = state.charts.reduce((n, c) => n + (c.orphans || []).length, 0);
    toast(missing ? `레이아웃을 불러왔습니다. 연결되지 않은 파일의 시리즈 ${missing}개는 파일을 연결하면 자동으로 나타납니다.` : '레이아웃을 불러왔습니다.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

/* ─────────────── 단축키 ─────────────── */
const typing = (el) => !!el && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable);
function initShortcuts() {
  document.addEventListener('keydown', (e) => {
    if ($('#dlgBrowse').open) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'z') { if (!typing(e.target)) { e.preventDefault(); undoRemove(); } return; }
    if (e.key === 'Escape' && drawer.kind && !typing(e.target)) { closeDrawer(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    const c = activeChart(), k = e.key, idx = state.charts.indexOf(c);
    const go = (i) => { const t = state.charts[(i + state.charts.length) % state.charts.length]; if (t) { setActive(t.id); t.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } };
    if (k === 'n' || k === 'N') { e.preventDefault(); $('#btnAddChart').click(); }
    else if ((k === 'd' || k === 'D') && c) { e.preventDefault(); duplicateChart(c.id); }
    else if ((k === 'e' || k === 'E') && c) { e.preventDefault(); drawer.kind === 'chart' ? closeDrawer() : openDrawer('chart', { id: c.id, tab: 'series' }); }
    else if ((k === 'm' || k === 'M') && c) { e.preventDefault(); const b = $('.chart-mk', c.el); if (b && !b.hidden) b.click(); else toast('이 차트에는 마커가 없습니다. 데이터셋의 “마커 · 시간 맞춤”에서 마커 컬럼을 고르세요.'); }
    else if (k === 'r' || k === 'R') { e.preventDefault(); resetZoom(state.charts); }
    else if (k === 't' || k === 'T') { e.preventDefault(); drawer.kind === 'range' ? closeDrawer() : openDrawer('range'); }
    else if (k === ',') go(idx - 1); else if (k === '.') go(idx + 1);
    else if (/^[1-9]$/.test(k) && state.charts[+k - 1]) go(+k - 1);
    else if (k === '/') { e.preventDefault(); sidebarApi.open(); sidebarApi.openSection('datasets'); $('#globalFilter').focus(); }
    else if (k === '?') { e.preventDefault(); drawer.kind === 'help' ? closeDrawer() : openDrawer('help'); }
  });
}

/* ─────────────── 시작 ─────────────── */
function initTools() {
  const body = $('#drawerBody');
  $('#drawerClose').addEventListener('click', closeDrawer);
  ['input', 'change', 'click'].forEach((ev) => body.addEventListener(ev, (e) => { const h = DH[drawer.kind]; if (h && h[ev]) h[ev](e); }));
  $('#btnRange').addEventListener('click', () => (drawer.kind === 'range' ? closeDrawer() : openDrawer('range')));
  $('#btnHelp').addEventListener('click', () => (drawer.kind === 'help' ? closeDrawer() : openDrawer('help')));
  $('#btnExport').addEventListener('click', exportLayout);
  $('#btnImport').addEventListener('click', () => $('#fileImport').click());
  $('#fileImport').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importLayout(f); });
  initBrowse(); initShortcuts();
}
