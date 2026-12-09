/* РЭС НЭСК · 3D-ГИС АСКУЭ — клиентская часть */
'use strict';

/* ================== настройки ================== */
const STYLE_NIGHT = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const STYLE_DAY = 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json';
const KG_BOUNDS = [[69.2, 39.15], [80.3, 43.3]];
const DEFAULT_THRESHOLDS = {
  substation: { warning: 7.5, anomaly: 12.5 },
  transformer: { warning: 8.0, anomaly: 14.5 }
};
const COLORS = { normal: '#10b981', warning: '#f59e0b', anomaly: '#ef4444' };
const STATUS_RU = { normal: 'Норма', warning: 'Внимание', anomaly: 'Аномалия' };
const KIND_RU = { substation: 'ПС', transformer: 'ТП' };
const SPAN_10KV_M = 60;   // типовой пролёт ВЛ-10 кВ
const SPAN_04KV_M = 40;   // типовой пролёт ВЛ-0,4 кВ
const FAR_TP_KM = 5;      // дальше — вероятно, питается от ТП, которого нет в базе

/** Стиль на случай, если подложка CARTO недоступна (нет интернета) */
const FALLBACK_STYLE = (dark) => ({
  version: 8,
  name: 'offline',
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': dark ? '#0f1722' : '#e9efe6' } }]
});

/* ================== состояние ================== */
const state = {
  meta: {},
  thresholds: DEFAULT_THRESHOLDS,
  baseNodes: [],      // исходные данные с сервера
  nodes: [],          // текущий набор (сервер или CSV)
  byId: new Map(),
  source: 'server',   // server | csv
  osm: null,
  selectedId: null,
  route: null,        // {fc, pin}
  dark: true,
  styleOffline: false
};

const $ = (id) => document.getElementById(id);
const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtKwh = (v) => (v == null || isNaN(v) ? '—' : nf0.format(v));
const fmtPct = (v) => (v == null || isNaN(v) ? '—' : nf1.format(v) + '%');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function storeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function storeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* приватный режим */ } }

function showNotice(msg, isErr = false) {
  const el = $('notice');
  el.hidden = !msg;
  el.className = 'notice' + (isErr ? ' err' : '');
  el.textContent = msg || '';
}

/* ================== геометрия ================== */
function distM(lon1, lat1, lon2, lat2) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
function lineLengthM(coords) {
  let s = 0;
  for (let i = 1; i < coords.length; i++) s += distM(...coords[i - 1], ...coords[i]);
  return s;
}
/** Круг радиусом radiusM метров — основание 3D-колонны */
function circle(lon, lat, radiusM, steps = 24) {
  const dLat = radiusM / 111320;
  const dLon = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const a = (2 * Math.PI * i) / steps;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return [ring];
}
/** Точки опор вдоль линии с шагом stepM метров */
function polesAlong(coords, stepM, max = 400) {
  const out = [];
  let carry = stepM;
  for (let i = 1; i < coords.length && out.length < max; i++) {
    const a = coords[i - 1], b = coords[i];
    const seg = distM(...a, ...b);
    let pos = carry;
    while (pos <= seg && out.length < max) {
      const t = pos / seg;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      pos += stepM;
    }
    carry = pos - seg;
  }
  return out;
}

/* ================== данные ================== */
function statusFor(kind, pct) {
  const t = state.thresholds[kind] || state.thresholds.transformer;
  if (pct >= t.anomaly) return 'anomaly';
  if (pct >= t.warning) return 'warning';
  return 'normal';
}

/** Приводит объекты к единому виду, считает недостающие поля, связывает ТП с ПС */
function normalizeNodes(list) {
  const nodes = list.map((p, i) => {
    const n = { ...p };
    n.kind = n.kind === 'substation' ? 'substation' : 'transformer';
    n.id = n.id || `OBJ-${i + 1}`;
    n.lon = Number(n.lon); n.lat = Number(n.lat);
    if (n.loss_pct == null && n.input_kwh && n.useful_kwh != null) {
      n.loss_kwh = n.input_kwh - n.useful_kwh;
      n.loss_pct = +(n.loss_kwh / n.input_kwh * 100).toFixed(1);
    }
    n.loss_pct = Number(n.loss_pct) || 0;
    if (n.input_kwh != null && n.loss_kwh == null) n.loss_kwh = Math.round(n.input_kwh * n.loss_pct / 100);
    if (n.useful_kwh == null && n.input_kwh != null) n.useful_kwh = n.input_kwh - n.loss_kwh;
    n.status = statusFor(n.kind, n.loss_pct);
    if (n.meters_online != null && n.meters_count) n.askue_pct = +(n.meters_online / n.meters_count * 100).toFixed(1);
    return n;
  }).filter((n) => isFinite(n.lon) && isFinite(n.lat));

  // связь ТП → ПС: по parent_id, иначе по названию
  const ids = new Map(nodes.map((n) => [n.id, n]));
  const psByName = new Map(nodes.filter((n) => n.kind === 'substation').map((n) => [String(n.name).trim().toLowerCase(), n]));
  nodes.forEach((n) => {
    if (n.kind !== 'transformer') return;
    let parent = n.parent_id && ids.get(n.parent_id);
    if (!parent && n.parent_ps) parent = psByName.get(String(n.parent_ps).trim().toLowerCase());
    if (parent && parent.kind === 'substation') { n.parent_id = parent.id; n.parent_ps = parent.name; }
    else n.parent_id = null;
  });
  return nodes;
}

function setNodes(nodes, source) {
  state.nodes = nodes;
  state.source = source;
  state.byId = new Map(nodes.map((n) => [n.id, n]));
  $('resetBtn').hidden = source === 'server';
  closeCard();
  refresh();
}

function filters() {
  return { kind: $('fKind').value, status: $('fStatus').value };
}
function visibleNodes() {
  const f = filters();
  return state.nodes.filter((n) => (f.kind === 'all' || n.kind === f.kind) && (f.status === 'all' || n.status === f.status));
}

