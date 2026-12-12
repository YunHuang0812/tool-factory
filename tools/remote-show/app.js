/* 遙控播放 remote-show
 * A（遙控器）把照片／PDF 轉成圖片，透過 PeerJS 點對點直接傳給 B（播放螢幕），
 * 再用小指令控制 B 翻頁、黑畫面、雷射筆。檔案只存在兩台裝置的記憶體，不上傳雲端。
 */
'use strict';

const ID_PREFIX = 'yun-tf-remote-show-v1-';   // 號碼前加上專屬前綴，避免和別人撞號
const MAX_SIDE = 1920;                         // 傳送圖片的最長邊（像素）
const JPEG_QUALITY = 0.85;

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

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

// 螢幕保持亮著（支援的瀏覽器才有效）
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 不支援就算了 */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wakeLock) keepAwake(); });

// 雷射點放在圖片「實際顯示範圍」裡的相對位置（0～1）
function placeLaser(dot, img, x, y) {
  const box = img.getBoundingClientRect();
  const parent = dot.parentElement.getBoundingClientRect();   // 紅點相對於外框定位
  let w = box.width, h = box.height, left = box.left, top = box.top;
  if (getComputedStyle(img).objectFit === 'contain' && img.naturalWidth) {
    const s = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    w = img.naturalWidth * s; h = img.naturalHeight * s;
    left += (box.width - w) / 2; top += (box.height - h) / 2;
  }
  dot.style.left = (left - parent.left + x * w) + 'px';
  dot.style.top = (top - parent.top + y * h) + 'px';
  dot.classList.add('on');
}

