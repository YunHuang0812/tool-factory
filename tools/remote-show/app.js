/* 遙控播放 remote-show v2
 * A（遙控器）把照片／PDF／影片／白板頁，透過 PeerJS 點對點直接傳給 B（播放螢幕），
 * 再用小指令控制 B：翻頁、影片播放、黑畫面、雷射筆；A、B 都能在畫面上畫（雙向同步）。
 * 檔案只存在兩台裝置的記憶體，不上傳雲端。
 *
 * 傳輸格式（serialization: raw）
 *   文字訊息：JSON 字串，例如 {"t":"show","i":2}
 *   檔案分段：ArrayBuffer，前 8 bytes = [第幾張 uint32][第幾段 uint32]，後面是內容
 */
'use strict';

const ID_PREFIX = 'yun-tf-remote-show-v1-';   // 號碼前加上專屬前綴，避免和別人撞號
const MAX_SIDE = 1920;                         // 照片／PDF 轉圖的最長邊（像素）
const JPEG_QUALITY = 0.85;
const CHUNK = 16 * 1024;                       // 每段 16KB（各家瀏覽器都安全的大小）
const HIGH_WATER = 1024 * 1024;                // 傳送緩衝超過 1MB 就先等一下
const VIDEO_WARN_MB = 300;
const COLORS = { red: '#e53935', black: '#111111', blue: '#1e63d6', green: '#2e9d3a', yellow: '#f6c700' };
const PEN = { S: 3, M: 7, L: 14 };             // 筆粗細：畫面寬度的千分之幾
const FONT = { S: 30, M: 50, L: 80 };          // 文字大小：畫面寬度的千分之幾

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10);

// 測試用：?peer=localhost:9000 可改連本機的介紹伺服器
function peerOptions() {
  const p = params.get('peer');
  if (!p) return { debug: 1 };
  const [host, port] = p.split(':');
  return { host, port: Number(port || 9000), path: '/', secure: false, debug: 1 };
}

function show(screenId) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === screenId));
}

let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 不支援就算了 */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wakeLock) keepAwake(); });