function buildFeatures(nodes) {
  const vis = new Set(nodes.map((n) => n.id));
  const pts = [], cyl = [], lines = [];
  nodes.forEach((n) => {
    const props = { id: n.id, name: n.name, kind: n.kind, status: n.status, loss_pct: n.loss_pct };
    pts.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [n.lon, n.lat] }, properties: props });
    const isPs = n.kind === 'substation';
    cyl.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: circle(n.lon, n.lat, isPs ? 70 : 45) },
      properties: { ...props, h: Math.max(15, n.loss_pct * (isPs ? 20 : 13)) }
    });
    if (n.parent_id && vis.has(n.parent_id)) {
      const p = state.byId.get(n.parent_id);
      lines.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[p.lon, p.lat], [n.lon, n.lat]] },
        properties: { id: n.id, status: n.status }
      });
    }
  });
  const fc = (features) => ({ type: 'FeatureCollection', features });
  return { pts: fc(pts), cyl: fc(cyl), lines: fc(lines) };
}

/* ================== карта ================== */
let map;
const hoverPopup = () => new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, className: 'hover-pop' });
let hover = null;

async function resolveStyle(dark) {
  const url = dark ? STYLE_NIGHT : STYLE_DAY;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error(r.status);
    state.styleOffline = false;
    return await r.json();
  } catch {
    state.styleOffline = true;
    return FALLBACK_STYLE(dark);
  }
}

function labelFont() {
  const style = map.getStyle();
  if (!style || !style.glyphs) return null;
  for (const l of style.layers) {
    const f = l.layout && l.layout['text-font'];
    if (Array.isArray(f) && f.every((x) => typeof x === 'string')) return f;
  }
  return null;
}

const colorExpr = ['match', ['get', 'status'], 'anomaly', COLORS.anomaly, 'warning', COLORS.warning, COLORS.normal];

function addLayers() {
  const empty = { type: 'FeatureCollection', features: [] };
  ['net-lines', 'net-cyl', 'net-pts', 'route', 'osm'].forEach((id) => {
    if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
  });

  map.addLayer({
    id: 'osm-dots', type: 'circle', source: 'osm',
    layout: { visibility: $('tOsm').checked ? 'visible' : 'none' },
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 14, 4],
      'circle-color': state.dark ? '#94a3b8' : '#475569',
      'circle-opacity': 0.75
    }
  });
  map.addLayer({
    id: 'lines', type: 'line', source: 'net-lines',
    layout: { 'line-cap': 'round', visibility: $('tLines').checked ? 'visible' : 'none' },
    paint: {
      'line-color': colorExpr,
      'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1, 14, 2.5],
      'line-opacity': 0.7,
      'line-dasharray': [2, 1.5]
    }
  });
  map.addLayer({
    id: 'route-10', type: 'line', source: 'route', filter: ['==', ['get', 'r'], 'mv'],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#a855f7', 'line-width': 3, 'line-dasharray': [1.5, 1] }
  });
  map.addLayer({
    id: 'route-04', type: 'line', source: 'route', filter: ['==', ['get', 'r'], 'lv'],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#c084fc', 'line-width': 4 }
  });
  map.addLayer({
    id: 'route-poles', type: 'circle', source: 'route', filter: ['==', ['get', 'r'], 'pole'],
    minzoom: 13,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 2, 17, 4.5],
      'circle-color': '#facc15', 'circle-stroke-width': 1, 'circle-stroke-color': '#1e1b4b'
    }
  });
  map.addLayer({
    id: 'cylinders', type: 'fill-extrusion', source: 'net-cyl',
    layout: { visibility: $('tCyl').checked ? 'visible' : 'none' },
    paint: {
      'fill-extrusion-color': colorExpr,
      // на крупном масштабе колонны пониже, чтобы не закрывали трассу до дома
      'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 10, 0, 12, ['get', 'h'], 15.5, ['get', 'h'], 17.5, ['*', ['get', 'h'], 0.3]],
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.88
    }
  });
  map.addLayer({
    id: 'sel-ring', type: 'circle', source: 'net-pts', filter: ['==', ['get', 'id'], state.selectedId || ''],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 16, 12, 14, 16, 22],
      'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 3,
      'circle-stroke-color': state.dark ? '#ffffff' : '#0f172a'
    }
  });
  map.addLayer({
    id: 'dots', type: 'circle', source: 'net-pts',
    paint: {
      // zoom-интерполяция обязана быть на верхнем уровне выражения
      'circle-radius': ['interpolate', ['linear'], ['zoom'],
        5, ['case', ['==', ['get', 'kind'], 'substation'], 9, 5],
        10, ['case', ['==', ['get', 'kind'], 'substation'], 9, 6],
        13.5, ['case', ['==', ['get', 'kind'], 'substation'], 6, 4],
        16, ['case', ['==', ['get', 'kind'], 'substation'], 4, 3]],
      'circle-color': colorExpr,
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 1, 15, 0.35],
      'circle-stroke-width': ['case', ['==', ['get', 'kind'], 'substation'], 2, 1],
      'circle-stroke-color': state.dark ? '#ffffff' : '#0f172a'
    }
  });

  const font = labelFont();
  if (font) {
    map.addLayer({
      id: 'labels', type: 'symbol', source: 'net-pts', minzoom: 11,
      layout: {
        visibility: $('tLabels').checked ? 'visible' : 'none',
        'text-field': ['concat', ['get', 'name'], '\n', ['number-format', ['get', 'loss_pct'], { 'max-fraction-digits': 1 }], '%'],
        'text-font': font, 'text-size': 11, 'text-offset': [0, 1.3], 'text-anchor': 'top',
        'text-max-width': 12, 'text-optional': true
      },
      paint: {
        'text-color': state.dark ? '#e6edf3' : '#0f2416',
        'text-halo-color': state.dark ? 'rgba(11,17,26,0.9)' : 'rgba(255,255,255,0.95)',
        'text-halo-width': 1.4
      }
    });
  }
  $('tLabels').disabled = !font;
  $('tLabels').parentElement.classList.toggle('disabled', !font);

  pushData();
  if (state.osm) map.getSource('osm').setData(state.osm);
  if (state.route) map.getSource('route').setData(state.route.fc);
}