/* ───────────── B：播放螢幕 ───────────── */
function startDisplay() {
  show('display');
  keepAwake();
  const root = $('display'), img = $('d-img'), laser = $('d-laser');
  let slides = [], current = 0, peer = null;

  $('display').addEventListener('click', () => {
    const el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) el.requestFullscreen().catch(() => {});
  });

  function render() {
    const s = slides[current];
    if (s) { img.src = s; root.classList.add('playing'); }
  }

  function handle(msg) {
    switch (msg.t) {
      case 'reset': slides.forEach((u) => u && URL.revokeObjectURL(u)); slides = []; img.removeAttribute('src'); break;
      case 'slide': {
        if (slides[msg.i]) URL.revokeObjectURL(slides[msg.i]);
        slides[msg.i] = URL.createObjectURL(new Blob([msg.data], { type: 'image/jpeg' }));
        if (msg.i === current) render();
        break;
      }
      case 'show': current = msg.i; render(); break;
      case 'black': root.classList.toggle('black', !!msg.on); break;
      case 'laser': if (img.naturalWidth) placeLaser(laser, img, msg.x, msg.y); break;
      case 'laserOff': laser.classList.remove('on'); break;
    }
  }

  function open() {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    peer = new Peer(ID_PREFIX + code, peerOptions());
    $('d-status').textContent = '準備中…';
    peer.on('open', () => { $('d-code').textContent = code; $('d-status').textContent = '等待遙控器連線…'; });
    peer.on('connection', (conn) => {
      conn.on('open', () => { $('d-status').textContent = '已連線 ✅'; });
      conn.on('data', handle);
      conn.on('close', () => { $('d-status').textContent = '遙控器已離線，等待重新連線…'; root.classList.remove('playing'); });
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
  const root = $('remote'), preview = $('r-preview'), laser = $('r-laser');
  let peer = null, conn = null, code = '', slides = [], current = 0, black = false, retry = null;

  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = '../../shared/vendor/pdf.worker.min.js';

  const send = (msg) => { if (conn && conn.open) conn.send(msg); };

  function setStatus(ok) {
    $('r-status').textContent = ok ? '已連線' : '重新連線中…';
    $('r-status').classList.toggle('off', !ok);
  }

  async function sendAll() {
    send({ t: 'reset' });
    send({ t: 'black', on: black });
    send({ t: 'show', i: current });
    // 先傳目前這張，再傳其他張
    const order = slides.map((_, i) => i).sort((a, b) => (a === current ? -1 : b === current ? 1 : a - b));
    for (const i of order) await sendSlide(i);
  }
  async function sendSlide(i) {
    if (!conn || !conn.open) return;
    send({ t: 'slide', i, data: await slides[i].blob.arrayBuffer() });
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
    if (!peer.open) return;   // 等 open 事件
    const c = peer.connect(ID_PREFIX + code, { reliable: true });
    c.on('open', () => {
      conn = c;
      root.classList.add('connected');
      setStatus(true);
      sendAll();
    });
    c.on('close', () => {
      if (conn === c) { conn = null; setStatus(false); retry = setTimeout(connect, 3000); }
    });
  }

  $('r-join').addEventListener('click', () => {
    code = $('r-code').value.replace(/\D/g, '');
    if (code.length !== 4) { $('r-cstatus').textContent = '請輸入 4 位數號碼'; return; }
    $('r-cstatus').textContent = '連線中…';
    connect();
  });
  $('r-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('r-join').click(); });

  // ── 檔案轉成圖片 ──
  function canvasToBlob(canvas) {
    return new Promise((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
  }
  function fit(w, h) {
    const s = Math.min(1, MAX_SIDE / Math.max(w, h));
    return [Math.round(w * s), Math.round(h * s)];
  }
  async function imageToBlob(file) {
    const url = URL.createObjectURL(file);
    try {
      const im = new Image();
      im.src = url;
      await im.decode();
      const [w, h] = fit(im.naturalWidth, im.naturalHeight);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(im, 0, 0, w, h);
      return [await canvasToBlob(c)];
    } finally { URL.revokeObjectURL(url); }
  }
  async function pdfToBlobs(file, onPage) {
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const out = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      onPage(p, pdf.numPages);
      const page = await pdf.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const scale = MAX_SIDE / Math.max(base.width, base.height);
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      out.push(await canvasToBlob(c));
      page.cleanup();
    }
    pdf.destroy();
    return out;
  }

  $('r-files').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const prog = $('r-progress');
    for (const [k, f] of files.entries()) {
      try {
        let blobs;
        if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
          blobs = await pdfToBlobs(f, (p, n) => { prog.textContent = `轉換 PDF「${f.name}」第 ${p}/${n} 頁…`; });
        } else {
          prog.textContent = `處理照片 ${k + 1}/${files.length}…`;
          blobs = await imageToBlob(f);
        }
        for (const blob of blobs) {
          slides.push({ blob, url: URL.createObjectURL(blob) });
          const i = slides.length - 1;
          addThumb(i);
          if (slides.length === 1) go(0);
          await sendSlide(i);
        }
      } catch (err) {
        console.error(err);
        alert(`「${f.name}」無法開啟，請換成照片或 PDF`);
      }
    }
    prog.textContent = '';
    refresh();
  });

  function addThumb(i) {
    const t = document.createElement('img');
    t.src = slides[i].url;
    t.addEventListener('click', () => go(i));
    $('r-thumbs').appendChild(t);
  }

  function refresh() {
    const n = slides.length;
    $('r-page').textContent = n ? `${current + 1} / ${n}` : '0 / 0';
    $('r-prev').disabled = current <= 0;
    $('r-next').disabled = current >= n - 1;
    $('r-empty').style.display = n ? 'none' : '';
    preview.style.display = n ? 'block' : 'none';
    [...$('r-thumbs').children].forEach((t, i) => t.classList.toggle('cur', i === current));
    const cur = $('r-thumbs').children[current];
    if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  function go(i) {
    if (i < 0 || i >= slides.length) return;
    current = i;
    preview.src = slides[i].url;
    laser.classList.remove('on');
    send({ t: 'show', i });
    refresh();
  }

  $('r-prev').addEventListener('click', () => go(current - 1));
  $('r-next').addEventListener('click', () => go(current + 1));
  $('r-black').addEventListener('click', () => {
    black = !black;
    $('r-black').classList.toggle('on', black);
    $('r-black').textContent = black ? '▶ 恢復畫面' : '⬛ 黑畫面';
    send({ t: 'black', on: black });
  });
  $('r-clear').addEventListener('click', () => {
    if (!slides.length || !confirm('清空所有照片和簡報？')) return;
    slides.forEach((s) => URL.revokeObjectURL(s.url));
    slides = []; current = 0;
    $('r-thumbs').innerHTML = '';
    preview.removeAttribute('src');
    send({ t: 'reset' });
    refresh();
  });

  // ── 雷射筆：按住預覽圖 ──
  let lastSent = 0;
  function laserAt(e) {
    const r = preview.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    placeLaser(laser, preview, x, y);
    const now = performance.now();
    if (now - lastSent > 33) { lastSent = now; send({ t: 'laser', x, y }); }
  }
  function laserOff() { laser.classList.remove('on'); send({ t: 'laserOff' }); }
  const wrap = $('r-preview-wrap');
  wrap.addEventListener('pointerdown', (e) => { if (!slides.length) return; wrap.setPointerCapture(e.pointerId); laserAt(e); });
  wrap.addEventListener('pointermove', (e) => { if (wrap.hasPointerCapture(e.pointerId)) laserAt(e); });
  wrap.addEventListener('pointerup', laserOff);
  wrap.addEventListener('pointercancel', laserOff);

  refresh();
}

$('go-display').addEventListener('click', startDisplay);
$('go-remote').addEventListener('click', startRemote);
if (params.get('role') === 'display') startDisplay();
if (params.get('role') === 'remote') startRemote();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