function fmtTime(s) {
  s = Math.max(0, Math.floor(s || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/* ───────────── 舞台：顯示圖片／影片＋畫筆層＋雷射點（A、B 共用） ───────────── */
function makeSurface(stage, img, video, canvas, laser) {
  const ctx = canvas.getContext('2d');
  let kind = null, rect = { x: 0, y: 0, w: 0, h: 0 }, ops = [];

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
    const dpr = window.devicePixelRatio || 1;
    Object.assign(canvas.style, { display: 'block', left: rect.x + 'px', top: rect.y + 'px', width: rect.w + 'px', height: rect.h + 'px' });
    canvas.width = Math.round(rect.w * dpr); canvas.height = Math.round(rect.h * dpr);
    redraw();
  }
  function setMedia(slide) {
    kind = slide ? slide.kind : null;
    img.classList.toggle('show', kind === 'image');
    video.classList.toggle('show', kind === 'video');
    if (kind !== 'video' && !video.paused) video.pause();
    if (kind === 'image' && img.getAttribute('src') !== slide.url) img.src = slide.url;
    if (kind === 'video' && video.getAttribute('src') !== slide.url) { video.src = slide.url; video.load(); }
    if (!slide) { img.removeAttribute('src'); }
    laser.classList.remove('on');
    layout();
  }
  function setOps(list) { ops = list || []; redraw(); }
  function redraw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const op of ops) drawOp(op, 0);
  }
  // 從第 from 個點開始畫（增量畫線用）
  function drawOp(op, from) {
    const W = canvas.width, H = canvas.height;
    if (!W) return;
    ctx.save();
    if (op.type === 'text') {
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = COLORS[op.color] || op.color;
      ctx.font = `bold ${Math.round((FONT[op.size] || 50) / 1000 * W)}px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.fillText(op.text, op.x * W, op.y * H);
    } else {
      const pts = op.pts;
      ctx.globalCompositeOperation = op.tool === 'eraser' ? 'destination-out' : 'source-over';
      ctx.strokeStyle = COLORS[op.color] || op.color;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = (PEN[op.size] || 7) / 1000 * W * (op.tool === 'eraser' ? 3 : 1);
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      if (pts.length === 1 && from === 0) {
        ctx.beginPath(); ctx.arc(pts[0][0] * W, pts[0][1] * H, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.beginPath();
        const s = Math.max(0, from - 1);
        ctx.moveTo(pts[s][0] * W, pts[s][1] * H);
        for (let k = s + 1; k < pts.length; k++) ctx.lineTo(pts[k][0] * W, pts[k][1] * H);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  // 螢幕座標 → 圖片內的相對位置（0～1）
  function toNorm(e) {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return null;
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  }
  function placeLaser(x, y) {
    laser.style.left = (rect.x + x * rect.w) + 'px';
    laser.style.top = (rect.y + y * rect.h) + 'px';
    laser.classList.add('on');
  }
  img.addEventListener('load', layout);
  video.addEventListener('loadedmetadata', layout);
  window.addEventListener('resize', () => setTimeout(layout, 50));
  new ResizeObserver(() => layout()).observe(stage);
  return { layout, setMedia, setOps, redraw, drawOp, toNorm, placeLaser, hideLaser: () => laser.classList.remove('on'), get kind() { return kind; } };
}

/* ───────────── 畫筆資料（A、B 共用） ───────────── */
function makeInk(surface, getCurrent, sendMsg) {
  const anno = {};        // 第幾張 → 筆畫／文字清單
  const byId = {};        // 筆畫 id → 筆畫
  const list = (i) => (anno[i] = anno[i] || []);

  function add(i, op) { list(i).push(op); if (op.id) byId[op.id] = op; if (i === getCurrent()) surface.drawOp(op, 0); }
  // 收到對方的畫筆訊息
  function apply(m) {
    switch (m.t) {
      case 'stroke': add(m.i, { type: 'stroke', id: m.id, tool: m.tool, color: m.color, size: m.size, pts: m.pts }); return true;
      case 'pts': {
        const op = byId[m.id]; if (!op) return true;
        const from = op.pts.length; op.pts.push(...m.pts);
        if (m.i === getCurrent()) surface.drawOp(op, from);
        return true;
      }
      case 'text': add(m.i, { type: 'text', id: m.id, text: m.text, x: m.x, y: m.y, color: m.color, size: m.size }); return true;
      case 'clearInk': anno[m.i] = []; if (m.i === getCurrent()) surface.setOps(anno[m.i]); return true;
      case 'anno': anno[m.i] = m.ops; m.ops.forEach((o) => { if (o.id) byId[o.id] = o; }); if (m.i === getCurrent()) surface.setOps(anno[m.i]); return true;
    }
    return false;
  }

  // 自己在畫布上畫：綁定手指／Apple Pencil
  function bind(canvas, getTool, onLaser, onText) {
    // 擋掉 iOS 長按選取、放大鏡、雙擊縮放（只在畫布可操作時）
    const block = (e) => { if (canvas.classList.contains('active')) e.preventDefault(); };
    canvas.addEventListener('touchstart', block, { passive: false });
    canvas.addEventListener('touchmove', block, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    let cur = null, buf = [], timer = null;
    const flush = () => { if (cur && buf.length) { sendMsg({ t: 'pts', i: cur.i, id: cur.op.id, pts: buf }); buf = []; } };
    canvas.addEventListener('pointerdown', (e) => {
      const tool = getTool(); const p = surface.toNorm(e); if (!p) return;
      canvas.setPointerCapture(e.pointerId);
      if (tool.mode === 'laser') { onLaser(p, true); return; }
      if (tool.mode === 'text') return;
      const i = getCurrent();
      const op = { type: 'stroke', id: uid(), tool: tool.mode === 'eraser' ? 'eraser' : 'pen', color: tool.color, size: tool.size, pts: [p] };
      cur = { i, op }; add(i, op);
      sendMsg({ t: 'stroke', i, id: op.id, tool: op.tool, color: op.color, size: op.size, pts: [p] });
      timer = setInterval(flush, 40);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!canvas.hasPointerCapture(e.pointerId)) return;
      const p = surface.toNorm(e); if (!p) return;
      if (getTool().mode === 'laser') { onLaser(p, true); return; }
      if (!cur) return;
      const from = cur.op.pts.length; cur.op.pts.push(p); buf.push(p);
      surface.drawOp(cur.op, from);
    });
    const end = (e) => {
      const tool = getTool();
      if (tool.mode === 'laser') { onLaser(null, false); return; }
      if (tool.mode === 'text' && e.type === 'pointerup') { const p = surface.toNorm(e); if (p) onText(p); return; }
      clearInterval(timer); flush(); cur = null;
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  }
  function addText(p, text, tool) {
    const i = getCurrent();
    const op = { type: 'text', id: uid(), text, x: p[0], y: p[1], color: tool.color, size: tool.size };
    add(i, op);
    sendMsg({ t: 'text', i, id: op.id, text, x: op.x, y: op.y, color: op.color, size: op.size });
  }
  function clear(i) { anno[i] = []; if (i === getCurrent()) surface.setOps(anno[i]); sendMsg({ t: 'clearInk', i }); }
  function reset() { for (const k in anno) delete anno[k]; for (const k in byId) delete byId[k]; }
  return { apply, bind, addText, clear, reset, ops: (i) => list(i), all: () => anno };
}

// 工具列：模式、顏色、粗細
function bindToolbar(bar, tool, onChange) {
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    for (const key of ['mode', 'color', 'size']) {
      if (b.dataset[key]) {
        tool[key] = b.dataset[key];
        bar.querySelectorAll(`[data-${key}]`).forEach((x) => x.classList.toggle('on', x === b));
        if (onChange) onChange();
      }
    }
  });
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

// iOS 需要「使用者點過」才允許有聲音的影片自動播放：先用一段靜音讓播放器解鎖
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
  // 解鎖影片聲音（在使用者點按鈕的當下執行）
  try { video.src = silentWavUrl(); video.play().then(() => video.pause()).catch(() => {}); } catch (e) { /* 略過 */ }

  let slides = [], files = {}, current = 0, peer = null, conn = null, pendingPlay = false;
  const surface = makeSurface($('d-stage'), $('d-img'), video, $('d-canvas'), $('d-laser'));
  const send = (m) => { if (conn && conn.open) conn.send(JSON.stringify(m)); };
  const ink = makeInk(surface, () => current, send);
  const tool = { mode: 'pen', color: 'red', size: 'M' };
  bindToolbar($('d-toolbar'), tool);

  const goFull = () => {
    const el = document.documentElement;
    const fn = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!(document.fullscreenElement || document.webkitFullscreenElement) && fn) { try { const r = fn.call(el); if (r && r.catch) r.catch(() => {}); } catch (e) { /* 略過 */ } }
  };
  $('d-wait').addEventListener('click', goFull);
  $('d-stage').addEventListener('click', () => { if (!root.classList.contains('drawing')) goFull(); });

  // 客戶畫筆
  $('d-pen').addEventListener('click', () => { root.classList.add('drawing'); $('d-canvas').classList.add('active'); });
  $('d-pen-close').addEventListener('click', () => { root.classList.remove('drawing'); $('d-canvas').classList.remove('active'); });
  ink.bind($('d-canvas'), () => tool, () => {}, async (p) => { const t = await askText(); if (t) ink.addText(p, t, tool); });

  // 影片點一下才能播的備案
  $('d-tap').addEventListener('click', () => {
    $('d-tap').classList.remove('on'); pendingPlay = false;
    video.play().then(() => send({ t: 'tapped' })).catch(() => {});
  });
  function tryPlay() {
    video.play().catch(() => { pendingPlay = true; $('d-tap').classList.add('on'); send({ t: 'needTap' }); });
  }

  function render() {
    const s = slides[current];
    root.classList.add('playing');
    surface.setMedia(s || null);
    surface.setOps(ink.ops(current));
    const f = files[current];
    $('d-recv').textContent = s ? '' : f ? `接收中 ${Math.floor(f.got / f.size * 100)}%` : '接收中…';
  }

  function onBinary(buf) {
    const dv = new DataView(buf); const i = dv.getUint32(0);
    const f = files[i]; if (!f) return;
    f.parts.push(buf.slice(8)); f.got += buf.byteLength - 8;
    if (i === current && !slides[i]) $('d-recv').textContent = `接收中 ${Math.floor(f.got / f.size * 100)}%`;
  }

  function handle(m) {
    if (ink.apply(m)) return;
    switch (m.t) {
      case 'reset':
        slides.forEach((s) => s && URL.revokeObjectURL(s.url)); slides = []; files = {}; ink.reset();
        surface.setMedia(null); break;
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
      case 'show': current = m.i; render(); break;
      case 'black': root.classList.toggle('black', !!m.on); break;
      case 'allow':
        root.classList.toggle('allow', !!m.on);
        if (!m.on) { root.classList.remove('drawing'); $('d-canvas').classList.remove('active'); }
        break;
      case 'laser': surface.placeLaser(m.x, m.y); break;
      case 'laserOff': surface.hideLaser(); break;
      // 影片控制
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

  function open() {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    peer = new Peer(ID_PREFIX + code, peerOptions());
    $('d-status').textContent = '準備中…';
    peer.on('open', () => { $('d-code').textContent = code; $('d-status').textContent = '等待遙控器連線…'; });
    peer.on('connection', (c) => {
      c.on('open', () => { conn = c; $('d-status').textContent = '已連線 ✅'; });
      c.on('data', (d) => {
        if (typeof d === 'string') { try { handle(JSON.parse(d)); } catch (e) { console.error(e); } }
        else if (d instanceof ArrayBuffer) onBinary(d);
        else if (d && d.buffer instanceof ArrayBuffer) onBinary(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
      });
      c.on('close', () => {
        if (conn !== c) return;
        conn = null;
        $('d-status').textContent = '遙控器已離線，等待重新連線…';
        root.classList.remove('playing', 'drawing', 'allow');
        if (!video.paused) video.pause();
      });
    });
    peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
    peer.on('error', (err) => {
      if (err.type === 'unavailable-id') { peer.destroy(); open(); return; }   // 號碼撞到，換一組
      $('d-status').textContent = '連線問題：' + err.type + '（稍後自動重試）';
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        setTimeout(() => { if (peer.disconnected && !peer.destroyed) peer.reconnect(); }, 3000);
      }
    });
  }
  open();
}

/* ───────────── A：遙控器 ───────────── */
function startRemote() {
  show('remote');
  keepAwake();
  const root = $('remote'), video = $('r-video');
  let peer = null, conn = null, code = '', slides = [], current = 0, black = false, allow = false, retry = null;
  let gen = 0, pumping = false;

  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = '../../shared/vendor/pdf.worker.min.js';

  const send = (m) => { if (conn && conn.open) conn.send(JSON.stringify(m)); };
  const surface = makeSurface($('r-stage'), $('r-img'), video, $('r-canvas'), $('r-laser'));
  const ink = makeInk(surface, () => current, send);
  const tool = { mode: 'laser', color: 'red', size: 'M' };
  $('r-canvas').classList.add('active');
  bindToolbar($('r-toolbar'), tool);

  let lastLaser = 0;
  ink.bind($('r-canvas'), () => tool, (p, on) => {
    if (!on) { surface.hideLaser(); send({ t: 'laserOff' }); return; }
    surface.placeLaser(p[0], p[1]);
    const now = performance.now();
    if (now - lastLaser > 33) { lastLaser = now; send({ t: 'laser', x: p[0], y: p[1] }); }
  }, async (p) => { const t = await askText(); if (t) ink.addText(p, t, tool); });
  $('r-clear-ink').addEventListener('click', () => { if (slides.length) ink.clear(current); });

  function setStatus(ok, text) {
    $('r-status').textContent = text || (ok ? '已連線' : '重新連線中…');
    $('r-status').classList.toggle('off', !ok);
  }

  // ── 傳檔：一次一個檔案，目前這張優先 ──
  async function drain() {
    while (conn && conn.open && ((conn.dataChannel && conn.dataChannel.bufferedAmount > HIGH_WATER) || conn.bufferSize > 0)) await sleep(15);
  }
  async function sendFile(i, g) {
    const s = slides[i];
    send({ t: 'file', i, kind: s.kind, mime: s.mime, size: s.blob.size });
    let sent = 0, k = 0;
    const SLICE = 1024 * 1024;
    for (let off = 0; off < s.blob.size; off += SLICE) {
      const ab = await s.blob.slice(off, off + SLICE).arrayBuffer();
      for (let p = 0; p < ab.byteLength; p += CHUNK) {
        if (g !== gen || !conn || !conn.open) return false;
        const piece = ab.slice(p, p + CHUNK);
        const out = new Uint8Array(8 + piece.byteLength);
        const dv = new DataView(out.buffer); dv.setUint32(0, i); dv.setUint32(4, k++);
        out.set(new Uint8Array(piece), 8);
        conn.send(out.buffer);
        sent += piece.byteLength;
        if (k % 16 === 0) { await drain(); setProgress(i, sent / s.blob.size); }
      }
    }
    await drain();
    if (g !== gen || !conn || !conn.open) return false;
    send({ t: 'fileEnd', i });
    setProgress(i, 1);
    return true;
  }
  function pick() {
    if (slides[current] && !slides[current].sent) return current;
    return slides.findIndex((s) => !s.sent);
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        if (!conn || !conn.open) break;
        const i = pick(); if (i < 0) break;
        if (await sendFile(i, gen)) slides[i].sent = true;
      }
    } finally { pumping = false; }
    const left = slides.filter((s) => !s.sent).length;
    if (!left) $('r-progress').textContent = '';
  }
  function setProgress(i, f) {
    const s = slides[i]; if (!s) return;
    s.prog = f;
    const t = $('r-thumbs').children[i];
    if (t) t.querySelector('.prog').textContent = f >= 1 ? '' : Math.floor(f * 100) + '%';
    if (f < 1) $('r-progress').textContent = `傳送第 ${i + 1} 張（${(s.blob.size / 1048576).toFixed(1)} MB）… ${Math.floor(f * 100)}%`;
  }

  function sendAll() {
    gen++;
    send({ t: 'reset' });
    send({ t: 'allow', on: allow });
    send({ t: 'black', on: black });
    send({ t: 'show', i: current });
    const anno = ink.all();
    for (const i in anno) if (anno[i].length) send({ t: 'anno', i: Number(i), ops: anno[i] });
    slides.forEach((s) => { s.sent = false; });
    pump();
  }

  function onData(m) {
    if (ink.apply(m)) return;
    if (m.t === 'needTap') setStatus(true, '請點一下 B 螢幕開始播放');
    if (m.t === 'tapped') setStatus(true);
  }

  function connect() {
    clearTimeout(retry);
    if (!peer || peer.destroyed) {
      peer = new Peer(peerOptions());
      peer.on('open', () => connect());
      peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
      peer.on('error', (err) => {
        const msg = err.type === 'peer-unavailable' ? '找不到這組號碼，請確認 B 上的號碼' : '連線問題：' + err.type;
        if (!root.classList.contains('connected')) $('r-cstatus').textContent = msg;
        else { setStatus(false); retry = setTimeout(connect, 3000); }
      });
      return;
    }
    if (peer.disconnected) { peer.reconnect(); retry = setTimeout(connect, 3000); return; }
    if (!peer.open) return;
    const c = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'raw' });
    c.on('open', () => {
      conn = c;
      root.classList.add('connected');
      setStatus(true);
      surface.layout();
      sendAll();
    });
    c.on('data', (d) => { if (typeof d === 'string') { try { onData(JSON.parse(d)); } catch (e) { console.error(e); } } });
    c.on('close', () => {
      if (conn === c) { conn = null; gen++; setStatus(false); retry = setTimeout(connect, 3000); }
    });
  }

  $('r-join').addEventListener('click', () => {
    code = $('r-code').value.replace(/\D/g, '');
    if (code.length !== 4) { $('r-cstatus').textContent = '請輸入 4 位數號碼'; return; }
    $('r-cstatus').textContent = '連線中…';
    connect();
  });
  $('r-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('r-join').click(); });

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
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: MAX_SIDE / Math.max(base.width, base.height) });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      out.push(await canvasToBlob(c));
      page.cleanup();
    }
    pdf.destroy();
    return out;
  }
  async function whiteBoard() {
    const c = document.createElement('canvas'); c.width = 1600; c.height = 1000;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    return canvasToBlob(c);
  }
  // 影片縮圖：抓第一個畫面
  function videoThumb(url) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
      const fail = setTimeout(() => resolve(null), 4000);
      v.addEventListener('loadeddata', () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); });
      v.addEventListener('seeked', () => {
        try {
          const c = document.createElement('canvas'); const s = 120 / Math.max(1, v.videoHeight);
          c.width = Math.round(v.videoWidth * s) || 160; c.height = 120;
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          clearTimeout(fail); resolve(c.toDataURL('image/jpeg', 0.7));
        } catch (e) { clearTimeout(fail); resolve(null); }
      }, { once: true });
      v.addEventListener('error', () => { clearTimeout(fail); resolve(null); });
    });
  }

  function addSlide(kind, blob, mime, badge, thumb) {
    const url = URL.createObjectURL(blob);
    slides.push({ kind, blob, mime, url, sent: false, prog: 0 });
    const i = slides.length - 1;
    const t = document.createElement('div');
    t.className = 'thumb';
    t.innerHTML = `<img alt=""><span class="badge">${badge || ''}</span><span class="prog"></span>`;
    const im = t.querySelector('img');
    if (kind === 'image') im.src = url;
    else if (thumb) im.src = thumb;
    else { im.style.width = '80px'; im.removeAttribute('src'); }
    t.addEventListener('click', () => go(i));
    $('r-thumbs').appendChild(t);
    if (slides.length === 1) go(0); else refresh();
    pump();
    return i;
  }

  $('r-files').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const prog = $('r-progress');
    for (const [k, f] of files.entries()) {
      try {
        if (f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(f.name)) {
          const mb = f.size / 1048576;
          if (mb > VIDEO_WARN_MB && !confirm(`影片「${f.name}」有 ${mb.toFixed(0)} MB，傳送會比較久。仍要加入嗎？\n建議壓成 720p、100 MB 以內。`)) continue;
          prog.textContent = `讀取影片 ${f.name}…`;
          const url = URL.createObjectURL(f);
          const th = await videoThumb(url); URL.revokeObjectURL(url);
          addSlide('video', f, f.type || 'video/mp4', '🎬', th);
        } else if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
          const blobs = await pdfToBlobs(f, (p, n) => { prog.textContent = `轉換 PDF「${f.name}」第 ${p}/${n} 頁…`; });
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
    const i = addSlide('image', await whiteBoard(), 'image/jpeg', '📝');
    go(i);
    // 開白板時自動切到筆
    $('r-toolbar').querySelector('[data-mode="pen"]').click();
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
    if (!video.paused) { video.pause(); }
    current = i;
    surface.setMedia(slides[i]);
    surface.setOps(ink.ops(i));
    send({ t: 'show', i });
    refresh();
    updateVbar();
    pump();
  }

  // ── 影片控制（A 的預覽靜音，聲音從 B 出來） ──
  video.addEventListener('play', () => { send({ t: 'vplay', time: video.currentTime }); updateVbar(); });
  video.addEventListener('pause', () => { send({ t: 'vpause', time: video.currentTime }); updateVbar(); });
  video.addEventListener('timeupdate', updateVbar);
  video.addEventListener('loadedmetadata', updateVbar);
  function updateVbar() {
    const d = video.duration || 0;
    $('r-vplay').textContent = video.paused ? '▶' : '⏸';
    if (!seeking) $('r-vseek').value = d ? Math.round(video.currentTime / d * 1000) : 0;
    $('r-vtime').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
  }
  let seeking = false;
  $('r-vplay').addEventListener('click', () => { if (video.paused) video.play().catch(() => {}); else video.pause(); });
  $('r-vseek').addEventListener('input', () => { seeking = true; const d = video.duration || 0; video.currentTime = $('r-vseek').value / 1000 * d; updateVbar(); });
  $('r-vseek').addEventListener('change', () => { seeking = false; send({ t: 'vseek', time: video.currentTime }); if (!video.paused) send({ t: 'vplay', time: video.currentTime }); });
  $('r-vvol').addEventListener('input', () => send({ t: 'vvol', v: $('r-vvol').value / 100 }));
  setInterval(() => { if (surface.kind === 'video') send({ t: 'vsync', time: video.currentTime, playing: !video.paused }); }, 2000);

  $('r-prev').addEventListener('click', () => go(current - 1));
  $('r-next').addEventListener('click', () => go(current + 1));
  $('r-black').addEventListener('click', () => {
    black = !black;
    $('r-black').classList.toggle('on', black);
    $('r-black').textContent = black ? '▶ 恢復畫面' : '⬛ 黑畫面';
    send({ t: 'black', on: black });
  });
  $('r-allow').addEventListener('click', () => {
    allow = !allow;
    $('r-allow').classList.toggle('on', allow);
    $('r-allow').textContent = allow ? '👥 客戶可畫' : '👥 客戶不可畫';
    send({ t: 'allow', on: allow });
  });
  $('r-clear').addEventListener('click', () => {
    if (!slides.length || !confirm('清空所有照片、簡報、影片和畫筆？')) return;
    gen++;
    slides.forEach((s) => URL.revokeObjectURL(s.url));
    slides = []; current = 0; ink.reset();
    $('r-thumbs').innerHTML = '';
    surface.setMedia(null); surface.setOps([]);
    send({ t: 'reset' });
    $('r-progress').textContent = '';
    refresh();
  });
  $('r-help').addEventListener('click', () => $('help-dlg').classList.add('on'));
  $('help-ok').addEventListener('click', () => $('help-dlg').classList.remove('on'));

  refresh();
}

$('go-display').addEventListener('click', startDisplay);
$('go-remote').addEventListener('click', startRemote);
if (params.get('role') === 'display') startDisplay();
if (params.get('role') === 'remote') startRemote();

// 除了輸入框，整頁不允許選取文字
document.addEventListener('selectstart', (e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
