/* 小綿羊同頻板（remote-show v4.1）
 * A（遙控器，手機）把照片／PDF／影片／方格白板，透過 PeerJS 點對點直接傳給 B（播放螢幕，平板），
 * 再用小指令控制 B：翻頁、影片播放、黑畫面、雷射筆；A、B 都能畫（雙向同步）。
 * 檔案只存在兩台裝置的記憶體，不上傳雲端。
 *
 * 傳輸格式（serialization: raw）
 *   文字訊息：JSON 字串，例如 {"t":"show","i":2}
 *   檔案分段：ArrayBuffer，前 8 bytes = [第幾張 uint32][第幾段 uint32]，後面是內容
 */
'use strict';

const ID_PREFIX = 'yun-tf-remote-show-v1-';   // 號碼前加上專屬前綴，避免和別人撞號（沿用，舊捷徑照常能用）
const MAX_SIDE = 1920;
const JPEG_QUALITY = 0.85;
const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const VIDEO_WARN_MB = 300;

/* ───────────── 圖示（自繪線條圖示） ───────────── */
const ICON = {
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  pen: 'M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1zM14.5 6.5l3 3',
  highlighter: 'M9 15l-4 4h5l2-2M9 15l7.5-7.5a2 2 0 0 1 3 3L12 18l-3-3zM3 21h18',
  eraser: 'M8 20h12M5.5 14.5l8.5-8.5a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L11 19.5H8.5l-3-3a1.4 1.4 0 0 1 0-2zM9 11l5 5',
  shape: 'M3.5 3.5h8v8h-8zM13 17a4 4 0 1 0 8 0a4 4 0 1 0-8 0',
  text: 'M5 7V5h14v2M12 5v14M9 19h6',
  laser: 'M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0M12 2v4M12 18v4M2 12h4M18 12h4',
  black: 'M3 5h18v12H3zM8 21h8M12 17v4',
  people: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18.5 14a6 6 0 0 1 3 6',
  plus: 'M12 5v14M5 12h14',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  prev: 'M15 6l-6 6 6 6',
  next: 'M9 6l6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18',
  play: 'M7 5l12 7-12 7z',
  pause: 'M8 5v14M16 5v14',
  vol: 'M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6',
  remote: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 18h2',
  screen: 'M3 5h18v12H3zM8 21h8M12 17v4',
  share: 'M12 3v12M8 7l4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7',
};
function icon(name, extra) {
  const thick = name === 'more' ? ' style="stroke-width:3.2"' : '';
  return `<svg class="i ${extra || ''}" viewBox="0 0 24 24"${thick}><path d="${ICON[name]}"/></svg>`;
}

/* ───────────── 筆的設定 ───────────── */
const ERASER_MIN = 6, ERASER_MAX = 140;   // 橡皮擦用滑桿，連續調整
const SIZES = {                       // 畫面寬度的千分之幾
  pen: [2, 3, 5, 8, 12],
  highlighter: [12, 18, 26, 36, 48],
  eraser: [10, 20, 32, 48, 70],     // 舊版相容（v4 改用滑桿）
  shape: [2, 3, 5, 8, 12],
  text: [28, 38, 50, 66, 86],
};
const PRESETS = ['#111111', '#5f6368', '#ffffff', '#e53935', '#fb8c00', '#f6c700', '#43a047', '#00897b',
  '#1e88e5', '#1a237e', '#8e24aa', '#d81b60', '#6d4c41', '#ff8a80', '#81d4fa', '#c5e1a5'];
const HL_PRESETS = ['#ffeb3b', '#ffd54f', '#a5d6a7', '#80deea', '#90caf9', '#f48fb1', '#ce93d8', '#ffab91',
  '#fff176', '#b9f6ca', '#84ffff', '#ff80ab', '#e6ee9c', '#bcaaa4', '#cfd8dc', '#ffffff'];
const DEFAULT_TOOLS = {
  pen: { color: '#111111', size: 3 },
  highlighter: { color: '#ffeb3b', size: 26 },
  eraser: { size: 32 },
  shape: { color: '#e53935', size: 3 },
  text: { color: '#e53935', size: 50 },
};
const TOOL_ORDER = ['pen', 'highlighter', 'eraser', 'shape', 'text'];

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10);
const LEGACY = { red: '#e53935', black: '#111111', blue: '#1e63d6', green: '#2e9d3a', yellow: '#f6c700' };
const colorOf = (c) => LEGACY[c] || c;