function pushData() {
  if (!map || !map.getSource('net-pts')) return;
  const f = buildFeatures(visibleNodes());
  map.getSource('net-pts').setData(f.pts);
  map.getSource('net-cyl').setData(f.cyl);
  map.getSource('net-lines').setData(f.lines);
}

function setLayerVisible(id, on) {
  if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}

function flyTo(lon, lat, zoom, extra = {}) {
  map.flyTo({ center: [lon, lat], zoom, pitch: zoom >= 11 ? 55 : 30, duration: 1100, essential: true, ...extra });
}
function fitAll() {
  const nodes = state.nodes.length ? state.nodes : null;
  if (!nodes) return map.fitBounds(KG_BOUNDS, { padding: 40, pitch: 20 });
  const b = new maplibregl.LngLatBounds();
  nodes.forEach((n) => b.extend([n.lon, n.lat]));
  map.fitBounds(b, { padding: panelPadding(60), maxZoom: 13, pitch: 25, duration: 1000 });
}
/** Отступ слева под панель, чтобы объекты не прятались за ней */
function panelPadding(base) {
  const desktop = window.innerWidth > 760;
  const panel = desktop && !document.body.classList.contains('panel-hidden');
  const card = desktop && !$('card').hidden;
  return { top: base, bottom: base, right: card ? 370 : base, left: panel ? 390 : base };
}

function bindMapEvents() {
  const hoverLayers = ['dots', 'cylinders'];
  hoverLayers.forEach((layer) => {
    map.on('mousemove', layer, (e) => {
      const p = e.features[0].properties;
      map.getCanvas().style.cursor = 'pointer';
      const n = state.byId.get(p.id);
      if (!n) return;
      if (!hover) hover = hoverPopup();
      hover.setLngLat([n.lon, n.lat])
        .setHTML(`<b>${esc(n.name)}</b><br>${KIND_RU[n.kind]} · потери <b style="color:${COLORS[n.status]}">${fmtPct(n.loss_pct)}</b>`)
        .addTo(map);
    });
    map.on('mouseleave', layer, () => {
      map.getCanvas().style.cursor = '';
      if (hover) { hover.remove(); hover = null; }
    });
    map.on('click', layer, (e) => {
      e.preventDefault();
      selectObject(e.features[0].properties.id, { fly: false });
    });
  });

  map.on('click', 'osm-dots', (e) => {
    if (e.defaultPrevented) return;
    const p = e.features[0].properties;
    const kind = p.power === 'substation' ? 'Подстанция' : 'Трансформатор';
    new maplibregl.Popup({ offset: 8 })
      .setLngLat(e.features[0].geometry.coordinates)
      .setHTML(`<b>${esc(p.name || kind)}</b><br>${kind} (OSM)` +
        (p.voltage ? `<br>Напряжение: ${esc(p.voltage)} В` : '') +
        (p.operator ? `<br>Оператор: ${esc(p.operator)}` : '') +
        `<br><a href="https://www.openstreetmap.org/${esc(p.osm_id)}" target="_blank" rel="noopener">Открыть в OSM ↗</a>`)
      .addTo(map);
  });

  map.on('dblclick', (e) => {
    e.preventDefault();
    showPowerFor(e.lngLat.lng, e.lngLat.lat, 'Точка на карте', false);
  });
}

async function setTheme(dark) {
  state.dark = dark;
  document.body.classList.toggle('day', !dark);
  $('themeBtn').textContent = dark ? '☀️ День' : '🌙 Ночь';
  storeSet('nesk-theme', dark ? 'night' : 'day');
  if (!map) return;
  const style = await resolveStyle(dark);
  map.once('style.load', () => { addLayers(); renderLegend(); });
  map.setStyle(style, { diff: false });
}

/* ================== панель: статистика и список ================== */
function refresh() {
  pushData();
  renderStats();
  renderList();
}

function renderStats() {
  const nodes = visibleNodes();
  const tps = nodes.filter((n) => n.kind === 'transformer');
  const base = tps.length ? tps : nodes;
  const sum = (arr, k) => arr.reduce((a, n) => a + (Number(n[k]) || 0), 0);
  const loss = sum(nodes, 'loss_kwh');
  const inp = sum(base, 'input_kwh');
  const pct = inp ? sum(base, 'loss_kwh') / inp * 100 : NaN;
  const withAskue = nodes.filter((n) => n.meters_online != null && n.meters_count);
  const askue = withAskue.length ? sum(withAskue, 'meters_online') / sum(withAskue, 'meters_count') * 100 : NaN;
  const cnt = { normal: 0, warning: 0, anomaly: 0 };
  nodes.forEach((n) => cnt[n.status]++);

  $('kLoss').textContent = fmtKwh(loss);
  $('kPct').textContent = fmtPct(pct);
  $('kPct').className = 'kpi-num ' + (isNaN(pct) ? '' : 'c-' + { normal: 'ok', warning: 'warn', anomaly: 'bad' }[statusFor('transformer', pct)]);
  $('kBad').textContent = `${cnt.warning + cnt.anomaly} из ${nodes.length}`;
  $('kAskue').textContent = fmtPct(askue);

  const bar = $('statusBar');
  bar.innerHTML = ['anomaly', 'warning', 'normal'].map((s) =>
    `<span style="flex-grow:${cnt[s]};background:${COLORS[s]}" title="${STATUS_RU[s]}: ${cnt[s]}"></span>`).join('');
}

