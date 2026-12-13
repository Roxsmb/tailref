'use strict';

/* TailRef video torture / bug-hunt probe (zincir dışı).
   Gerçek Electron + gerçek ffmpeg/ffprobe. Küçük native/proxy klipleri,
   bozuk girişler, proxy kuyruğu/iptal, hızlı oturum değiştirme, undo/redo,
   kayıt-yeniden yükleme ve bellek/DOM gözlemleri içerir.

   Koşu:
     TMPDIR=/tmp/tailref-test-tmp node tests/_qa/video-torture.js
*/

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const PORT = 9466;
const APP_PORT = 5266;
const FIXTURES = path.join(os.tmpdir(), 'video-torture-fixtures');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FFMPEG = require('ffmpeg-static');
const FFPROBE = require('@ffprobe-installer/ffprobe').path;

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) pass += 1;
  else { fail += 1; failures.push(name + (detail ? ' · ' + detail : '')); }
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
}
function section(name) { console.log('\n=== ' + name + ' ==='); }

function makeClip(ext, fmt, video, audio, size = '320x240', duration = 1) {
  const file = path.join(FIXTURES, 'clip.' + ext);
  if (fs.existsSync(file)) return;
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=${duration}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`,
    '-c:v', video, '-pix_fmt', 'yuv420p', '-c:a', audio, '-shortest', '-f', fmt, file]);
}

function ensureFixtures() {
  fs.mkdirSync(FIXTURES, { recursive: true });
  makeClip('mp4', 'mp4', 'libx264', 'aac');
  makeClip('m4v', 'mp4', 'libx264', 'aac');
  makeClip('mov', 'mov', 'libx264', 'aac');
  makeClip('webm', 'webm', 'libvpx-vp9', 'libopus');
  makeClip('mkv', 'matroska', 'libvpx-vp9', 'libopus');
  makeClip('avi', 'avi', 'mpeg4', 'libmp3lame');
  makeClip('wmv', 'asf', 'wmv2', 'wmav2');
  makeClip('flv', 'flv', 'flv', 'libmp3lame');
  makeClip('mpg', 'mpeg', 'mpeg2video', 'mp2');
  makeClip('3gp', '3gp', 'h263', 'aac', '352x288');

  const big = path.join(FIXTURES, 'big.mkv');
  if (!fs.existsSync(big)) {
    execFileSync(FFMPEG, ['-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4',
      '-c:v', 'libvpx-vp9', '-deadline', 'good', '-cpu-used', '5',
      '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-shortest', big]);
  }
  const audio = path.join(FIXTURES, 'audio.mp4');
  if (!fs.existsSync(audio)) {
    execFileSync(FFMPEG, ['-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1', '-vn', '-c:a', 'aac', audio]);
  }
  fs.writeFileSync(path.join(FIXTURES, 'fake.mp4'), 'this is definitely not a video');
  fs.writeFileSync(path.join(FIXTURES, 'truncated.webm'), fs.readFileSync(path.join(FIXTURES, 'clip.webm')).subarray(0, 128));
  fs.copyFileSync(path.join(FIXTURES, 'clip.mp4'), path.join(FIXTURES, 'spoof.wmv'));
}

const send = (ws, method, params = {}, timeout = 30000) => new Promise((resolve, reject) => {
  const id = Math.floor(Math.random() * 1e6);
  let timer = null;
  const onMsg = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id !== id) return;
    if (timer) clearTimeout(timer);
    ws.removeEventListener('message', onMsg);
    if (msg.error) return reject(new Error(JSON.stringify(msg.error)));
    resolve(msg.result);
  };
  timer = setTimeout(() => {
    ws.removeEventListener('message', onMsg);
    reject(new Error(method + ' yanıt vermedi (' + timeout + ' ms)'));
  }, timeout);
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params }));
});

const evaluate = async (ws, expression, timeout = 30000) => {
  const result = await send(ws, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, timeout,
  }, timeout + 5000);
  if (result.exceptionDetails) {
    const d = result.exceptionDetails;
    throw new Error((d.exception && d.exception.description || d.text || 'eval').slice(0, 900));
  }
  return result.result.value;
};
const evalJson = async (ws, expression, timeout) => JSON.parse(await evaluate(ws, expression, timeout));

async function waitForTarget() {
  const deadline = Date.now() + 50000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page' && t.url.includes(`:${APP_PORT}`));
      if (page) return page;
    } catch { /* henüz değil */ }
    await sleep(350);
  }
  throw new Error('hata ayıklama portu açılmadı');
}

let uniqueCounter = 0;
function fileEntries(names) {
  return names.map(name => {
    const file = path.join(FIXTURES, name);
    uniqueCounter += 1;
    return {
      name,
      b64: Buffer.concat([fs.readFileSync(file), Buffer.from(`|vt-${uniqueCounter}|`)]).toString('base64'),
    };
  });
}

async function importNames(ws, names) {
  const payload = fileEntries(names);
  return evalJson(ws, `(async () => {
    const input = ${JSON.stringify(payload)};
    const decode = text => {
      const bin = atob(text);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    };
    const files = input.map(x => new File([decode(x.b64)], x.name));
    const before = state.items.length;
    let error = '';
    try { await addFiles(files, null); } catch (e) { error = String(e && e.message || e); }
    await new Promise(r => setTimeout(r, 60));
    return JSON.stringify({
      before, after: state.items.length, error,
      items: state.items.slice(before).map(it => ({
        id: it.id, kind: it.kind, videoId: it.videoId || '', pending: !!it.videoPending,
        name: it.videoName || '', w: it.videoW || 0, h: it.videoH || 0,
        duration: it.videoDuration || 0,
      })),
    });
  })()`, 120000);
}

async function activeInfo(ws) {
  return evalJson(ws, `JSON.stringify((() => {
    const a = videoState.active;
    if (!a) return { active: false, barHidden: videoBarEl.hidden };
    const v = a.video;
    const it = getItem(a.itemId);
    return {
      active: true, itemId: a.itemId, usingProxy: !!a.usingProxy,
      jobId: a.jobId || '', src: v && v.getAttribute('src') || '',
      readyState: v ? v.readyState : -1, videoWidth: v ? v.videoWidth : 0,
      paused: v ? v.paused : true, currentTime: v ? v.currentTime : 0,
      duration: v && Number.isFinite(v.duration) ? v.duration : 0,
      transient: it ? (videoState.transient.get(it.id) || null) : null,
      status: videoStatusEl ? videoStatusEl.textContent : '',
    };
  })())`);
}

async function openItem(ws, id) {
  return evaluate(ws, `(() => {
    const it = state.items.find(x => x.id === ${JSON.stringify(id)});
    if (!it) return 'missing';
    try {
      const p = videoOpenPlayer(it);
      if (p && p.catch) p.catch(e => {
        (window.__vtOpenErrors || (window.__vtOpenErrors = [])).push(String(e && e.message || e));
      });
      return 'opened';
    } catch (e) { return String(e && e.message || e); }
  })()`);
}

async function waitReady(ws, id, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await activeInfo(ws);
    if (last.active && last.itemId === id) {
      if (last.src && last.readyState >= 2 && last.videoWidth > 0) return last;
      if (last.transient && last.transient.stage === 'error') return last;
    }
    if (!last.active && last.barHidden) return last;
    await sleep(220);
  }
  return last || { timeout: true };
}

async function closePlayer(ws) {
  await evaluate(ws, 'videoCloseAllPlayers(); true');
}

async function appReady(ws, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(ws, "typeof appReady !== 'undefined' && appReady === true", 4000)) break;
    } catch { /* reload yarışı */ }
    await sleep(350);
  }
  await evaluate(ws, `(async () => {
    const w = document.getElementById('persistenceWelcome');
    if (w && !w.hidden && typeof closePersistenceWelcome === 'function') closePersistenceWelcome('auto');
    const m = document.getElementById('newCanvasModal');
    if (m && !m.hidden) {
      if (typeof newCanvasClose === 'function') newCanvasClose(); else m.hidden = true;
    }
    return true;
  })()`);
}

async function run(name, fn) {
  section(name);
  try { await fn(); }
  catch (error) {
    check(name + ' · senaryo istisnası', false, String(error && error.message || error).slice(0, 700));
  }
}

(async () => {
  ensureFixtures();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-video-torture-'));
  const env = { ...process.env,
    TailRef_USER_DATA: userData,
    TailRef_PORT: String(APP_PORT),
    TailRef_TEST_SCREEN: process.env.TailRef_TEST_SCREEN || '3',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
  const app = spawn(electron, ['.', `--remote-debugging-port=${PORT}`, '--no-sandbox'], {
    cwd: ROOT, env, stdio: 'ignore',
  });
  let ws = null;
  const pageErrors = [];
  let items = [];
  try {
    const page = await waitForTarget();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        pageErrors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      }
    });
    await send(ws, 'Runtime.enable', {});
    await send(ws, 'Page.enable', {});
    await send(ws, 'Page.bringToFront', {});
    await appReady(ws);
    await send(ws, 'Emulation.setDeviceMetricsOverride',
      { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await evaluate(ws, `(() => {
      window.__vtJobs = [];
      if (window.tailref && window.tailref.onVideoJob) {
        window.tailref.onVideoJob(p => window.__vtJobs.push({
          jobId: p && p.jobId, assetId: p && p.assetId,
          status: p && p.status, code: p && p.code || '', t: performance.now(),
        }));
      }
      window.__vtLongtasks = [];
      try {
        new PerformanceObserver(list => {
          for (const e of list.getEntries()) window.__vtLongtasks.push(e.duration);
        }).observe({ entryTypes: ['longtask'] });
      } catch { /* desteklenmiyor */ }
      return true;
    })()`);

    await run('10 gerçek container import', async () => {
      const names = ['clip.mp4', 'clip.m4v', 'clip.mov', 'clip.webm', 'clip.mkv', 'clip.avi', 'clip.wmv', 'clip.flv', 'clip.mpg', 'clip.3gp'];
      for (const name of names) {
        const result = await importNames(ws, [name]);
        const item = result.items[result.items.length - 1];
        check(`${name}: video öğesi + asset`, result.after === result.before + 1 && !!item && !!item.videoId && !item.pending,
          item ? `${item.id} · ${item.w}×${item.h} · ${item.duration.toFixed(2)}s` : JSON.stringify(result));
        if (item && item.videoId) items.push(item);
      }
      check('10 farklı video asset kimliği', new Set(items.map(x => x.videoId)).size === 10,
        `${new Set(items.map(x => x.videoId)).size}/10`);
    });

    await run('Native + proxy oynatma, seek, hız, ses, loop', async () => {
      for (const item of items) {
        const ext = item.name.split('.').pop();
        const expectProxy = !['mp4', 'm4v', 'mov', 'webm'].includes(ext);
        await openItem(ws, item.id);
        const ready = await waitReady(ws, item.id, 60000);
        check(`${ext}: decoder hazır (${expectProxy ? 'proxy' : 'native'})`,
          ready.active && ready.itemId === item.id && ready.readyState >= 2 && ready.videoWidth > 0 &&
          ready.usingProxy === expectProxy,
          JSON.stringify({ usingProxy: ready.usingProxy, readyState: ready.readyState,
            transient: ready.transient, status: ready.status }));
        if (!(ready.active && ready.readyState >= 2)) { await closePlayer(ws); continue; }
        await evaluate(ws, `(async () => {
          const v = videoState.active && videoState.active.video;
          if (v && v.paused) {
            try { await v.play(); } catch { /* autoplay engeli state'te görünür */ }
          }
          return true;
        })()`);
        await sleep(420);
        const playing = await activeInfo(ws);
        check(`${ext}: oynatma ilerliyor`, playing.currentTime > 0 && !playing.paused,
          `t=${playing.currentTime.toFixed(2)} paused=${playing.paused}`);
        await evaluate(ws, 'videoState.active && videoState.active.video && videoState.active.video.pause(); true');
        await evaluate(ws, `(async () => {
          const item = getItem(${JSON.stringify(item.id)});
          const speed = document.getElementById('videoSpeed');
          speed.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
          speed.value = '2'; speed.dispatchEvent(new Event('change', { bubbles: true }));
          const volume = document.getElementById('videoVolume');
          volume.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
          volume.value = '35'; volume.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('videoMute').click();
          document.getElementById('videoLoop').click();
          document.getElementById('videoNextFrame').click();
          document.getElementById('videoPrevFrame').click();
          document.getElementById('videoZoomIn').click();
          document.getElementById('videoZoomIn').click();
          return true;
        })()`);
        const configured = await evalJson(ws, `JSON.stringify((() => {
          const it = getItem(${JSON.stringify(item.id)});
          return { rate: it.playbackRate, volume: it.volume, muted: it.muted,
            loop: it.loop, zoom: it.videoZoom };
        })())`);
        check(`${ext}: hız/ses/mute/loop/zoom state`, configured.rate === 2 &&
          Math.abs(configured.volume - 0.35) < 1e-6 && configured.muted === true &&
          configured.loop === true && configured.zoom > 1.4,
          JSON.stringify(configured));
        await evaluate(ws, `(async () => {
          const it = getItem(${JSON.stringify(item.id)});
          const media = elMap.get(it.id).querySelector('.videoMedia');
          const r = media.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const fire = (target, type, px, py) => target.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, pointerId: 77, pointerType: 'pen',
            clientX: px, clientY: py, button: 0, buttons: type === 'pointerup' ? 0 : 1,
          }));
          fire(media, 'pointerdown', x, y);
          fire(window, 'pointermove', x + 36, y + 18);
          fire(window, 'pointerup', x + 36, y + 18);
          return true;
        })()`);
        const panned = await evalJson(ws, `JSON.stringify((() => {
          const it = getItem(${JSON.stringify(item.id)});
          return { x: it.videoPanX, y: it.videoPanY };
        })())`);
        check(`${ext}: zoom sonrası pan`, panned.x !== 0 || panned.y !== 0, JSON.stringify(panned));
        await evaluate(ws, `document.getElementById('videoZoomReset').click(); true`);
        const reset = await evalJson(ws, `JSON.stringify((() => {
          const it = getItem(${JSON.stringify(item.id)});
          return { zoom: it.videoZoom, x: it.videoPanX, y: it.videoPanY };
        })())`);
        check(`${ext}: fit zoom + pan reset`, reset.zoom === 1 && reset.x === 0 && reset.y === 0,
          JSON.stringify(reset));
        await closePlayer(ws);
      }
    });

    await run('Hızlı aç/kapat ve oturum yarışı', async () => {
      for (let round = 0; round < 4; round += 1) {
        for (const item of items) {
          await openItem(ws, item.id);
          await sleep(45);
        }
        await closePlayer(ws);
        const clean = await evalJson(ws, `JSON.stringify({
          active: !!videoState.active,
          srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
          barHidden: videoBarEl.hidden,
        })`);
        check(`tur ${round + 1}: active/src/bar temiz`, clean.active === false && clean.srcs === 0 && clean.barHidden === true,
          JSON.stringify(clean));
      }
      const openErrors = await evaluate(ws, 'JSON.stringify(window.__vtOpenErrors || [])');
      check('oturum yarışında yakalanmamış open hatası yok', openErrors === '[]', openErrors);
    });

    await run('Çoklu video oturumu: eşzamanlı oynatma + odak', async () => {
      const trio = items.slice(0, 3);
      for (const item of trio) {
        await openItem(ws, item.id);
        const ready = await waitReady(ws, item.id, 60000);
        check(`çoklu ${item.name}: decoder hazır`, ready.active && ready.itemId === item.id &&
          ready.readyState >= 2 && ready.videoWidth > 0, JSON.stringify(ready));
      }
      await evaluate(ws, `(async () => {
        for (const session of videoState.sessions.values()) {
          session.video.loop = false;
          session.video.currentTime = 0;
          try { await session.video.play(); } catch { /* autoplay engeli zamanla ölçülür */ }
        }
        return true;
      })()`);
      await sleep(120);
      const t0 = await evalJson(ws, `JSON.stringify([...videoState.sessions.values()].map(s => ({
        id: s.itemId, t: s.video.currentTime, paused: s.video.paused,
        src: !!s.video.getAttribute('src'),
      })))`);
      await sleep(500);
      const t1 = await evalJson(ws, `JSON.stringify({
        sessions: videoState.sessions.size,
        active: videoState.active && videoState.active.itemId,
        srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
        times: [...videoState.sessions.values()].map(s => ({ id: s.itemId, t: s.video.currentTime, paused: s.video.paused })),
      })`);
      const advanced = t1.times.filter((row, i) => row.t > (t0[i] ? t0[i].t : 0) + 0.05).length;
      check('üç ayrı decoder aynı anda açık', t1.sessions === 3 && t1.srcs >= 3 &&
        t0.every(row => row.src), JSON.stringify({ sessions: t1.sessions, srcs: t1.srcs }));
      check('birden çok video aynı anda ilerliyor', advanced >= 2,
        JSON.stringify({ advanced, before: t0, after: t1.times }));
      check('bar son açılan videoyu izler', t1.active === trio[2].id,
        `${t1.active} · beklenen ${trio[2].id}`);
      await evaluate(ws, `(async () => {
        for (const session of videoState.sessions.values()) {
          session.video.loop = true;
          session.video.currentTime = 0;
          try { await session.video.play(); } catch { /* autoplay engeli */ }
        }
        videoClosePlayer();
        return true;
      })()`);
      await sleep(120);
      const afterClose = await evalJson(ws, `JSON.stringify({
        sessions: videoState.sessions.size,
        active: videoState.active && videoState.active.itemId,
        srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
        playing: [...videoState.sessions.values()].filter(s => !s.video.paused).length,
      })`);
      check('odaklı oynatıcı kapanınca diğerleri sürer', afterClose.sessions === 2 &&
        afterClose.active === trio[1].id && afterClose.srcs >= 2 && afterClose.playing >= 1,
        JSON.stringify(afterClose));
      await closePlayer(ws);
      const clean = await evalJson(ws, `JSON.stringify({
        sessions: videoState.sessions.size, active: !!videoState.active,
        srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
      })`);
      check('çoklu oturum kapanışı temiz', clean.sessions === 0 && clean.active === false && clean.srcs === 0,
        JSON.stringify(clean));
    });

    await run('Decoder LRU sınırı: yedinci video en eskisini kapatır', async () => {
      const batch = [];
      for (let i = 0; i < 7; i += 1) {
        const result = await importNames(ws, ['clip.mp4']);
        const item = result.items[result.items.length - 1];
        if (item) batch.push(item);
      }
      check('LRU için yedi ayrı video hazır', batch.length === 7, String(batch.length));
      for (const item of batch) {
        await openItem(ws, item.id);
        await waitReady(ws, item.id, 45000);
      }
      const cap = await evalJson(ws, `JSON.stringify({
        sessions: videoState.sessions.size,
        ids: [...videoState.sessions.keys()],
        active: videoState.active && videoState.active.itemId,
        firstSrc: (() => {
          const el = elMap.get(${JSON.stringify(batch[0].id)});
          const v = el && el.querySelector('.videoEl');
          return v ? !!v.getAttribute('src') : false;
        })(),
        srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
      })`);
      check('en fazla altı decoder açık kalır', cap.sessions === 6 && cap.srcs === 6,
        JSON.stringify(cap));
      check('LRU en eski odaklanan videoyu tahliye eder',
        !cap.ids.includes(batch[0].id) && cap.active === batch[6].id && cap.firstSrc === false,
        JSON.stringify(cap));
      await closePlayer(ws);
      await evaluate(ws, `(async () => {
        removeItems(${JSON.stringify(batch.map(item => item.id))}, true, { toTrash: false });
        return true;
      })()`);
    });

    await run('Proxy kuyruğu (üst sınır 2) + iptal + tmp temizliği', async () => {
      const bigItems = [];
      for (let i = 0; i < 5; i += 1) {
        const result = await importNames(ws, ['big.mkv']);
        const item = result.items[result.items.length - 1];
        if (item && item.videoId) bigItems.push(item);
      }
      check('5 büyük MKV import', bigItems.length === 5, `${bigItems.length}/5`);
      await evaluate(ws, `(async () => {
        window.__vtJobs.length = 0;
        const ids = ${JSON.stringify(bigItems.map(x => x.videoId))};
        await Promise.all(ids.map(id => window.tailref.videoRequestProxy(id)));
        return true;
      })()`);
      await sleep(250);
      await evaluate(ws, `(async () => {
        const it = getItem(${JSON.stringify(bigItems[0].id)});
        videoOpenPlayer(it);
        return true;
      })()`);
      await sleep(250);
      await evaluate(ws, 'videoCancelPreparation(); true');
      const cancelState = await activeInfo(ws);
      check('hazırlık iptali UI state', !!(cancelState.transient && cancelState.transient.code === 'video-error-cancelled'),
        JSON.stringify(cancelState.transient));
      await closePlayer(ws);
      const deadline = Date.now() + 90000;
      let jobs = [];
      for (;;) {
        jobs = await evalJson(ws, 'JSON.stringify(window.__vtJobs)');
        const terminal = jobs.filter(j => ['done', 'error', 'cancelled'].includes(j.status)).length;
        const started = new Set(jobs.filter(j => j.status === 'running').map(j => j.jobId)).size;
        if ((terminal >= 5 && started >= 5) || Date.now() > deadline) break;
        await sleep(300);
      }
      const running = new Set(jobs.filter(j => j.status === 'running').map(j => j.jobId));
      const terminalIds = new Set(jobs.filter(j => ['done', 'error', 'cancelled'].includes(j.status)).map(j => j.jobId));
      const points = [];
      for (const id of running) {
        const start = jobs.find(j => j.jobId === id && j.status === 'running');
        const end = jobs.find(j => j.jobId === id && ['done', 'error', 'cancelled'].includes(j.status));
        points.push({ t: start.t, delta: 1 });
        if (end) points.push({ t: end.t, delta: -1 });
      }
      points.sort((a, b) => a.t - b.t || a.delta - b.delta);
      let activeNow = 0;
      let maxActive = 0;
      for (const point of points) {
        activeNow += point.delta;
        maxActive = Math.max(maxActive, activeNow);
      }
      const concurrent = jobs.filter(j => j.status === 'running' && ![...terminalIds].includes(j.jobId)).length;
      check('proxy işleri terminal duruma geldi', terminalIds.size >= 5,
        `terminal=${terminalIds.size} · running=${running.size}`);
      check('proxy kuyruğu 2 işi aşmadı', maxActive <= 2 && concurrent <= 2,
        `maxActive=${maxActive} · activeNow=${concurrent} · sample=${jobs.slice(-8).map(j => j.status).join(',')}`);
      check('iptal dışında proxy hatası yok', jobs.filter(j => j.status === 'error').length === 0,
        jobs.filter(j => j.status === 'error').map(j => j.code).join(','));
      await sleep(700);
      const tmp = path.join(userData, 'Media', 'tmp');
      const partials = fs.existsSync(tmp) ? fs.readdirSync(tmp) : [];
      check('yarım proxy dosyası kalmadı', partials.length === 0, partials.join(','));
    });

    await run('24 benzersiz video + toplu undo/redo + DOM/heap', async () => {
      const beforeHeap = await evaluate(ws, 'performance.memory ? performance.memory.usedJSHeapSize : 0');
      const names = [];
      for (let i = 0; i < 24; i += 1) names.push(i % 2 ? 'clip.mkv' : 'clip.mp4');
      const result = await importNames(ws, names);
      const added = result.items.filter(x => x.kind === 'video' && x.videoId);
      check('24 video import tamam', added.length === 24 && result.after === result.before + 24,
        `${added.length} · before=${result.before} after=${result.after} · ${result.error}`);
      const dom = await evalJson(ws, `JSON.stringify({
        items: state.items.length,
        domItems: document.querySelectorAll('#stage .item').length,
        videoEls: document.querySelectorAll('.videoEl').length,
        pending: state.items.filter(x => x.videoPending).length,
        imports: videoState.imports.size,
      })`);
      check('DOM/videoElement/pending tutarlı', dom.domItems === dom.items && dom.videoEls === 24 + items.length + 5 &&
        dom.pending === 0 && dom.imports === 0, JSON.stringify(dom));
      await evaluate(ws, `(async () => {
        const ids = state.items.filter(x => x.kind === 'video').map(x => x.id);
        selection = new Set(ids); selectionOrder = ids.slice(); syncSelection();
        duplicateSelection();
        return true;
      })()`);
      const dup = await evaluate(ws, 'state.items.filter(x => x.kind === "video").length');
      check('toplu çoğaltma video sayısını ikiye kattı', dup === (24 + items.length + 5) * 2, String(dup));
      await evaluate(ws, 'undo(); true');
      const afterUndo = await evaluate(ws, 'state.items.filter(x => x.kind === "video").length');
      await evaluate(ws, 'redo(); true');
      const afterRedo = await evaluate(ws, 'state.items.filter(x => x.kind === "video").length');
      check('duplicate undo/redo video sayısı', afterUndo === 24 + items.length + 5 && afterRedo === dup,
        `${afterUndo} → ${afterRedo}`);
      await evaluate(ws, `(async () => {
        const ids = state.items.filter(x => x.kind === 'video').map(x => x.id);
        removeItems(ids, true, { toTrash: false });
        return true;
      })()`);
      await sleep(600); /* item-leaving animasyonunun DOM'dan çıkması */
      check('toplu silme sonrası video DOM boş', (await evaluate(ws, 'document.querySelectorAll(".videoEl").length')) === 0);
      await evaluate(ws, 'undo(); true');
      const restored = await evaluate(ws, 'state.items.filter(x => x.kind === "video").length');
      check('toplu silme undo tüm videoları geri getirdi', restored === dup, String(restored));
      const afterHeap = await evaluate(ws, 'performance.memory ? performance.memory.usedJSHeapSize : 0');
      const growth = beforeHeap ? (afterHeap - beforeHeap) / 1048576 : 0;
      check('heap artışı makul (< 256 MiB)', !beforeHeap || growth < 256,
        `${(beforeHeap / 1048576).toFixed(1)} → ${(afterHeap / 1048576).toFixed(1)} MiB (+${growth.toFixed(1)})`);
    });

    await run('Bozuk/sahte/yanlış uzantılı girişler', async () => {
      const before = await evaluate(ws, 'state.items.length');
      for (const name of ['fake.mp4', 'audio.mp4', 'truncated.webm']) {
        const result = await importNames(ws, [name]);
        check(`${name}: reddedildi, placeholder yok`, result.after === before && result.items.length === 0,
          JSON.stringify({ before: result.before, after: result.after, error: result.error }));
      }
      const spoof = await importNames(ws, ['spoof.wmv']);
      const spoofItem = spoof.items[spoof.items.length - 1];
      check('içerik MP4 ise .wmv adı magic-byteı değiştirmez', !!spoofItem && !!spoofItem.videoId,
        spoofItem ? spoofItem.videoId : JSON.stringify(spoof));
      /* Windows requires a drive-letter absolute path; a rooted POSIX-style
         path is correctly rejected as video-error-path. Use a path that is
         absolute on the host so the test exercises SOURCE_MISSING. */
      const missingPath = process.platform === 'win32'
        ? 'C:\\definitely\\not\\here\\video.mp4'
        : '/definitely/not/here/video.mp4';
      const missing = await evalJson(ws, `(async () => {
        const r = await window.tailref.videoImportPath(${JSON.stringify(missingPath)});
        return JSON.stringify(r);
      })()`);
      check('olmayan path güvenli hata kodu', missing.ok === false && missing.code === 'video-error-source-missing' &&
        !JSON.stringify(missing).includes('definitely'), JSON.stringify(missing));
      const leftovers = await evalJson(ws, `JSON.stringify({
        imports: videoState.imports.size,
        pending: state.items.filter(x => x.videoPending).length,
      })`);
      check('başarısız importlarda token/placeholder kalmadı', leftovers.imports === 0 && leftovers.pending === 0,
        JSON.stringify(leftovers));
    });

    await run('Yarış: import undo/redo + oynatırken silme/çoğaltma + pano değiştirme', async () => {
      const payload = fileEntries(['big.mkv']);
      const raceId = await evaluate(ws, `(async () => {
        const input = ${JSON.stringify(payload)};
        const bin = atob(input[0].b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        window.__vtRacePromise = addFiles([new File([bytes], 'race.mkv')], null);
        await new Promise(r => setTimeout(r, 60));
        const pending = [...state.items].reverse().find(x => x.kind === 'video' && x.videoPending);
        if (!pending) return '';
        const id = pending.id;
        /* addVideoFiles kendi pushUndo kaydını açar: undo placeholder'ı
           kaldırır, redo geri getirir. removeItems eklemek bunu silme
           işleminin redo'suna çevirir ve öğeyi doğal olarak yok eder. */
        undo();
        redo();
        return id;
      })()`, 45000);
      check('import yarışı için placeholder oluştu', !!raceId);
      await sleep(2200);
      const race = await evalJson(ws, `JSON.stringify((() => {
        const it = getItem(${JSON.stringify(raceId)});
        return {
          exists: !!it, videoId: it && it.videoId || '', pending: it && !!it.videoPending,
          imports: videoState.imports.size, results: videoState.importResults.size,
          resultHeld: videoState.importResults.has(${JSON.stringify(raceId)}),
        };
      })())`);
      check('silme/undo/redo sonrası import asset ile tamamlanır', race.exists && !!race.videoId && !race.pending &&
        race.imports === 0 && race.resultHeld === false, JSON.stringify(race));

      const target = items[1];
      await openItem(ws, target.id);
      const targetReady = await waitReady(ws, target.id, 45000);
      check('oynatırken çoğaltma için decoder hazır', targetReady.readyState >= 2);
      await evaluate(ws, `(async () => {
        selection = new Set([${JSON.stringify(target.id)}]); selectionOrder = [${JSON.stringify(target.id)}];
        syncSelection(); duplicateSelection(); return true;
      })()`);
      const dupState = await evalJson(ws, `JSON.stringify((() => {
        const selected = [...selection].map(id => getItem(id)).filter(Boolean);
        return { active: !!videoState.active, activeId: videoState.active && videoState.active.itemId,
          selected: selected.map(x => ({ id: x.id, videoId: x.videoId })) };
      })())`);
      /* Playback is deliberately independent from the selection: duplicating
         an item must not stop the reference video the user is watching. */
      check('oynatırken duplicate yeni seçim + eski player devam eder',
        dupState.active === true && dupState.activeId === target.id &&
        dupState.selected.length === 1 && dupState.selected[0].id !== target.id && dupState.selected[0].videoId === target.videoId,
        JSON.stringify(dupState));
      const cloneId = dupState.selected[0] && dupState.selected[0].id;
      if (cloneId) {
        await openItem(ws, cloneId);
        await waitReady(ws, cloneId, 45000);
        await evaluate(ws, `(async () => {
          const ids = [${JSON.stringify(cloneId)}];
          removeItems(ids, true, { toTrash: false });
          return true;
        })()`);
        const removed = await evalJson(ws, `JSON.stringify({
          active: !!videoState.active,
          activeId: videoState.active && videoState.active.itemId,
          srcs: [...document.querySelectorAll('.videoEl')].filter(v => !!v.getAttribute('src')).length,
          barHidden: videoBarEl.hidden,
        })`);
        check('oynanan kopya silinince yalnız o decoder kapanır',
          removed.active === true && removed.activeId === target.id &&
          removed.srcs === 1 && removed.barHidden === false, JSON.stringify(removed));
        await evaluate(ws, 'undo(); true');
        check('silme undo kopyayı geri getirir', !!(await evaluate(ws, `!!getItem(${JSON.stringify(cloneId)})`)));
      }

      const bigResult = await importNames(ws, ['big.mkv']);
      const bigItem = bigResult.items[bigResult.items.length - 1];
      const firstProject = await evaluate(ws, 'window.__tailrefWorkspace.activeId');
      await openItem(ws, bigItem.id);
      await sleep(180);
      await evaluate(ws, `(async () => {
        window.__vtOtherProject = await window.__tailrefWorkspace.createProject();
        return true;
      })()`, 45000);
      const switched = await evalJson(ws, `JSON.stringify({
        active: !!videoState.active,
        project: window.__tailrefWorkspace.activeId,
        videos: state.items.filter(x => x.kind === 'video').length,
      })`);
      check('proxy sırasında yeni pano: player kapanır + öğe taşınmaz', switched.active === false &&
        switched.project !== firstProject && switched.videos === 0, JSON.stringify(switched));
      await evaluate(ws, `(async () => {
        await window.__tailrefWorkspace.switchTo(${JSON.stringify(firstProject)});
        return true;
      })()`, 45000);
      check('eski panoya dönünce video öğesi durur', !!(await evaluate(ws, `!!getItem(${JSON.stringify(bigItem.id)})`)));
      await openItem(ws, bigItem.id);
      const backReady = await waitReady(ws, bigItem.id, 60000);
      check('pano değişimi sonrası proxy yeniden hazırlanır/oynar', backReady.readyState >= 2 && backReady.usingProxy === true,
        JSON.stringify({ readyState: backReady.readyState, usingProxy: backReady.usingProxy, transient: backReady.transient }));
      await closePlayer(ws);
    });

    await run('Range + poster no-store + relink', async () => {
      const target = items[0];
      await openItem(ws, target.id);
      const ready = await waitReady(ws, target.id, 45000);
      check('Range için native decoder hazır', ready.readyState >= 2 && !!ready.src);
      const range = await evalJson(ws, `(async () => {
        const src = videoState.active.video.getAttribute('src');
        const response = await fetch(src, { headers: { Range: 'bytes=0-127' } });
        const body = await response.arrayBuffer();
        return JSON.stringify({ status: response.status,
          range: response.headers.get('content-range'), bytes: body.byteLength });
      })()`);
      check('source Range seek 206 + 128 bayt', range.status === 206 && range.bytes === 128 && /bytes 0-127\//.test(range.range || ''),
        JSON.stringify(range));
      await evaluate(ws, `(async () => {
        videoState.active.video.currentTime = Math.min(0.3, videoState.active.video.duration || 0.3);
        await videoUseCurrentFrameAsPoster();
        return true;
      })()`, 45000);
      const poster = await evalJson(ws, `(async () => {
        const it = getItem(${JSON.stringify(target.id)});
        const url = videoPosterUrl(it);
        const response = await fetch(url, { cache: 'no-store' });
        return JSON.stringify({ bust: videoState.posterBust.has(it.videoId),
          status: response.status, cache: response.headers.get('cache-control'),
          type: response.headers.get('content-type') });
      })()`, 45000);
      check('mevcut kare poster olur + poster no-store', poster.bust === true && poster.status === 200 &&
        /no-store/.test(poster.cache || '') && /image\//.test(poster.type || ''), JSON.stringify(poster));
      const capture = await evalJson(ws, `(async () => {
        const before = new Set(state.items.map(x => x.id));
        const source = getItem(${JSON.stringify(target.id)});
        const active = videoState.active;
        const v = active && active.video;
        const statusBefore = document.getElementById('videoStatus').textContent;
        await videoAddCurrentFrameToBoard();
        await new Promise(r => setTimeout(r, 150));
        const added = state.items.find(x => !before.has(x.id));
        const el = added && elMap.get(added.id);
        const r = el && el.getBoundingClientRect();
        const bar = document.getElementById('itemBar');
        const br = bar && !bar.hidden && bar.dataset.detached !== '1'
          ? bar.getBoundingClientRect() : null;
        const sr = stage.getBoundingClientRect();
        return JSON.stringify({ sourceRight: source.x + source.w,
          added:!!added, id: added && added.id, kind: added && added.kind,
          x: added && added.x, y: added && added.y, w: added && added.w,
          centroid: added && (added.y + added.h / 2),
          sourceCentroid: source.y + source.h / 2, imageId: added && added.imageId,
          inStage: !!r && r.left >= sr.left - 1 && r.right <= sr.right + 1 &&
            r.top >= sr.top - 1 && r.bottom <= sr.bottom + 1,
          clearOfPanel: !!r && (!br || r.right <= br.left + 1),
          active: !!active, sessionOk: !!(active && videoState.sessions.get(active.itemId) === active),
          readyState: v && v.readyState, videoWidth: v && v.videoWidth,
          paused: v && v.paused, currentTime: v && v.currentTime,
          src: v && v.getAttribute('src'), statusBefore,
          statusAfter: document.getElementById('videoStatus').textContent });
      })()`, 30000);
      check('geçerli kare panoya PNG görsel olarak eklenir', capture.added === true &&
        capture.kind === 'image' && !!capture.imageId, JSON.stringify(capture));
      check('kare görseli videonun sağına hizalanır', capture.x >= capture.sourceRight &&
        Math.abs(capture.centroid - capture.sourceCentroid) < 1.5, JSON.stringify(capture));
      check('kare görseli görünür alana kaydırılır', capture.inStage === true &&
        capture.clearOfPanel === true, JSON.stringify(capture));
      if (capture.id) {
        await evaluate(ws, `removeItems([${JSON.stringify(capture.id)}], true, { toTrash: false }); true`);
      }
      await closePlayer(ws);
      const relinkPayload = fileEntries(['clip.mp4']);
      const relinked = await evalJson(ws, `(async () => {
        const input = ${JSON.stringify(relinkPayload)};
        const bin = atob(input[0].b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const it = getItem(${JSON.stringify(target.id)});
        const oldId = it.videoId;
        it.videoId = '';
        videoState.active = null;
        const ok = await videoRelink(it, new File([bytes], 'relink.mp4'));
        return JSON.stringify({ ok, oldId, newId: it.videoId, pending: !!it.videoPending });
      })()`, 60000);
      check('kaynağı kopan video relink ile yeni asset alır', relinked.ok === true && !!relinked.newId && !relinked.pending,
        JSON.stringify(relinked));
      await openItem(ws, target.id);
      const relinkReady = await waitReady(ws, target.id, 45000);
      check('relink sonrası native oynatma', relinkReady.readyState >= 2 && relinkReady.usingProxy === false,
        JSON.stringify({ readyState: relinkReady.readyState, usingProxy: relinkReady.usingProxy }));
      await closePlayer(ws);
    });

    await run('UX: rozet + seek önizleme + retry + toplu özet', async () => {
      const target = items[0];
      const closedHint = await evaluate(ws, `elMap.get(${JSON.stringify(target.id)}).querySelector('.videoMedia .videoHint').textContent`);
      check('kapalıyken çift-tık ipucu', closedHint.includes('Double-click a video'), closedHint);
      await openItem(ws, target.id);
      const ready = await waitReady(ws, target.id, 45000);
      check('UX decoder hazır', ready.readyState >= 2);
      const ui = await evalJson(ws, `JSON.stringify((() => {
        const media = elMap.get(${JSON.stringify(target.id)}).querySelector('.videoMedia');
        return {
          badge: media.querySelector('.videoBadge')?.textContent || '',
          hint: media.querySelector('.videoHint')?.textContent || '',
        };
      })())`);
      check('kart rozeti süre + format gösterir', /MP4/.test(ui.badge) && ui.badge.includes(':'), ui.badge);
      check('açıkken kapatma ipucu', ui.hint.includes('Close player') && ui.hint.includes('Esc'), ui.hint);
      await evaluate(ws, `(async () => {
        const seek = document.getElementById('videoSeek');
        const rect = seek.getBoundingClientRect();
        seek.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, clientX: rect.left + rect.width * 0.5, clientY: rect.top + 4,
        }));
        return true;
      })()`);
      const seekHint = await evalJson(ws, `JSON.stringify((() => {
        const el = document.querySelector('.videoSeekHint');
        return { hidden: el ? el.hidden : true, text: el ? el.textContent : '' };
      })())`);
      check('seek hover zaman baloncuğu', seekHint.hidden === false && seekHint.text.includes('/'), JSON.stringify(seekHint));
      await evaluate(ws, `document.getElementById('videoSeek').dispatchEvent(new PointerEvent('pointerleave', { bubbles: true })); true`);
      check('seek baloncuğu kapanır', (await evaluate(ws, 'document.querySelector(".videoSeekHint").hidden')) === true);

      await evaluate(ws, `(async () => {
        const it = getItem(${JSON.stringify(target.id)});
        videoSetTransient(it, 'error', { code: 'video-error-transcode' });
        videoUpdateBar(it);
        return true;
      })()`);
      check('hata durumunda Tekrar dene görünür', (await evaluate(ws, 'document.getElementById("videoRetryPrep").hidden')) === false);
      await evaluate(ws, 'document.getElementById("videoRetryPrep").click(); true');
      const retryReady = await waitReady(ws, target.id, 45000);
      check('Tekrar dene oynatıcıyı yeniden açar', retryReady.readyState >= 2 && !retryReady.transient,
        JSON.stringify({ readyState: retryReady.readyState, transient: retryReady.transient }));

      const panelFit = await evalJson(ws, `(async () => {
        const it = getItem(${JSON.stringify(target.id)});
        window.__vtPanelRestore = { x: it.x, y: it.y, w: it.w, h: it.h };
        it.w = 240; it.h = 180;
        it.x = (10 - state.view.x) / state.view.scale;
        it.y = (210 - state.view.y) / state.view.scale;
        syncAll();
        videoFocusSession(videoState.sessions.get(it.id));
        videoBarShow();
        if (document.getElementById('videoMore').hidden) {
          document.getElementById('videoMoreBtn').click();
        }
        await new Promise(r => setTimeout(r, 140));
        const more = document.getElementById('videoMore');
        const bar = document.getElementById('videoBar');
        const dock = document.getElementById('barDock') || document.getElementById('bar');
        const p = more.getBoundingClientRect();
        const d = dock.getBoundingClientRect();
        return JSON.stringify({
          below: bar.classList.contains('is-more-below'),
          left: bar.classList.contains('is-more-left'),
          panel: { top: p.top, bottom: p.bottom, left: p.left, right: p.right },
          dock: { top: d.top, bottom: d.bottom, left: d.left, right: d.right },
          viewport: { width: innerWidth, height: innerHeight },
        });
      })()`);
      check('dar video ayarları paneli araç çubuğunun altında kalır',
        panelFit.left === true && panelFit.below === true &&
        panelFit.panel.top >= panelFit.dock.bottom - 1 &&
        panelFit.panel.left >= 0 && panelFit.panel.right <= panelFit.viewport.width &&
        panelFit.panel.bottom <= panelFit.viewport.height,
        JSON.stringify(panelFit));
      await evaluate(ws, `(() => {
        videoSetMoreOpen(false);
        const it = getItem(${JSON.stringify(target.id)});
        const restore = window.__vtPanelRestore;
        if (it && restore) {
          it.x = restore.x; it.y = restore.y;
          it.w = restore.w; it.h = restore.h;
          syncAll();
        }
        delete window.__vtPanelRestore;
        return true;
      })()`);

      await closePlayer(ws);

      await evaluate(ws, `(() => {
        window.__vtToasts = [];
        const original = window.toast;
        window.toast = (message, ms) => {
          window.__vtToasts.push(String(message));
          return original(message, ms);
        };
        return true;
      })()`);
      const batch = await importNames(ws, ['clip.mp4', 'clip.webm']);
      const batchIds = batch.items.map(x => x.id);
      const toasts = await evaluate(ws, 'JSON.stringify(window.__vtToasts)');
      check('toplu import tek özet gösterir', toasts.includes('2 videos added') && !toasts.includes('3 videos added'), toasts);
      await evaluate(ws, `(async () => {
        removeItems(${JSON.stringify(batchIds)}, true, { toTrash: false });
        return true;
      })()`);
    });

    await run('Kalıcılık + reload + export + eski pano sanitizasyonu', async () => {
      const target = items[0];
      await evaluate(ws, `(async () => {
        const it = getItem(${JSON.stringify(target.id)});
        if (!it) return 'missing';
        it.videoZoom = 2.5; it.videoPanX = 0.2; it.videoPanY = -0.1;
        it.playbackRate = 2; it.volume = 0.35; it.muted = true; it.loop = true;
        syncAll(); await flushSave();
        return 'saved';
      })()`);
      await send(ws, 'Page.reload', { ignoreCache: true });
      await sleep(1200);
      await appReady(ws);
      await evaluate(ws, `(() => {
        window.__vtLongtasks = [];
        try {
          new PerformanceObserver(list => {
            for (const e of list.getEntries()) window.__vtLongtasks.push(e.duration);
          }).observe({ entryTypes: ['longtask'] });
        } catch { /* desteklenmiyor */ }
        return true;
      })()`);
      const persisted = await evalJson(ws, `JSON.stringify((() => {
        const it = getItem(${JSON.stringify(target.id)});
        return it ? {
          zoom: it.videoZoom, x: it.videoPanX, y: it.videoPanY,
          rate: it.playbackRate, volume: it.volume, muted: it.muted, loop: it.loop,
          currentTime: it.currentTime,
        } : null;
      })())`);
      check('oynatıcı ayarları reload sonrası kalıcı', !!persisted && persisted.zoom === 2.5 &&
        persisted.x === 0.2 && persisted.y === -0.1 && persisted.rate === 2 &&
        Math.abs(persisted.volume - 0.35) < 1e-6 && persisted.muted === true && persisted.loop === true,
        JSON.stringify(persisted));
      check('playback position kalıcı değil + active yok', !!persisted && persisted.currentTime === undefined &&
        (await evaluate(ws, '!!videoState.active')) === false);
      const exported = await evalJson(ws, `(async () => {
        const result = await renderExportCore({ scope: 'all', finalW: 640, finalH: 480,
          pad: 0, bg: 'transparent', includeInk: true });
        const payload = await buildTailPayload();
        const raw = JSON.stringify(payload);
        return JSON.stringify({
          exportOk: !!(result && result.canvas && result.canvas.width > 0),
          videos: payload.state.items.filter(x => x.kind === 'video').length,
          rawPath: raw.includes('/home/') || raw.includes('tailref-video-torture') ||
            raw.includes('Media/') || raw.includes('Media\\\\'),
        });
      })()`, 60000);
      check('video export canvas üretir', exported.exportOk === true);
      check('tail payload video içerir ama ham path içermez', exported.videos > 0 && exported.rawPath === false,
        JSON.stringify(exported));
      const legacy = await evalJson(ws, `JSON.stringify((() => {
        const rows = [{ id: 'legacy', kind: 'video', videoId: '', videoPending: true },
          { id: 'legacy2', kind: 'video', videoId: 'abc', videoZoom: 99,
            videoPanX: 4, videoPanY: -4, playbackRate: 9, volume: 4, muted: 'yes', loop: 1 }];
        videoSanitizeBoardItems(rows, { dropPending: true });
        return rows;
      })())`);
      check('eski/bozuk video kaydı güvenli varsayılanlara çekilir',
        legacy.length === 1 && legacy[0].videoZoom === 8 && legacy[0].videoPanX === 1 &&
        legacy[0].videoPanY === -1 && legacy[0].playbackRate === 1 && legacy[0].volume === 1 &&
        legacy[0].muted === false && legacy[0].loop === false,
        JSON.stringify(legacy));
    });

    await run('Uzun görev + son temizlik', async () => {
      const stats = await evalJson(ws, `JSON.stringify((() => {
        const tasks = window.__vtLongtasks || [];
        return {
        longMax: tasks.length ? Math.max(...tasks) : 0,
        longOver500: tasks.filter(x => x > 500).length,
        longCount: tasks.length,
        items: state.items.length,
        domVideos: document.querySelectorAll('.videoEl').length,
        active: !!videoState.active,
        };
      })())`);
      check('renderer uzun görev < 1000 ms', stats.longMax < 1000,
        `max=${stats.longMax.toFixed(1)}ms · >500ms=${stats.longOver500}/${stats.longCount}`);
      await closePlayer(ws);
      await evaluate(ws, `(async () => {
        const ids = state.items.filter(x => x.kind === 'video').map(x => x.id);
        removeItems(ids, false, { toTrash: false });
        videoClosePlayer();
        return true;
      })()`);
      await sleep(650); /* item-leaving animasyonunun bitmesi */
      const final = await evalJson(ws, `JSON.stringify({
        active: !!videoState.active,
        videos: document.querySelectorAll('.videoEl').length,
        imports: videoState.imports.size,
        pending: state.items.filter(x => x.videoPending).length,
      })`);
      check('son durum temiz', final.active === false && final.videos === 0 && final.imports === 0 && final.pending === 0,
        JSON.stringify(final));
      check('sayfada yakalanmamış hata yok', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    });
  } catch (error) {
    check('torture ana akış', false, String(error && error.stack || error).slice(0, 1200));
  } finally {
    try { if (ws) ws.close(); } catch { /* sessiz */ }
    try { app.kill(); } catch { /* sessiz */ }
    await sleep(400);
    try { process.kill(app.pid); } catch { /* zaten kapandı */ }
  }

  console.log(`\nVIDEO-TORTURE: ${pass} geçti · ${fail} kırmızı`);
  if (failures.length) {
    console.log('KIRMIZILAR:');
    for (const failure of failures) console.log(' - ' + failure);
  }
  process.exit(fail ? 1 : 0);
})();