function peerOptions() {
  const p = params.get('peer');
  if (!p) return { debug: 1 };
  const [host, port] = p.split(':');
  return { host, port: Number(port || 9000), path: '/', secure: false, debug: 1 };
}
document.querySelectorAll('[data-ic]').forEach((e) => { e.innerHTML = icon(e.dataset.ic); });
function show(screenId) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === screenId));
}
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 不支援就算了 */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wakeLock) keepAwake(); });
function fmtTime(s) { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

/* ───────────── 畫一個筆畫／形狀／文字 ───────────── */
function drawOp(ctx, op, W, H) {
  ctx.save();
  if (op.type === 'text') {
    ctx.fillStyle = colorOf(op.color);
    ctx.font = `600 ${Math.round(op.size / 1000 * W)}px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.fillText(op.text, op.x * W, op.y * H);
  } else if (op.type === 'shape') {
    ctx.strokeStyle = colorOf(op.color);
    ctx.lineWidth = op.size / 1000 * W;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const x1 = op.x1 * W, y1 = op.y1 * H, x2 = op.x2 * W, y2 = op.y2 * H;
    ctx.beginPath();
    if (op.shape === 'line') { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); }
    else if (op.shape === 'rect') ctx.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    else ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    const pts = op.pts; if (!pts || !pts.length) { ctx.restore(); return; }
    const hl = op.tool === 'highlighter', er = op.tool === 'eraser';
    ctx.globalCompositeOperation = er ? 'destination-out' : (hl ? 'multiply' : 'source-over');
    ctx.globalAlpha = hl ? 0.45 : 1;
    ctx.strokeStyle = ctx.fillStyle = er ? '#000' : colorOf(op.color);
    ctx.lineWidth = op.size / 1000 * W;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (pts.length === 1) {
      ctx.beginPath(); ctx.arc(pts[0][0] * W, pts[0][1] * H, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
    } else {
      // 用中點做二次曲線，筆跡比較滑順
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
      for (let k = 1; k < pts.length - 1; k++) {
        const mx = (pts[k][0] + pts[k + 1][0]) / 2, my = (pts[k][1] + pts[k + 1][1]) / 2;
        ctx.quadraticCurveTo(pts[k][0] * W, pts[k][1] * H, mx * W, my * H);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0] * W, last[1] * H);
      ctx.stroke();
    }
  }
  ctx.restore();
}

/* ───────────── 形狀自動修正：直線／圓（橢圓）／方框 ───────────── */
function recognize(pts, aspect) {
  if (pts.length < 4) return null;
  const P = pts.map(([x, y]) => [x * aspect, y]);   // 換成等比例座標
  let L = 0, minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (let k = 0; k < P.length; k++) {
    const [x, y] = P[k];
    minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
    if (k) L += Math.hypot(x - P[k - 1][0], y - P[k - 1][1]);
  }
  const d = Math.hypot(P[P.length - 1][0] - P[0][0], P[P.length - 1][1] - P[0][1]);
  const bw = maxx - minx, bh = maxy - miny, diag = Math.hypot(bw, bh);
  if (L < 0.02) return null;
  const back = (x) => x / aspect;
  if (d / L > 0.9) return { shape: 'line', x1: back(P[0][0]), y1: P[0][1], x2: back(P[P.length - 1][0]), y2: P[P.length - 1][1] };
  if (d > diag * 0.3 || bw < 0.01 || bh < 0.01) return null;     // 沒有閉合 → 保留手繪
  const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2, rx = bw / 2, ry = bh / 2;
  let eErr = 0, rErr = 0;
  for (const [x, y] of P) {
    eErr += Math.abs(Math.hypot((x - cx) / rx, (y - cy) / ry) - 1);
    rErr += Math.min(Math.abs(x - minx), Math.abs(x - maxx), Math.abs(y - miny), Math.abs(y - maxy)) / Math.min(rx, ry);
  }
  eErr /= P.length; rErr /= P.length;
  if (Math.min(eErr, rErr) > 0.3) return null;
  let x1 = minx, y1 = miny, x2 = maxx, y2 = maxy;
  if (eErr <= rErr && Math.abs(bw - bh) / Math.max(bw, bh) < 0.18) {   // 接近正圓 → 拉成正圓
    const r = (bw + bh) / 4; x1 = cx - r; x2 = cx + r; y1 = cy - r; y2 = cy + r;
  }
  return { shape: eErr <= rErr ? 'ellipse' : 'rect', x1: back(x1), y1, x2: back(x2), y2 };
}

/* ───────────── 舞台：圖片／影片＋畫布＋雷射點（A、B 共用） ───────────── */
function makeSurface(stage, img, video, canvas, laser) {
  const ctx = canvas.getContext('2d');
  const base = document.createElement('canvas'), bctx = base.getContext('2d');
  let kind = null, rect = { x: 0, y: 0, w: 0, h: 0 }, ops = [], raf = 0, temp = null;
  const live = new Map();
  const wrap = canvas.parentElement;           // 縮放容器：媒體＋畫布＋雷射點一起放大
  let view = { s: 1, u: 0.5, v: 0.5 };         // s=倍率；(u,v)=畫面中心對應到媒體的位置（0~1），兩台裝置大小不同也對得上
  const ZMAX = 6;
  let onViewCb = null;
  function clampView(w) {
    let s = Math.min(ZMAX, Math.max(1, w.s || 1));
    if (s < 1.02 || !rect.w) return { s: 1, u: 0.5, v: 0.5 };
    const hw = stage.clientWidth / (2 * s * rect.w), hh = stage.clientHeight / (2 * s * rect.h);
    const cl = (x, h) => (h >= 0.5 ? 0.5 : Math.min(1 - h, Math.max(h, x)));
    return { s, u: cl(w.u, hw), v: cl(w.v, hh) };
  }
  function applyView() {
    if (view.s <= 1) wrap.style.transform = '';
    else {
      const x = stage.clientWidth / 2 - view.s * (rect.x + view.u * rect.w), y = stage.clientHeight / 2 - view.s * (rect.y + view.v * rect.h);
      wrap.style.transform = `translate(${x}px,${y}px) scale(${view.s})`;
    }
    laser.style.transform = `scale(${1 / view.s})`;
    onViewCb && onViewCb(view.s > 1);
  }
  function setView(w) { view = clampView(w); applyView(); return view; }
  function getTransform() {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    return { s: view.s, x: sw / 2 - view.s * (rect.x + view.u * rect.w), y: sh / 2 - view.s * (rect.y + view.v * rect.h) };
  }
  function setTransform(s, x, y) {
    if (!rect.w) return view;
    const sw = stage.clientWidth, sh = stage.clientHeight;
    return setView({ s, u: ((sw / 2 - x) / s - rect.x) / rect.w, v: ((sh / 2 - y) / s - rect.y) / rect.h });
  }

  function natural() {
    if (kind === 'video') return [video.videoWidth, video.videoHeight];
    if (kind === 'image') return [img.naturalWidth, img.naturalHeight];
    return [0, 0];
  }
  function layout() {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const [nw, nh] = natural();
    if (!nw || !nh || !sw || !sh) { canvas.style.display = 'none'; return; }
    const s = Math.min(sw / nw, sh / nh);
    rect = { w: nw * s, h: nh * s, x: (sw - nw * s) / 2, y: (sh - nh * s) / 2 };
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    Object.assign(canvas.style, { display: 'block', left: rect.x + 'px', top: rect.y + 'px', width: rect.w + 'px', height: rect.h + 'px' });
    canvas.width = base.width = Math.round(rect.w * dpr);
    canvas.height = base.height = Math.round(rect.h * dpr);
    applyView();
    rebuild();
  }
  // 已完成的筆畫畫在底層；正在畫的每一格重畫在上層
  function rebuild() {
    bctx.globalCompositeOperation = 'source-over';
    bctx.clearRect(0, 0, base.width, base.height);
    for (const op of ops) if (!live.has(op.id)) drawOp(bctx, op, base.width, base.height);
    frame();
  }
  function frame() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const W = canvas.width, H = canvas.height; if (!W) return;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(base, 0, 0);
      for (const op of live.values()) drawOp(ctx, op, W, H);
      if (temp) drawOp(ctx, temp, W, H);
    });
  }
  function setMedia(slide) {
    kind = slide ? slide.kind : null;
    img.classList.toggle('show', kind === 'image');
    video.classList.toggle('show', kind === 'video');
    if (kind !== 'video' && !video.paused) video.pause();
    if (kind === 'image' && img.getAttribute('src') !== slide.url) img.src = slide.url;
    if (kind === 'video' && video.getAttribute('src') !== slide.url) { video.src = slide.url; video.load(); }
    if (!slide) img.removeAttribute('src');
    laser.classList.remove('on');
    layout();
  }
  function toNorm(e) {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return null;
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  }
  img.addEventListener('load', layout);
  video.addEventListener('loadedmetadata', layout);
  window.addEventListener('resize', () => setTimeout(layout, 50));
  new ResizeObserver(() => layout()).observe(stage);
  return {
    layout, setMedia, rebuild, frame, toNorm, setView, getTransform, setTransform,
    resetView() { return setView({ s: 1, u: 0.5, v: 0.5 }); },
    get view() { return view; },
    setOps(list) { ops = list; live.clear(); rebuild(); },
    startLive(op) { live.set(op.id, op); frame(); },
    endLive(id) { if (live.delete(id)) rebuild(); },
    setTemp(op) { temp = op; frame(); },
    placeLaser(x, y) { laser.style.left = (rect.x + x * rect.w) + 'px'; laser.style.top = (rect.y + y * rect.h) + 'px'; laser.classList.add('on'); },
    hideLaser() { laser.classList.remove('on'); },
    get kind() { return kind; },
    get aspect() { return rect.h ? rect.w / rect.h : 1; },
    set onView(f) { onViewCb = f; },
  };
}

/* ───────────── 畫筆資料＋復原／重做（A、B 共用） ───────────── */
function makeInk(surface, getCurrent, send, onHistory) {
  const anno = {}, byId = {}, undoS = {}, redoS = {};
  const list = (i) => (anno[i] = anno[i] || []);
  const stack = (s, i) => (s[i] = s[i] || []);
  const isCur = (i) => i === getCurrent();
  const hist = () => onHistory && onHistory(stack(undoS, getCurrent()).length > 0, stack(redoS, getCurrent()).length > 0);

  function insert(i, op, live) {
    list(i).push(op); byId[op.id] = op;
    if (!isCur(i)) return;
    if (live) surface.startLive(op); else surface.rebuild();
  }
  function remove(i, id) {
    const a = list(i), k = a.findIndex((o) => o.id === id);
    if (k >= 0) a.splice(k, 1);
    delete byId[id];
    if (isCur(i)) { surface.endLive(id); surface.rebuild(); }
  }
  function setAll(i, ops) { anno[i] = ops; ops.forEach((o) => { byId[o.id] = o; }); if (isCur(i)) surface.setOps(anno[i]); }

  // 自己新增一筆（完成的）
  function commit(i, op) {
    insert(i, op, false);
    send({ t: 'op', i, op, live: false });
    stack(undoS, i).push({ type: 'add', i, op }); redoS[i] = []; hist();
  }

  // 收到對方的訊息
  function apply(m) {
    switch (m.t) {
      case 'op': insert(m.i, m.op, m.live); return true;
      case 'pts': { const op = byId[m.id]; if (op) { op.pts.push(...m.pts); if (isCur(m.i)) surface.frame(); } return true; }
      case 'end': if (isCur(m.i)) surface.endLive(m.id); return true;
      case 'del': remove(m.i, m.id); return true;
      case 'clearInk': anno[m.i] = []; if (isCur(m.i)) surface.setOps(anno[m.i]); return true;
      case 'anno': setAll(m.i, m.ops); return true;
      // 舊版訊息相容
      case 'stroke': insert(m.i, { type: 'stroke', id: m.id, tool: m.tool, color: m.color, size: 7, pts: m.pts }, true); return true;
      case 'text': insert(m.i, { type: 'text', id: m.id, text: m.text, x: m.x, y: m.y, color: m.color, size: 50 }, false); return true;
    }
    return false;
  }

  function undo() {
    const i = getCurrent(), e = stack(undoS, i).pop(); if (!e) return;
    if (e.type === 'add') { remove(i, e.op.id); send({ t: 'del', i, id: e.op.id }); }
    else { setAll(i, e.ops.slice()); send({ t: 'anno', i, ops: anno[i] }); }
    stack(redoS, i).push(e); hist();
  }
  function redo() {
    const i = getCurrent(), e = stack(redoS, i).pop(); if (!e) return;
    if (e.type === 'add') { insert(i, e.op, false); send({ t: 'op', i, op: e.op, live: false }); }
    else { anno[i] = []; surface.setOps(anno[i]); send({ t: 'clearInk', i }); }
    stack(undoS, i).push(e); hist();
  }
  function clear(i) {
    const before = list(i).slice(); if (!before.length) return;
    anno[i] = []; if (isCur(i)) surface.setOps(anno[i]);
    send({ t: 'clearInk', i });
    stack(undoS, i).push({ type: 'clear', i, ops: before }); redoS[i] = []; hist();
  }
  function reset() { for (const o of [anno, byId, undoS, redoS]) for (const k in o) delete o[k]; hist(); }

  // 綁定手指／Apple Pencil 畫圖
  function bind(canvas, getMode, getStyle, onLaser, onText, onView) {
    const block = (e) => { if (canvas.classList.contains('active')) e.preventDefault(); };
    canvas.addEventListener('touchstart', block, { passive: false });
    canvas.addEventListener('touchmove', block, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    const cur = new Map();   // 每一根手指各自一筆
    // 兩指縮放（只有遙控器 A 有 onView）：捏合＝縮放，兩指移動＝平移
    const ptrs = new Map(), ignore = new Set();
    let g = null;
    const sp = (id) => { const r = canvas.parentElement.parentElement.getBoundingClientRect(), q = ptrs.get(id); return [q[0] - r.left, q[1] - r.top]; };
    function cancelStrokes() {
      for (const c of cur.values()) {
        clearInterval(c.timer);
        if (c.mode === 'shape') surface.setTemp(null);
        else { remove(c.i, c.op.id); send({ t: 'del', i: c.i, id: c.op.id }); }
      }
      cur.clear();
    }
    function gestureStart() {
      cancelStrokes(); onLaser(null);
      const ids = [...ptrs.keys()].slice(0, 2);
      ids.forEach((id) => ignore.add(id));
      const a = sp(ids[0]), b = sp(ids[1]);
      g = { ids, t0: surface.getTransform(), d0: Math.max(10, Math.hypot(a[0] - b[0], a[1] - b[1])), m0: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    }
    function gestureMove() {
      const a = sp(g.ids[0]), b = sp(g.ids[1]);
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const s = Math.min(6, Math.max(1, g.t0.s * d / g.d0));
      const cx = (g.m0[0] - g.t0.x) / g.t0.s, cy = (g.m0[1] - g.t0.y) / g.t0.s;   // 手指按下時，畫面上被捏住的那一點
      onView(surface.setTransform(s, m[0] - cx * s, m[1] - cy * s), false);
    }
    canvas.addEventListener('pointerdown', (e) => {
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (onView) {
        if (g) { ignore.add(e.pointerId); return; }
        if (ptrs.size >= 2) { gestureStart(); return; }
      }
      const mode = getMode(); const p = surface.toNorm(e); if (!p) return;
      canvas.setPointerCapture(e.pointerId);
      if (mode === 'laser') { onLaser(p); return; }
      if (mode === 'text') return;
      const st = getStyle(mode), i = getCurrent();
      const op = { type: 'stroke', id: uid(), tool: mode === 'shape' ? 'pen' : mode, color: st.color, size: st.size, pts: [p] };
      const c = { i, op, mode, buf: [], timer: 0 };
      cur.set(e.pointerId, c);
      if (mode === 'shape') { surface.setTemp(op); return; }
      insert(i, op, true);
      send({ t: 'op', i, op: { ...op, pts: [p] }, live: true });
      c.timer = setInterval(() => { if (c.buf.length) { send({ t: 'pts', i, id: op.id, pts: c.buf }); c.buf = []; } }, 40);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (g) { if (g.ids.includes(e.pointerId)) gestureMove(); return; }
      if (ignore.has(e.pointerId)) return;
      if (!canvas.hasPointerCapture(e.pointerId)) return;
      const p = surface.toNorm(e); if (!p) return;
      if (getMode() === 'laser') { onLaser(p); return; }
      const c = cur.get(e.pointerId); if (!c) return;
      const last = c.op.pts[c.op.pts.length - 1];
      if (Math.abs(last[0] - p[0]) + Math.abs(last[1] - p[1]) < 0.0015) return;   // 太近的點略過
      c.op.pts.push(p);
      if (c.mode !== 'shape') c.buf.push(p);
      surface.frame();
    });
    const end = (e) => {
      ptrs.delete(e.pointerId);
      if (g && g.ids.includes(e.pointerId)) { g = null; onView(surface.view, true); }
      if (ignore.has(e.pointerId)) { ignore.delete(e.pointerId); return; }
      const mode = getMode();
      if (mode === 'laser') { onLaser(null); return; }
      if (mode === 'text' && e.type === 'pointerup') { const p = surface.toNorm(e); if (p) onText(p); return; }
      const c = cur.get(e.pointerId); if (!c) return;
      cur.delete(e.pointerId);
      if (c.mode === 'shape') {
        surface.setTemp(null);
        const r = recognize(c.op.pts, surface.aspect);
        commit(c.i, r ? { type: 'shape', id: c.op.id, color: c.op.color, size: c.op.size, ...r } : c.op);
        return;
      }
      clearInterval(c.timer);
      if (c.buf.length) send({ t: 'pts', i: c.i, id: c.op.id, pts: c.buf });
      send({ t: 'end', i: c.i, id: c.op.id });
      if (isCur(c.i)) surface.endLive(c.op.id);
      stack(undoS, c.i).push({ type: 'add', i: c.i, op: c.op }); redoS[c.i] = []; hist();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  }
  function addText(p, text, st) { commit(getCurrent(), { type: 'text', id: uid(), text, x: p[0], y: p[1], color: st.color, size: st.size }); }

  return { apply, bind, addText, clear, reset, undo, redo, hist, ops: (i) => list(i), all: () => anno };
}

/* ───────────── 工具列＋粗細顏色面板（A、B 共用） ───────────── */
function makeToolbar(el, opts) {
  const saved = JSON.parse(localStorage.getItem('tf-rs-tools') || 'null');
  const tools = Object.assign(JSON.parse(JSON.stringify(DEFAULT_TOOLS)), saved || {});
  let recent = JSON.parse(localStorage.getItem('tf-rs-recent') || '[]');
  let mode = opts.initial || null;
  const save = () => localStorage.setItem('tf-rs-tools', JSON.stringify(tools));

  const names = { pen: '原子筆', highlighter: '螢光筆', eraser: '橡皮擦', shape: '形狀', text: '文字' };
  el.innerHTML =
    `<button class="t" data-a="undo" aria-label="復原">${icon('undo')}</button>` +
    `<button class="t" data-a="redo" aria-label="重做">${icon('redo')}</button><span class="sep"></span>` +
    TOOL_ORDER.map((m) => `<button class="t" data-m="${m}" aria-label="${names[m]}">${icon(m)}</button>`).join('') +
    `<span class="sep"></span><button class="t" data-a="color" aria-label="粗細與顏色"><span class="cdot"></span></button>` +
    (opts.close ? `<button class="t" data-a="close" aria-label="收起">${icon('close')}</button>` : '');
  const btn = (sel) => el.querySelector(sel);

  function paint() {
    el.querySelectorAll('[data-m]').forEach((b) => b.classList.toggle('on', b.dataset.m === mode));
    const m = mode && mode !== 'eraser' ? mode : 'pen';
    const dot = btn('.cdot');
    dot.style.background = tools[m].color;
    btn('[data-a="color"]').disabled = !mode;
  }
  function setMode(m) { mode = m; paint(); opts.onMode && opts.onMode(m); }

  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.m) {
      if (mode === b.dataset.m) openPop(b); else { closePop(); setMode(b.dataset.m); }
    } else if (b.dataset.a === 'undo') opts.undo();
    else if (b.dataset.a === 'redo') opts.redo();
    else if (b.dataset.a === 'color') { if (mode) openPop(b); }
    else if (b.dataset.a === 'close') { closePop(); opts.close(); }
  });

  // 粗細＋顏色面板
  const pop = $('pop');
  function openPop(anchor) {
    const m = mode; if (!m) return;
    const t = tools[m];
    const isEr = m === 'eraser';
    $('pop-sizes').style.display = isEr ? 'none' : '';
    $('pop-slider').classList.toggle('on', isEr);
    if (isEr) {
      const rg = $('pop-range'); rg.min = ERASER_MIN; rg.max = ERASER_MAX; rg.value = t.size;
      const prev = () => { const d = 6 + (rg.value - ERASER_MIN) / (ERASER_MAX - ERASER_MIN) * 44; $('pop-prev').style.width = $('pop-prev').style.height = d + 'px'; };
      prev();
      rg.oninput = () => { tools.eraser.size = Number(rg.value); save(); prev(); };
    }
    $('pop-sizes').innerHTML = isEr ? '' : SIZES[m].map((s, k) =>
      `<button data-size="${s}" class="${s === t.size ? 'on' : ''}"><span style="height:${Math.max(2, 3 + k * 3)}px"></span></button>`).join('');
    const hasColor = m !== 'eraser';
    $('pop-colors').style.display = hasColor ? '' : 'none';
    if (hasColor) {
      const pre = m === 'highlighter' ? HL_PRESETS : PRESETS;
      const sw = (c) => `<button data-color="${c}" style="background:${c}" class="${c.toLowerCase() === t.color.toLowerCase() ? 'on' : ''}" aria-label="${c}"></button>`;
      $('pop-presets').innerHTML = pre.map(sw).join('');
      $('pop-recent').innerHTML = recent.slice(0, 7).map(sw).join('');
      document.querySelector('.recent-row').style.display = recent.length ? '' : 'none';
      $('pop-custom').value = t.color.length === 7 ? t.color : '#1e63d6';
    }
    pop.classList.add('on');
    const r = anchor.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight;
    const left = Math.min(window.innerWidth - pw - 8, Math.max(8, r.left + r.width / 2 - pw / 2));
    const top = r.bottom + 8 + ph < window.innerHeight ? r.bottom + 8 : Math.max(8, r.top - ph - 8);
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
    pop.dataset.owner = el.id;
  }
  function closePop() { pop.classList.remove('on'); }
  function pickColor(c) {
    tools[mode].color = c;
    recent = [c, ...recent.filter((x) => x.toLowerCase() !== c.toLowerCase())].slice(0, 7);
    localStorage.setItem('tf-rs-recent', JSON.stringify(recent));
    save(); paint();
  }
  pop.addEventListener('click', (e) => {
    if (pop.dataset.owner !== el.id) return;
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.size) { tools[mode].size = Number(b.dataset.size); save(); paint(); closePop(); }
    if (b.dataset.color) { pickColor(b.dataset.color); closePop(); }
  });
  $('pop-custom').addEventListener('input', (e) => { if (pop.dataset.owner === el.id && mode) pickColor(e.target.value); });
  $('pop-custom').addEventListener('change', () => { if (pop.dataset.owner === el.id) closePop(); });
  document.addEventListener('pointerdown', (e) => {
    if (pop.classList.contains('on') && !pop.contains(e.target) && !el.contains(e.target)) closePop();
  });

  paint();
  return {
    get mode() { return mode; },
    setMode,
    style: (m) => tools[m] || tools.pen,
    setHistory(u, r) { btn('[data-a="undo"]').disabled = !u; btn('[data-a="redo"]').disabled = !r; },
    closePop,
  };
}

// 文字輸入框
function askText() {
  return new Promise((resolve) => {
    const dlg = $('text-dlg'), input = $('text-input');
    input.value = ''; dlg.classList.add('on'); setTimeout(() => input.focus(), 50);
    const done = (v) => { dlg.classList.remove('on'); $('text-ok').onclick = $('text-cancel').onclick = input.onkeydown = null; resolve(v); };
    $('text-ok').onclick = () => done(input.value.trim());
    $('text-cancel').onclick = () => done('');
    input.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) done(input.value.trim()); };
  });
}

// iOS 需要「使用者點過」才允許有聲音的影片播放：先用一段靜音讓播放器解鎖
function silentWavUrl() {
  const n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, k) => v.setUint8(o + k, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/* ───────────── B：播放螢幕 ───────────── */
function startDisplay() {
  show('display');
  keepAwake();
  const root = $('display'), video = $('d-video');
  try { video.src = silentWavUrl(); video.play().then(() => video.pause()).catch(() => {}); } catch (e) { /* 略過 */ }

  let slides = [], files = {}, current = 0, peer = null, conn = null, pendingPlay = false;
  const surface = makeSurface($('d-stage'), $('d-img'), video, $('d-canvas'), $('d-laser'));
  const send = (m) => { if (conn && conn.open) conn.send(JSON.stringify(m)); };
  let bar;
  const ink = makeInk(surface, () => current, send, (u, r) => bar && bar.setHistory(u, r));
  const closeDraw = () => { root.classList.remove('drawing'); $('d-canvas').classList.remove('active'); };
  bar = makeToolbar($('d-toolbar'), { initial: 'pen', undo: () => ink.undo(), redo: () => ink.redo(), close: closeDraw });
  ink.hist();
  $('d-pen').innerHTML = icon('pen');

  const goFull = () => {
    const el = document.documentElement, fn = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!(document.fullscreenElement || document.webkitFullscreenElement) && fn) { try { const r = fn.call(el); if (r && r.catch) r.catch(() => {}); } catch (e) { /* 略過 */ } }
  };
  $('d-join').addEventListener('click', goFull);
  $('d-stage').addEventListener('click', () => { if (!root.classList.contains('drawing')) goFull(); });

  $('d-pen').addEventListener('click', () => { root.classList.add('drawing'); $('d-canvas').classList.add('active'); });
  ink.bind($('d-canvas'), () => bar.mode, (m) => bar.style(m), () => {}, async (p) => { const t = await askText(); if (t) ink.addText(p, t, bar.style('text')); });

  $('d-tap').addEventListener('click', () => {
    $('d-tap').classList.remove('on'); pendingPlay = false;
    video.play().then(() => send({ t: 'tapped' })).catch(() => {});
  });
  function tryPlay() { video.play().catch(() => { pendingPlay = true; $('d-tap').classList.add('on'); send({ t: 'needTap' }); }); }

  function render() {
    const s = slides[current];
    root.classList.add('playing');
    surface.setMedia(s || null);
    surface.setOps(ink.ops(current));
    ink.hist();
    const f = files[current];
    $('d-recv').textContent = s ? '' : f ? `接收中 ${Math.floor(f.got / f.size * 100)}%` : '接收中…';
  }
  function onBinary(buf) {
    const i = new DataView(buf).getUint32(0), f = files[i]; if (!f) return;
    f.parts.push(buf.slice(8)); f.got += buf.byteLength - 8;
    if (i === current && !slides[i]) $('d-recv').textContent = `接收中 ${Math.floor(f.got / f.size * 100)}%`;
  }
  function handle(m) {
    if (ink.apply(m)) return;
    switch (m.t) {
      case 'reset': slides.forEach((s) => s && URL.revokeObjectURL(s.url)); slides = []; files = {}; ink.reset(); surface.setMedia(null); break;
      case 'file': files[m.i] = { kind: m.kind, mime: m.mime, size: m.size, parts: [], got: 0 }; if (m.i === current) render(); break;
      case 'fileEnd': {
        const f = files[m.i]; if (!f) break;
        if (slides[m.i]) URL.revokeObjectURL(slides[m.i].url);
        slides[m.i] = { kind: f.kind, url: URL.createObjectURL(new Blob(f.parts, { type: f.mime })) };
        f.parts = [];
        send({ t: 'got', i: m.i });
        if (m.i === current) render();
        break;
      }
      case 'show': current = m.i; surface.resetView(); render(); break;
      case 'view': surface.setView(m); break;
      case 'expired': expired = true; clearTimeout(retry); $('d-status').textContent = '這個連結已過期，請對方在遙控器按「重新開放 30 分鐘」'; break;
      case 'black': root.classList.toggle('black', !!m.on); break;
      case 'allow': root.classList.toggle('allow', !!m.on); if (!m.on) { closeDraw(); bar.closePop(); } break;
      case 'laser': surface.placeLaser(m.x, m.y); break;
      case 'laserOff': surface.hideLaser(); break;
      case 'vplay': if (surface.kind === 'video') { if (Math.abs(video.currentTime - m.time) > 0.3) video.currentTime = m.time; tryPlay(); } break;
      case 'vpause': if (surface.kind === 'video') { video.pause(); video.currentTime = m.time; $('d-tap').classList.remove('on'); } break;
      case 'vseek': if (surface.kind === 'video') video.currentTime = m.time; break;
      case 'vvol': video.volume = m.v; video.muted = m.v === 0; break;
      case 'vsync':
        if (surface.kind === 'video') {
          if (Math.abs(video.currentTime - m.time) > 0.6) video.currentTime = m.time;
          if (m.playing && video.paused && !pendingPlay) tryPlay();
          if (!m.playing && !video.paused) video.pause();
        }
        break;
    }
  }
  // B 加入：輸入號碼或點連結（?join=號碼），連到遙控器 A（A 是主機，可同時接很多台 B）
  let code = '', retry = null, joined = false, expired = false;
  function connect() {
    clearTimeout(retry);
    if (!peer || peer.destroyed) {
      peer = new Peer(peerOptions());
      peer.on('open', () => connect());
      peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
      peer.on('error', (err) => {
        $('d-status').textContent = err.type === 'peer-unavailable' ? '找不到這組號碼，請確認遙控器上的號碼，或連結已過期' : '連線問題：' + err.type + '（稍後自動重試）';
        if (joined && !expired) retry = setTimeout(connect, 3000);
      });
      return;
    }
    if (peer.disconnected) { peer.reconnect(); retry = setTimeout(connect, 3000); return; }
    if (!peer.open) return;
    const c = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'raw' });
    c.on('open', () => { conn = c; joined = true; $('d-status').textContent = '已連線，等待遙控器傳內容…'; });
    c.on('data', (d) => {
      if (typeof d === 'string') { try { handle(JSON.parse(d)); } catch (e) { console.error(e); } }
      else if (d instanceof ArrayBuffer) onBinary(d);
      else if (d && d.buffer instanceof ArrayBuffer) onBinary(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
    });
    c.on('close', () => {
      if (conn !== c) return;
      conn = null;
      root.classList.remove('playing', 'drawing', 'allow');
      if (!video.paused) video.pause();
      if (expired) return;
      $('d-status').textContent = '遙控器已離線，等待重新連線…';
      retry = setTimeout(connect, 3000);
    });
  }
  function join() {
    code = $('d-code').value.replace(/\D/g, '');
    if (code.length !== 4) { $('d-status').textContent = '請輸入 4 位數號碼'; return; }
    $('d-status').textContent = '連線中…'; expired = false;
    connect();
  }
  // 4 格號碼：真正的 input 蓋在格子上；輸入滿 4 碼自動連線
  const boxes = [...$('d-otp').children].filter((e) => e.tagName === 'I');
  function paintOtp() {
    const v = $('d-code').value.replace(/\D/g, '').slice(0, 4);
    $('d-code').value = v;
    boxes.forEach((b, k) => { b.textContent = v[k] || ''; b.classList.toggle('fill', !!v[k]); b.classList.toggle('on', k === Math.min(v.length, 3) && document.activeElement === $('d-code')); });
    return v;
  }
  $('d-code').addEventListener('input', () => { if (paintOtp().length === 4) { $('d-code').blur(); join(); } });
  $('d-code').addEventListener('focus', paintOtp);
  $('d-code').addEventListener('blur', paintOtp);
  $('d-join').addEventListener('click', join);
  $('d-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  const pre = params.get('join');
  if (pre) { $('d-code').value = pre; paintOtp(); join(); } else setTimeout(() => $('d-code').focus(), 150);
}

/* ───────────── A：遙控器 ───────────── */
function startRemote() {
  show('remote');
  keepAwake();
  const root = $('remote'), video = $('r-video');
  root.classList.add('connected');   // v4：A 一開始就是主機，直接顯示控制面板
  let peer = null, code = '', slides = [], current = 0, black = false, allow = false, retry = null;
  let laserOn = true;
  // v4：A 是主機，B 可以同時連很多台。每一台 B 各有自己的傳檔進度（viewer）
  let viewers = [];
  const knownPeers = new Set();          // 連上過的 B：連結過期後斷線重連仍然放行
  let shareUntil = 0;
  const SHARE_MS = 30 * 60 * 1000;

  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = '../../shared/vendor/pdf.worker.min.js';
  // 放上圖示
  $('r-add').innerHTML = icon('plus'); $('r-more').innerHTML = icon('more'); $('r-empty').innerHTML = icon('plus');
  $('r-laser-btn').innerHTML = icon('laser'); $('r-black').innerHTML = icon('black'); $('r-allow').innerHTML = icon('people');
  $('r-prev').innerHTML = icon('prev'); $('r-next').innerHTML = icon('next'); $('r-share').innerHTML = icon('share');
  $('r-vplay').innerHTML = icon('play'); document.querySelector('.vol-ico').innerHTML = icon('vol');

  const sendTo = (v, m) => { if (v.conn.open) v.conn.send(JSON.stringify(m)); };
  const send = (m) => { const t = JSON.stringify(m); for (const v of viewers) if (v.conn.open) v.conn.send(t); };
  const surface = makeSurface($('r-stage'), $('r-img'), video, $('r-canvas'), $('r-laser'));
  surface.onView = (zoomed) => $('r-zoomreset').classList.toggle('on', zoomed);
  $('r-zoomreset').addEventListener('click', () => { surface.resetView(); send({ t: 'view', s: 1, u: 0.5, v: 0.5 }); });
  let lastView = 0;
  const sendView = (view, final) => {
    const now = performance.now();
    if (!final && now - lastView < 33) return;
    lastView = now; send({ t: 'view', s: view.s, u: view.u, v: view.v });
  };
  let bar;
  const ink = makeInk(surface, () => current, send, (u, r) => bar && bar.setHistory(u, r));
  bar = makeToolbar($('r-tools'), {
    initial: null, undo: () => ink.undo(), redo: () => ink.redo(),
    onMode: (m) => { if (m) setLaser(false); },
  });
  ink.hist();
  function setLaser(on) {
    laserOn = on;
    $('r-laser-btn').classList.toggle('on', on);
    if (on && bar.mode) bar.setMode(null);
  }
  $('r-laser-btn').addEventListener('click', () => setLaser(true));

  ink.bind($('r-canvas'), () => (laserOn ? 'laser' : bar.mode || 'laser'), (m) => bar.style(m), (p) => {
    if (!p) { surface.hideLaser(); send({ t: 'laserOff' }); return; }
    surface.placeLaser(p[0], p[1]);
    const now = performance.now();
    if (now - lastLaser > 33) { lastLaser = now; send({ t: 'laser', x: p[0], y: p[1] }); }
  }, async (p) => { const t = await askText(); if (t) ink.addText(p, t, bar.style('text')); }, sendView);
  let lastLaser = 0;

  // 選單
  function openMenu(menu, anchor) {
    closeMenus();
    menu.classList.add('on');
    const r = anchor.getBoundingClientRect();
    menu.style.top = (r.bottom + 6) + 'px';
    menu.style.left = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth)) + 'px';
  }
  function closeMenus() { document.querySelectorAll('.menu').forEach((m) => m.classList.remove('on')); }
  $('r-add').addEventListener('click', (e) => { e.stopPropagation(); openMenu($('add-menu'), $('r-add')); });
  $('r-empty').addEventListener('click', (e) => { e.stopPropagation(); openMenu($('add-menu'), $('r-add')); });
  $('r-more').addEventListener('click', (e) => { e.stopPropagation(); openMenu($('more-menu'), $('r-more')); });
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) closeMenus(); });

  function setStatus(ok, text) {
    $('r-status').textContent = text || (ok ? '已連線' : '重新連線中');
    $('r-status').classList.toggle('off', !ok);
  }

  // ── 傳檔：每台 B 各自一次一個檔案，目前這張優先 ──
  async function drain(v) {
    const c = v.conn;
    while (c.open && ((c.dataChannel && c.dataChannel.bufferedAmount > HIGH_WATER) || c.bufferSize > 0)) await sleep(15);
  }
  async function sendFile(i, v, g) {
    const s = slides[i], c = v.conn;
    sendTo(v, { t: 'file', i, kind: s.kind, mime: s.mime, size: s.blob.size });
    let sent = 0, k = 0;
    const SLICE = 1024 * 1024;
    for (let off = 0; off < s.blob.size; off += SLICE) {
      const ab = await s.blob.slice(off, off + SLICE).arrayBuffer();
      for (let p = 0; p < ab.byteLength; p += CHUNK) {
        if (g !== v.gen || !c.open) return false;
        const piece = ab.slice(p, p + CHUNK);
        const out = new Uint8Array(8 + piece.byteLength);
        const dv = new DataView(out.buffer); dv.setUint32(0, i); dv.setUint32(4, k++);
        out.set(new Uint8Array(piece), 8);
        c.send(out.buffer);
        sent += piece.byteLength;
        if (k % 16 === 0) { await drain(v); setProgress(i, sent / s.blob.size); }
      }
    }
    await drain(v);
    if (g !== v.gen || !c.open) return false;
    sendTo(v, { t: 'fileEnd', i });
    setProgress(i, 1);
    return true;
  }
  function pick(v) { if (slides[current] && !v.sent.has(current)) return current; return slides.findIndex((s, i) => !v.sent.has(i)); }
  async function pump(v) {
    if (v.pumping) return;
    v.pumping = true;
    try {
      for (;;) {
        if (!v.conn.open) break;
        const i = pick(v); if (i < 0) break;
        if (await sendFile(i, v, v.gen)) v.sent.add(i);
      }
    } finally { v.pumping = false; }
    if (!viewers.some((x) => pick(x) >= 0)) $('r-progress').textContent = '';
  }
  const pumpAll = () => viewers.forEach(pump);
  function setProgress(i, f) {
    const s = slides[i]; if (!s) return;
    const t = $('r-thumbs').children[i];
    if (t) t.querySelector('.prog').textContent = f >= 1 ? '' : Math.floor(f * 100) + '%';
    if (f < 1) $('r-progress').textContent = `傳送第 ${i + 1} 張（${(s.blob.size / 1048576).toFixed(1)} MB）${Math.floor(f * 100)}%`;
  }
  function sendAllTo(v) {
    v.gen++; v.sent.clear();
    sendTo(v, { t: 'reset' });
    sendTo(v, { t: 'allow', on: allow });
    sendTo(v, { t: 'black', on: black });
    sendTo(v, { t: 'show', i: current });
    if (surface.view.s > 1) sendTo(v, { t: 'view', s: surface.view.s, u: surface.view.u, v: surface.view.v });
    const anno = ink.all();
    for (const i in anno) if (anno[i].length) sendTo(v, { t: 'anno', i: Number(i), ops: anno[i] });
    pump(v);
  }
  function onData(m, raw, from) {
    if (ink.apply(m)) {                                   // 對方畫的筆跡：轉給其他 B
      for (const v of viewers) if (v !== from && v.conn.open) v.conn.send(raw);
      return;
    }
    if (m.t === 'needTap') setStatus(true, '請點一下 B 螢幕');
    if (m.t === 'tapped') updateStatus();
  }
  function updateStatus() {
    const n = viewers.filter((v) => v.conn.open).length;
    setStatus(n > 0, n > 0 ? `已連線 ${n} 台` : '等待對方連線');
    const sl = $('share-live'); sl.textContent = n > 0 ? `已連上 ${n} 台` : '等待對方連線'; sl.classList.toggle('on', n > 0);
  }

  // ── 開房：A 產生號碼，B 輸入號碼或點連結加入 ──
  function shareUrl() {
    const u = new URL(location.href); u.search = ''; u.hash = '';
    u.searchParams.set('join', code);
    if (params.get('peer')) u.searchParams.set('peer', params.get('peer'));
    return u.toString();
  }
  function openRoom() {
    code = String(Math.floor(1000 + Math.random() * 9000));
    const pr = new Peer(ID_PREFIX + code, peerOptions());
    peer = pr;
    setStatus(false, '準備中');
    pr.on('open', () => { shareUntil = Date.now() + SHARE_MS; updateStatus(); openShare(); });
    pr.on('connection', (c) => {
      if (Date.now() > shareUntil && !knownPeers.has(c.peer)) {
        c.on('open', () => { c.send(JSON.stringify({ t: 'expired' })); setTimeout(() => c.close(), 400); });
        return;
      }
      knownPeers.add(c.peer);
      const v = { conn: c, gen: 0, pumping: false, sent: new Set() };
      c.on('open', () => { viewers.push(v); updateStatus(); surface.layout(); sendAllTo(v); });
      c.on('data', (d) => { if (typeof d === 'string') { try { onData(JSON.parse(d), d, v); } catch (e) { console.error(e); } } });
      c.on('close', () => { viewers = viewers.filter((x) => x !== v); v.gen++; updateStatus(); });
    });
    pr.on('disconnected', () => { if (!pr.destroyed) pr.reconnect(); });
    pr.on('error', (err) => {
      if (err.type === 'unavailable-id') { pr.destroy(); openRoom(); return; }
      setStatus(false, '連線問題');
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        retry = setTimeout(() => { if (pr.disconnected && !pr.destroyed) pr.reconnect(); }, 3000);
      }
    });
  }

  // ── 分享視窗 ──
  let shareTimer = 0;
  function renderShare() {
    $('share-code').textContent = code || '----';
    const left = shareUntil - Date.now();
    $('share-left').textContent = left > 0 ? `新的裝置 ${Math.ceil(left / 60000)} 分鐘內都能加入（已連上的不受影響）` : '連結已過期，按「重新開放」讓新的裝置加入';
  }
  function openShare() {
    if (!code) return;
    try {
      const qr = qrcode(0, 'M'); qr.addData(shareUrl()); qr.make();
      $('share-qr').innerHTML = qr.createSvgTag(4, 2);
    } catch (e) { $('share-qr').textContent = ''; console.error(e); }
    renderShare();
    $('share-dlg').classList.add('on');
    clearInterval(shareTimer); shareTimer = setInterval(renderShare, 5000);
  }
  function closeShare() { $('share-dlg').classList.remove('on'); clearInterval(shareTimer); }
  $('r-share').addEventListener('click', openShare);
  $('share-close').addEventListener('click', closeShare);
  $('share-renew').addEventListener('click', () => { shareUntil = Date.now() + SHARE_MS; renderShare(); });
  $('share-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(shareUrl()); $('share-copy').textContent = '已複製 ✓'; }
    catch (e) { prompt('長按複製連結', shareUrl()); }
    setTimeout(() => { $('share-copy').textContent = '複製連結'; }, 2000);
  });
  $('share-send').addEventListener('click', async () => {
    const data = { title: '小綿羊同頻板', text: `點連結加入，或輸入號碼 ${code}`, url: shareUrl() };
    if (navigator.share) { try { await navigator.share(data); } catch (e) { /* 取消分享 */ } }
    else $('share-copy').click();
  });

  // ── 檔案轉換 ──
  const canvasToBlob = (c) => new Promise((res) => c.toBlob(res, 'image/jpeg', JPEG_QUALITY));
  function fit(w, h) { const s = Math.min(1, MAX_SIDE / Math.max(w, h)); return [Math.round(w * s), Math.round(h * s)]; }
  async function imageToBlob(file) {
    const url = URL.createObjectURL(file);
    try {
      const im = new Image(); im.src = url; await im.decode();
      const [w, h] = fit(im.naturalWidth, im.naturalHeight);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(im, 0, 0, w, h);
      return await canvasToBlob(c);
    } finally { URL.revokeObjectURL(url); }
  }
  async function pdfToBlobs(file, onPage) {
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const out = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      onPage(p, pdf.numPages);
      const page = await pdf.getPage(p);
      const b = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: MAX_SIDE / Math.max(b.width, b.height) });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      out.push(await canvasToBlob(c));
      page.cleanup();
    }
    pdf.destroy();
    return out;
  }
  // 方格白板（米白底＋淡藍格線，每 5 格一條稍深的線）
  function gridBoard() {
    const W = 1600, H = 1000, g = 40;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fbf9f1'; ctx.fillRect(0, 0, W, H);
    for (let x = 0; x <= W; x += g) { ctx.fillStyle = x % (g * 5) === 0 ? '#c9d6e6' : '#e1e8f0'; ctx.fillRect(x, 0, 1.5, H); }
    for (let y = 0; y <= H; y += g) { ctx.fillStyle = y % (g * 5) === 0 ? '#c9d6e6' : '#e1e8f0'; ctx.fillRect(0, y, W, 1.5); }
    return canvasToBlob(c);
  }
  function videoThumb(url) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
      const fail = setTimeout(() => resolve(null), 4000);
      v.addEventListener('loadeddata', () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); });
      v.addEventListener('seeked', () => {
        try {
          const c = document.createElement('canvas'); const s = 100 / Math.max(1, v.videoHeight);
          c.width = Math.round(v.videoWidth * s) || 160; c.height = 100;
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          clearTimeout(fail); resolve(c.toDataURL('image/jpeg', 0.7));
        } catch (e) { clearTimeout(fail); resolve(null); }
      }, { once: true });
      v.addEventListener('error', () => { clearTimeout(fail); resolve(null); });
    });
  }
  function addSlide(kind, blob, mime, badge, thumb) {
    const url = URL.createObjectURL(blob);
    slides.push({ kind, blob, mime, url, sent: false });
    const i = slides.length - 1;
    const t = document.createElement('div');
    t.className = 'thumb';
    t.innerHTML = `<img alt=""><span class="badge">${badge || ''}</span><span class="prog"></span>`;
    const im = t.querySelector('img');
    if (kind === 'image') im.src = url; else if (thumb) im.src = thumb; else im.style.width = '80px';
    t.addEventListener('click', () => go(i));
    $('r-thumbs').appendChild(t);
    if (slides.length === 1) go(0); else refresh();
    pumpAll();
    return i;
  }
  $('r-files').addEventListener('change', async (e) => {
    closeMenus();
    const files = [...e.target.files];
    e.target.value = '';
    const prog = $('r-progress');
    for (const [k, f] of files.entries()) {
      try {
        if (f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(f.name)) {
          const mb = f.size / 1048576;
          if (mb > VIDEO_WARN_MB && !confirm(`影片「${f.name}」有 ${mb.toFixed(0)} MB，傳送會比較久。仍要加入嗎？\n建議 720p、100 MB 以內。`)) continue;
          prog.textContent = `讀取影片 ${f.name}…`;
          const url = URL.createObjectURL(f);
          const th = await videoThumb(url); URL.revokeObjectURL(url);
          addSlide('video', f, f.type || 'video/mp4', '🎬', th);
        } else if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
          const blobs = await pdfToBlobs(f, (p, n) => { prog.textContent = `轉換 PDF 第 ${p}/${n} 頁…`; });
          blobs.forEach((b) => addSlide('image', b, 'image/jpeg'));
        } else {
          prog.textContent = `處理照片 ${k + 1}/${files.length}…`;
          addSlide('image', await imageToBlob(f), 'image/jpeg');
        }
      } catch (err) {
        console.error(err);
        alert(`「${f.name}」無法開啟，請換成照片、PDF 或影片`);
      }
    }
    if (!pumping) prog.textContent = '';
  });
  $('r-board').addEventListener('click', async () => {
    closeMenus();
    const i = addSlide('image', await gridBoard(), 'image/jpeg', '▦');
    go(i);
    bar.setMode('pen');   // 開白板自動切到原子筆
  });

  function refresh() {
    const n = slides.length;
    $('r-page').textContent = n ? `${current + 1} / ${n}` : '0 / 0';
    $('r-prev').disabled = current <= 0;
    $('r-next').disabled = current >= n - 1;
    $('r-empty').style.display = n ? 'none' : '';
    [...$('r-thumbs').children].forEach((t, i) => t.classList.toggle('cur', i === current));
    const cur = $('r-thumbs').children[current];
    if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'center' });
    $('r-vbar').classList.toggle('on', !!slides[current] && slides[current].kind === 'video');
  }
  function go(i) {
    if (i < 0 || i >= slides.length) return;
    if (!video.paused) video.pause();
    current = i;
    surface.setMedia(slides[i]);
    surface.setOps(ink.ops(i));
    ink.hist();
    surface.resetView();
    send({ t: 'show', i });
    refresh();
    updateVbar();
    pumpAll();
  }

  // ── 影片控制（A 的預覽靜音，聲音從 B 出來） ──
  let seeking = false;
  video.addEventListener('play', () => { send({ t: 'vplay', time: video.currentTime }); updateVbar(); });
  video.addEventListener('pause', () => { send({ t: 'vpause', time: video.currentTime }); updateVbar(); });
  video.addEventListener('timeupdate', updateVbar);
  video.addEventListener('loadedmetadata', updateVbar);
  function updateVbar() {
    const d = video.duration || 0;
    $('r-vplay').innerHTML = icon(video.paused ? 'play' : 'pause');
    if (!seeking) $('r-vseek').value = d ? Math.round(video.currentTime / d * 1000) : 0;
    $('r-vtime').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
  }
  $('r-vplay').addEventListener('click', () => { if (video.paused) video.play().catch(() => {}); else video.pause(); });
  $('r-vseek').addEventListener('input', () => { seeking = true; video.currentTime = $('r-vseek').value / 1000 * (video.duration || 0); updateVbar(); });
  $('r-vseek').addEventListener('change', () => { seeking = false; send({ t: 'vseek', time: video.currentTime }); if (!video.paused) send({ t: 'vplay', time: video.currentTime }); });
  $('r-vvol').addEventListener('input', () => send({ t: 'vvol', v: $('r-vvol').value / 100 }));
  setInterval(() => { if (surface.kind === 'video') send({ t: 'vsync', time: video.currentTime, playing: !video.paused }); }, 2000);

  $('r-prev').addEventListener('click', () => go(current - 1));
  $('r-next').addEventListener('click', () => go(current + 1));
  $('r-black').addEventListener('click', () => { black = !black; $('r-black').classList.toggle('on', black); send({ t: 'black', on: black }); });
  $('r-allow').addEventListener('click', () => { allow = !allow; $('r-allow').classList.toggle('on', allow); send({ t: 'allow', on: allow }); });
  $('r-clear-ink').addEventListener('click', () => { closeMenus(); if (slides.length) ink.clear(current); });
  $('r-clear').addEventListener('click', () => {
    closeMenus();
    if (!slides.length || !confirm('清空所有照片、簡報、影片和筆跡？')) return;
    viewers.forEach((v) => { v.gen++; v.sent.clear(); });
    slides.forEach((s) => URL.revokeObjectURL(s.url));
    slides = []; current = 0; ink.reset();
    $('r-thumbs').innerHTML = '';
    surface.setMedia(null); surface.setOps([]);
    send({ t: 'reset' });
    $('r-progress').textContent = '';
    refresh();
  });
  refresh();
  openRoom();
}

$('go-display').addEventListener('click', startDisplay);
$('go-remote').addEventListener('click', startRemote);
if (params.get('role') === 'display' || params.get('join')) startDisplay();
if (params.get('role') === 'remote') startRemote();

// 除了輸入框，整頁不允許選取文字
document.addEventListener('selectstart', (e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