function sortedListNodes() {
  const q = $('qObj').value.trim().toLowerCase();
  const sort = $('sortBy').value;
  let list = visibleNodes();
  if (q) list = list.filter((n) => [n.name, n.region, n.parent_ps, n.id].some((v) => String(v || '').toLowerCase().includes(q)));
  const cmp = {
    pct: (a, b) => b.loss_pct - a.loss_pct,
    kwh: (a, b) => (b.loss_kwh || 0) - (a.loss_kwh || 0),
    name: (a, b) => String(a.name).localeCompare(String(b.name), 'ru', { numeric: true })
  }[sort];
  return list.sort(cmp);
}

function renderList() {
  const box = $('topList');
  const list = sortedListNodes();
  if (!list.length) {
    box.innerHTML = `<div class="empty">Ничего не найдено.<br>Измените фильтры или запрос.</div>`;
    return;
  }
  box.innerHTML = list.map((n) => `
    <div class="item st-${n.status}${n.id === state.selectedId ? ' active' : ''}" role="listitem" tabindex="0" data-id="${esc(n.id)}">
      <div><b>${esc(n.name)}</b><div class="meta">${KIND_RU[n.kind]} · ${esc(n.region || '')}${n.loss_kwh != null ? ' · ' + fmtKwh(n.loss_kwh) + ' кВт·ч' : ''}</div></div>
      <span class="tag tag-${n.status}">${fmtPct(n.loss_pct)}</span>
    </div>`).join('');
}

/* ================== карточка объекта ================== */
function sparkline(values, labels, kind) {
  if (!Array.isArray(values) || values.length < 2) return '';
  const W = 300, H = 92, pl = 26, pr = 8, pt = 8, pb = 18;
  const t = state.thresholds[kind] || state.thresholds.transformer;
  const max = Math.max(...values, t.anomaly) * 1.1, min = 0;
  const x = (i) => pl + (i / (values.length - 1)) * (W - pl - pr);
  const y = (v) => pt + (1 - (v - min) / (max - min)) * (H - pt - pb);
  const path = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${path}L${x(values.length - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`;
  const last = values[values.length - 1];
  const col = COLORS[statusFor(kind, last)];
  const dots = values.map((v, i) =>
    `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${i === values.length - 1 ? 3.5 : 2}" fill="${COLORS[statusFor(kind, v)]}"><title>${esc(labels?.[i] || '')}: ${nf1.format(v)}%</title></circle>`).join('');
  const hline = (v, c, txt) =>
    `<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" stroke="${c}" stroke-dasharray="3 3" stroke-width="1" opacity="0.8"/>` +
    `<text x="${pl - 3}" y="${y(v) + 3}" text-anchor="end">${String(txt).replace('.', ',')}</text>`;
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="Потери за 12 месяцев">
    <defs><linearGradient id="sg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity="0.35"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
    ${hline(t.anomaly, COLORS.anomaly, t.anomaly)}${hline(t.warning, COLORS.warning, t.warning)}
    <path d="${area}" fill="url(#sg)"/><path d="${path}" fill="none" stroke="${col}" stroke-width="2"/>
    ${dots}
    <text x="${pl}" y="${H - 4}">${esc(labels?.[0] || '')}</text>
    <text x="${W - pr}" y="${H - 4}" text-anchor="end">${esc(labels?.[labels.length - 1] || '')}</text>
  </svg>`;
}

function selectObject(id, { fly = true } = {}) {
  const n = state.byId.get(id);
  if (!n) return;
  state.selectedId = id;
  if (map.getLayer('sel-ring')) map.setFilter('sel-ring', ['==', ['get', 'id'], id]);
  document.querySelectorAll('.item.active').forEach((el) => el.classList.remove('active'));
  const li = document.querySelector(`.item[data-id="${CSS.escape(id)}"]`);
  if (li) { li.classList.add('active'); li.scrollIntoView({ block: 'nearest' }); }
  renderCard(n);
  if (window.innerWidth <= 760) document.body.classList.add('panel-hidden'); // на телефоне освобождаем карту
  if (fly) flyTo(n.lon, n.lat, n.kind === 'substation' ? 13.5 : 15, { padding: panelPadding(40) });
}

function renderCard(n) {
  const card = $('card');
  const isPs = n.kind === 'substation';
  const row = (k, v) => (v == null || v === '' ? '' : `<dt>${k}</dt><dd>${v}</dd>`);
  const children = isPs ? state.nodes.filter((c) => c.parent_id === n.id).sort((a, b) => b.loss_pct - a.loss_pct) : [];
  const parent = n.parent_id ? state.byId.get(n.parent_id) : null;
  const usefulShare = n.input_kwh ? Math.max(0, Math.min(100, (n.useful_kwh / n.input_kwh) * 100)) : null;

  card.innerHTML = `
    <button class="btn-ghost close" id="cardClose" title="Закрыть (Esc)" aria-label="Закрыть">✕</button>
    <h2>${esc(n.name)}</h2>
    <div class="sub">${esc(n.kind_label || (isPs ? 'Подстанция' : 'Трансформаторный пункт'))} · ${esc(n.voltage || '')}</div>
    <div style="margin-top:8px"><span class="tag tag-${n.status}">${STATUS_RU[n.status]} · потери ${fmtPct(n.loss_pct)}</span></div>

    <h3>Баланс${periodText() ? ' · ' + esc(periodText()) : ''}</h3>
    <dl class="kv">
      ${row('Отпуск в сеть', fmtKwh(n.input_kwh) + ' кВт·ч')}
      ${row(isPs ? 'Отпущено с шин (ТП + фидеры)' : 'Полезный отпуск (счётчики)', n.useful_kwh != null ? fmtKwh(n.useful_kwh) + ' кВт·ч' : null)}
      ${row('Потери', `<b style="color:${COLORS[n.status]}">${fmtKwh(n.loss_kwh)} кВт·ч</b>`)}
      ${isPs ? row('В т. ч. на ТП из базы', n.tp_input_kwh != null ? fmtKwh(n.tp_input_kwh) + ' кВт·ч' : null) : ''}
      ${isPs ? row('Прочие фидеры', n.other_feeders_kwh != null ? fmtKwh(n.other_feeders_kwh) + ' кВт·ч' : null) : ''}
    </dl>
    ${usefulShare != null ? `<div class="balance" title="Доля полезного отпуска"><span style="width:${usefulShare}%"></span><span style="flex:1;background:${COLORS[n.status]}"></span></div>` : ''}

    ${n.history ? `<h3>Потери за 12 месяцев, %</h3>${sparkline(n.history, state.meta.history_labels, n.kind)}` : ''}

    <h3>Сведения</h3>
    <dl class="kv">
      ${row('Регион', esc(n.region))}
      ${row('Питание от', parent ? `<a href="#" class="link" data-goto="${esc(parent.id)}">${esc(parent.name)}</a>` : esc(n.parent_ps))}
      ${row('Мощность', n.capacity_kva ? n.capacity_kva + ' кВА' : null)}
      ${row('Счётчиков', n.meters_count != null ? nf0.format(n.meters_count) : null)}
      ${row('На связи (АСКУЭ)', n.meters_online != null ? `${nf0.format(n.meters_online)} · ${fmtPct(n.askue_pct)}` : null)}
      ${row('Координаты', `${n.lat.toFixed(5)}, ${n.lon.toFixed(5)}`)}
      ${row('Код', esc(n.id))}
    </dl>

    ${children.length ? `<h3>Питаемые ТП (${children.length})</h3><div class="children">${children.map((c) => `
      <div class="item st-${c.status}" tabindex="0" data-goto="${esc(c.id)}"><div><b>${esc(c.name)}</b><div class="meta">${fmtKwh(c.loss_kwh)} кВт·ч</div></div><span class="tag tag-${c.status}">${fmtPct(c.loss_pct)}</span></div>`).join('')}</div>` : ''}

    <div class="actions">
      <button class="btn" id="cardFly">Показать на карте</button>
      <a class="btn-ghost" style="text-decoration:none" target="_blank" rel="noopener"
         href="https://www.google.com/maps?q=${n.lat},${n.lon}">Google Maps ↗</a>
    </div>`;
  card.hidden = false;
  $('cardClose').onclick = closeCard;
  $('cardFly').onclick = () => flyTo(n.lon, n.lat, n.kind === 'substation' ? 13.5 : 15.5, { padding: panelPadding(40) });
  card.querySelectorAll('[data-goto]').forEach((el) => {
    const go = (e) => { e.preventDefault(); selectObject(el.dataset.goto); };
    el.addEventListener('click', go);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(e); });
  });
}

function closeCard() {
  $('card').hidden = true;
  state.selectedId = null;
  if (map && map.getLayer('sel-ring')) map.setFilter('sel-ring', ['==', ['get', 'id'], '']);
  document.querySelectorAll('.item.active').forEach((el) => el.classList.remove('active'));
}

function periodText() {
  const p = state.meta.period;
  if (!p || state.source !== 'server') return '';
  const [y, m] = p.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
}

function renderLegend() {
  const t = state.thresholds;
  $('legend').innerHTML = `
    <div><i style="background:${COLORS.normal}"></i>Норма <span class="muted">ТП &lt;${t.transformer.warning}% · ПС &lt;${t.substation.warning}%</span></div>
    <div><i style="background:${COLORS.warning}"></i>Внимание</div>
    <div><i style="background:${COLORS.anomaly}"></i>Аномалия <span class="muted">ТП ≥${t.transformer.anomaly}% · ПС ≥${t.substation.anomaly}%</span></div>
    <div class="muted">Высота колонны = % потерь</div>
    ${state.route ? '<div><i style="background:#c084fc;border-radius:2px"></i>Ввод 0,4 кВ · <i style="background:#facc15"></i>опоры</div>' : ''}
    ${state.styleOffline ? '<div class="c-warn">Подложка недоступна (офлайн)</div>' : ''}`;
}

/* ================== путь питания к адресу ================== */
async function routeLeg(a, b) {
  const coords = `${a[0].toFixed(6)},${a[1].toFixed(6)};${b[0].toFixed(6)},${b[1].toFixed(6)}`;
  // 1) через свой сервер (кэш + корректный User-Agent)
  try {
    const r = await fetch(`api/route?coords=${encodeURIComponent(coords)}`, { signal: AbortSignal.timeout(16000) });
    if (r.ok) {
      const d = await r.json();
      return { coords: d.coordinates, meters: d.distance_m, byStreet: true };
    }
  } catch { /* пробуем напрямую */ }
  // 2) напрямую из браузера
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(12000) });
    const d = await r.json();
    if (d.code === 'Ok' && d.routes?.length) {
      return { coords: d.routes[0].geometry.coordinates, meters: d.routes[0].distance, byStreet: true };
    }
  } catch { /* прямая линия */ }
  // 3) по прямой
  return { coords: [a, b], meters: distM(...a, ...b), byStreet: false };
}

function clearRoute() {
  state.route?.pin?.remove();
  state.route = null;
  if (map.getSource('route')) map.getSource('route').setData({ type: 'FeatureCollection', features: [] });
  $('addrOut').hidden = true;
  renderLegend();
}

async function showPowerFor(lon, lat, title, exact) {
  const tps = state.nodes.filter((n) => n.kind === 'transformer');
  const out = $('addrOut');
  out.hidden = false;
  if (!tps.length) { out.textContent = 'В текущих данных нет ни одного ТП.'; return; }

  let best = null, bestD = Infinity;
  tps.forEach((tp) => { const d = distM(lon, lat, tp.lon, tp.lat); if (d < bestD) { bestD = d; best = tp; } });
  const ps = best.parent_id ? state.byId.get(best.parent_id) : null;

  state.route?.pin?.remove();
  const pin = new maplibregl.Marker({ color: '#9333ea' }).setLngLat([lon, lat]).addTo(map);
  state.route = { pin, fc: { type: 'FeatureCollection', features: [] } };
  out.innerHTML = '<span class="spin" style="display:inline-block;width:14px;height:14px;border-width:2px;vertical-align:-2px"></span> Строим путь питания…';

  const [mv, lv] = await Promise.all([
    ps ? routeLeg([ps.lon, ps.lat], [best.lon, best.lat]) : Promise.resolve(null),
    routeLeg([best.lon, best.lat], [lon, lat])
  ]);
  if (state.route?.pin !== pin) return; // пользователь уже запросил другой адрес

  // добавляем к пути отрезки «дорога ↔ объект», чтобы линия касалась ТП и дома
  const lvCoords = [[best.lon, best.lat], ...lv.coords, [lon, lat]];
  const lvLen = lineLengthM(lvCoords);
  const mvCoords = mv ? [[ps.lon, ps.lat], ...mv.coords, [best.lon, best.lat]] : null;
  const mvLen = mvCoords ? lineLengthM(mvCoords) : 0;

  const feats = [{ type: 'Feature', properties: { r: 'lv' }, geometry: { type: 'LineString', coordinates: lvCoords } }];
  if (mvCoords) feats.push({ type: 'Feature', properties: { r: 'mv' }, geometry: { type: 'LineString', coordinates: mvCoords } });
  polesAlong(lvCoords, SPAN_04KV_M).forEach((c) => feats.push({ type: 'Feature', properties: { r: 'pole' }, geometry: { type: 'Point', coordinates: c } }));
  state.route.fc = { type: 'FeatureCollection', features: feats };
  map.getSource('route')?.setData(state.route.fc);
  renderLegend();

  const lvPoles = Math.max(1, Math.ceil(lvLen / SPAN_04KV_M));
  const mvPoles = Math.ceil(mvLen / SPAN_10KV_M);
  const km = (m) => (m >= 1000 ? nf1.format(m / 1000) + ' км' : nf0.format(m) + ' м');
  const how = lv.byStreet ? 'по улицам' : 'по прямой (сервис маршрутов недоступен)';

  out.innerHTML = `
    <button class="link x" id="routeClear" title="Убрать маршрут">✕</button>
    <b>🏠 ${esc(title)}</b>
    <div class="hint" style="margin-top:2px">${lat.toFixed(5)}, ${lon.toFixed(5)} · ${exact ? 'адрес найден в OSM' : 'точка на карте'}</div>
    <ol>
      <li>Головная ПС: <a href="#" class="link" data-goto="${esc(ps?.id || '')}">${esc(ps ? ps.name : 'не указана')}</a>${mv ? ` → ВЛ-10 кВ ≈ ${km(mvLen)}, ~${mvPoles} опор` : ''}</li>
      <li>ТП: <a href="#" class="link" data-goto="${esc(best.id)}">${esc(best.name)}</a> · потери <b style="color:${COLORS[best.status]}">${fmtPct(best.loss_pct)}</b></li>
      <li>Ввод 0,4 кВ ${how}: ≈ <b>${km(lvLen)}</b>, ~<b>${lvPoles}</b> опор (пролёт ${SPAN_04KV_M} м)</li>
    </ol>
    ${bestD / 1000 > FAR_TP_KM ? `<div class="warn">⚠ Ближайший ТП в базе — в ${nf1.format(bestD / 1000)} км. Скорее всего, адрес питается от ТП, которого нет в данных.</div>` : ''}
    <div class="hint">Привязка к ТП — по ближайшему расстоянию; число опор — оценка.</div>`;
  $('routeClear').onclick = clearRoute;
  out.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); if (a.dataset.goto) selectObject(a.dataset.goto);
  }));

  const b = new maplibregl.LngLatBounds();
  lvCoords.forEach((c) => b.extend(c));
  b.extend([best.lon, best.lat]);
  if (lvLen < 4000) map.fitBounds(b, { padding: panelPadding(80), maxZoom: 16, pitch: 50, duration: 1100 });
  else flyTo(lon, lat, 15);
}

async function geocode(q) {
  try {
    const r = await fetch('api/geocode?q=' + encodeURIComponent(q), { signal: AbortSignal.timeout(15000) });
    if (r.ok) return await r.json();
  } catch { /* пробуем напрямую */ }
  const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=kg&addressdetails=1&accept-language=ru&limit=5&q=' + encodeURIComponent(q));
  const arr = await r.json();
  return arr.map((h) => ({ lat: +h.lat, lon: +h.lon, display_name: h.display_name, address: h.address || {} }));
}

async function searchAddr(e) {
  e?.preventDefault();
  const raw = $('qAddr').value.trim();
  if (!raw) return;
  const out = $('addrOut');
  out.hidden = false;
  out.textContent = 'Ищем адрес…';
  try {
    const hits = await geocode(raw);
    if (hits?.length) {
      const h = hits[0];
      const exact = Boolean(h.address && h.address.house_number);
      const title = h.display_name.split(',').slice(0, 3).join(',');
      await showPowerFor(h.lon, h.lat, title, exact);
      return;
    }
    out.textContent = 'Адрес не найден в OpenStreetMap. Попробуйте «город, улица дом» или дважды кликните по дому на карте.';
  } catch {
    out.textContent = 'Сервис поиска адресов недоступен. Дважды кликните по нужному дому на карте.';
  }
}

/* ================== CSV ================== */
const CSV_ALIASES = {
  name: ['name', 'название', 'наименование', 'объект'],
  lat: ['lat', 'latitude', 'широта'],
  lon: ['lon', 'lng', 'long', 'longitude', 'долгота'],
  input_kwh: ['input_kwh', 'input', 'отпуск', 'отпуск_в_сеть', 'отпуск_квтч', 'вход'],
  useful_kwh: ['useful_kwh', 'useful', 'полезный', 'полезный_отпуск'],
  loss_pct: ['loss_pct', 'loss', 'потери', 'потери_%', 'потери_pct'],
  kind: ['kind', 'type', 'тип'],
  parent_ps: ['parent_ps', 'parent', 'пс', 'питание', 'питающая_пс'],
  region: ['region', 'регион', 'район'],
  meters_count: ['meters_count', 'meters', 'счетчики', 'счётчики', 'счетчиков', 'счётчиков'],
  meters_online: ['meters_online', 'online', 'на_связи']
};

function parseCsvText(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = [';', ',', '\t'].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell === '') q = true; // кавычка в середине поля — обычный символ
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

const num = (s) => {
  if (s == null) return NaN;
  const v = String(s).replace(/[\s %]/g, '').replace(',', '.');
  return v === '' ? NaN : Number(v);
};

function csvToNodes(text) {
  const rows = parseCsvText(text);
  if (rows.length < 2) throw new Error('Файл пуст или в нём только заголовок.');
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const col = {};
  for (const [key, names] of Object.entries(CSV_ALIASES)) {
    const idx = head.findIndex((h) => names.includes(h));
    if (idx >= 0) col[key] = idx;
  }
  // без распознанного заголовка — старый формат: name,lat,lon,input,loss,kind
  if (col.lat == null || col.lon == null) Object.assign(col, { name: 0, lat: 1, lon: 2, input_kwh: 3, loss_pct: 4, kind: 5 });

  const nodes = [], skipped = [];
  rows.slice(1).forEach((r, i) => {
    const get = (k) => (col[k] != null ? (r[col[k]] ?? '').trim() : '');
    let lat = num(get('lat')), lon = num(get('lon'));
    if (lat > 60 && lon < 50) [lat, lon] = [lon, lat]; // перепутаны широта и долгота
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { skipped.push(i + 2); return; }
    const kindRaw = get('kind').toLowerCase();
    const kind = ['substation', 'ps', 'пс', 'подстанция'].includes(kindRaw) ? 'substation' : 'transformer';
    const input = num(get('input_kwh')), useful = num(get('useful_kwh')), loss = num(get('loss_pct'));
    const meters = num(get('meters_count')), online = num(get('meters_online'));
    const n = {
      id: 'CSV-' + (i + 1),
      name: get('name') || `Объект №${i + 1}`,
      kind,
      kind_label: kind === 'substation' ? 'Подстанция (CSV)' : 'ТП (CSV)',
      region: get('region') || 'Кыргызстан',
      parent_ps: get('parent_ps') || null,
      voltage: kind === 'substation' ? '' : '10/0,4 кВ',
      lat, lon
    };
    if (isFinite(input)) n.input_kwh = input;
    if (isFinite(useful)) n.useful_kwh = useful;
    if (isFinite(loss)) n.loss_pct = loss;
    else if (!(isFinite(input) && isFinite(useful))) { skipped.push(i + 2); return; }
    if (isFinite(meters)) n.meters_count = meters;
    if (isFinite(online)) n.meters_online = online;
    nodes.push(n);
  });
  return { nodes: normalizeNodes(nodes), skipped };
}

function loadCsv(ev) {
  const f = ev.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    let text = rd.result;
    // файлы из Excel часто в windows-1251 — признак: символы-заменители
    if (text.includes('�')) {
      const rd2 = new FileReader();
      rd2.onload = () => applyCsv(rd2.result, f.name);
      rd2.readAsText(f, 'windows-1251');
      return;
    }
    applyCsv(text, f.name);
  };
  rd.readAsText(f, 'utf-8');
  ev.target.value = '';
}

function applyCsv(text, fname) {
  const out = $('csvOut');
  try {
    const { nodes, skipped } = csvToNodes(text);
    if (!nodes.length) throw new Error('Не удалось прочитать ни одной строки с координатами и потерями.');
    setNodes(nodes, 'csv');
    clearRoute();
    fitAll();
    out.innerHTML = `✔ ${esc(fname)}: загружено <b>${nodes.length}</b>` +
      (skipped.length ? `, пропущено ${skipped.length} (строки ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? '…' : ''})` : '');
    $('periodTxt').textContent = `Источник: ${fname}`;
  } catch (err) {
    out.innerHTML = `<span class="c-bad">✖ ${esc(err.message)}</span>`;
  }
}

function download(name, text) {
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}
const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvNum = (v) => (v == null || v === '' ? '' : String(v).replace('.', ','));

function exportCsv() {
  const cols = ['id', 'name', 'kind', 'region', 'parent_ps', 'lat', 'lon', 'input_kwh', 'useful_kwh', 'loss_kwh', 'loss_pct', 'status', 'meters_count', 'meters_online', 'askue_pct'];
  const numeric = new Set(['lat', 'lon', 'input_kwh', 'useful_kwh', 'loss_kwh', 'loss_pct', 'meters_count', 'meters_online', 'askue_pct']);
  const lines = [cols.join(';')];
  sortedListNodes().forEach((n) => {
    lines.push(cols.map((c) => (numeric.has(c) ? csvNum(n[c]) : csvCell(c === 'status' ? STATUS_RU[n.status] : c === 'kind' ? KIND_RU[n.kind] : n[c]))).join(';'));
  });
  download(`nesk_poteri_${new Date().toISOString().slice(0, 10)}.csv`, lines.join('\r\n'));
}

function downloadTemplate() {
  download('shablon_askue.csv', [
    'name;kind;parent_ps;region;lat;lon;input_kwh;useful_kwh;loss_pct;meters_count;meters_online',
    'ПС-110 «Пример»;ПС;;Чуйская обл.;42,8890;74,8495;250000;228000;;;',
    'ТП-901 (ул. Ленина);ТП;ПС-110 «Пример»;Чуйская обл.;42,8915;74,8510;28000;24500;;180;171',
    'ТП-902 (ул. Мира);ТП;ПС-110 «Пример»;Чуйская обл.;42,8865;74,8565;21000;;9,5;140;120'
  ].join('\r\n'));
}

/* ================== интерфейс ================== */
function bindUi() {
  $('addrForm').addEventListener('submit', searchAddr);
  $('fKind').addEventListener('change', refresh);
  $('fStatus').addEventListener('change', refresh);
  $('sortBy').addEventListener('change', renderList);
  let t;
  $('qObj').addEventListener('input', () => { clearTimeout(t); t = setTimeout(renderList, 120); });
  $('qObj').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const first = sortedListNodes()[0]; if (first) selectObject(first.id); }
  });

  const list = $('topList');
  list.addEventListener('click', (e) => { const it = e.target.closest('.item'); if (it) selectObject(it.dataset.id); });
  list.addEventListener('keydown', (e) => {
    const it = e.target.closest('.item');
    if (!it) return;
    if (e.key === 'Enter') selectObject(it.dataset.id);
    if (e.key === 'ArrowDown') { e.preventDefault(); it.nextElementSibling?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); it.previousElementSibling?.focus(); }
  });

  $('tCyl').addEventListener('change', (e) => setLayerVisible('cylinders', e.target.checked));
  $('tLines').addEventListener('change', (e) => setLayerVisible('lines', e.target.checked));
  $('tLabels').addEventListener('change', (e) => setLayerVisible('labels', e.target.checked));
  $('tOsm').addEventListener('change', (e) => setLayerVisible('osm-dots', e.target.checked));

  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-fly]');
    if (!b) return;
    if (b.dataset.fly === 'all') return map.fitBounds(KG_BOUNDS, { padding: panelPadding(30), pitch: 20, bearing: 0, duration: 1100 });
    const [lon, lat, z] = b.dataset.fly.split(',').map(Number);
    flyTo(lon, lat, z);
  });

  $('csvFile').addEventListener('change', loadCsv);
  $('tplBtn').addEventListener('click', downloadTemplate);
  $('exportBtn').addEventListener('click', exportCsv);
  $('resetBtn').addEventListener('click', () => {
    setNodes(state.baseNodes, 'server');
    $('csvOut').textContent = '';
    $('periodTxt').textContent = subtitle();
    fitAll();
  });
  $('themeBtn').addEventListener('click', () => setTheme(!state.dark));

  const toggle = $('panelToggle');
  toggle.addEventListener('click', () => {
    const hidden = document.body.classList.toggle('panel-hidden');
    toggle.setAttribute('aria-expanded', String(!hidden));
  });
  if (window.innerWidth <= 760) document.body.classList.add('panel-hidden');

  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
    if (e.key === 'Escape') { if (!$('card').hidden) closeCard(); else if (typing) document.activeElement.blur(); }
    if (e.key === '/' && !typing) { e.preventDefault(); document.body.classList.remove('panel-hidden'); $('qObj').focus(); }
  });
}

function subtitle() {
  const p = periodText();
  return (p ? `Период: ${p}` : '') + (state.meta.demo ? ' · демо-данные' : '');
}

async function loadData() {
  const res = await fetch('api/grid').catch(() => null) || {}; // на GitHub Pages API нет — берём файл
  let fc;
  if (res.ok) fc = await res.json();
  else {
    const r2 = await fetch('kg_grid.geojson');
    if (!r2.ok) throw new Error('Нет данных сети: запустите «python fetch_kg_grid.py».');
    fc = await r2.json();
  }
  state.meta = fc.meta || {};
  state.thresholds = state.meta.thresholds || DEFAULT_THRESHOLDS;
  // старые файлы содержат готовые «cylinder»/«line» — теперь они строятся на лету
  const raw = fc.features.map((f) => f.properties).filter((p) => p && (p.kind === 'substation' || p.kind === 'transformer'));
  state.baseNodes = normalizeNodes(raw);
  $('periodTxt').textContent = subtitle();
}

async function loadOsm() {
  try {
    const r = await fetch('osm_power.geojson');
    if (!r.ok) throw 0;
    const fc = await r.json();
    if (!fc.features?.length) throw 0;
    state.osm = fc;
    map.getSource('osm')?.setData(fc);
    $('tOsmWrap').title = `${fc.features.length} объектов из OpenStreetMap`;
  } catch {
    $('tOsm').disabled = true;
    $('tOsmWrap').classList.add('disabled');
    $('tOsmWrap').title = 'Слой пуст: запустите «python fetch_kg_grid.py» при доступе к интернету';
  }
}

async function init() {
  if (!window.maplibregl) {
    $('loaderTxt').textContent = 'Не удалось загрузить библиотеку карты (unpkg.com). Проверьте интернет и обновите страницу.';
    document.querySelector('.loader .spin').hidden = true;
    return;
  }
  state.dark = storeGet('nesk-theme') !== 'day';
  document.body.classList.toggle('day', !state.dark);
  $('themeBtn').textContent = state.dark ? '☀️ День' : '🌙 Ночь';
  bindUi();

  const [style] = await Promise.all([
    resolveStyle(state.dark),
    loadData().catch((e) => showNotice(e.message, true))
  ]);

  map = new maplibregl.Map({
    container: 'map',
    style,
    center: [74.851, 42.889],
    zoom: 13.4,
    pitch: 55,
    bearing: -15,
    maxBounds: [[64, 35], [86, 47]],
    hash: 'map',
    attributionControl: { compact: true },
    antialias: true
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), 'bottom-right');
  map.on('error', (e) => console.warn('Карта:', e?.error?.message || e));

  // style.load, а не load: не ждём, пока догрузятся все тайлы подложки
  map.once('style.load', () => {
    addLayers();
    bindMapEvents();
    setNodes(state.baseNodes, 'server');
    renderLegend();
    loadOsm();
    if (state.styleOffline) showNotice('Подложка карты недоступна — показаны только объекты сети. Проверьте интернет.');
    $('loader').classList.add('done');
  });
}

init();
