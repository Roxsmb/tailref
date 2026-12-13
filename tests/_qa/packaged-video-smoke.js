'use strict';

/* Paketli uygulamada video proxy/poster smoke testi (zincir dışı QA).
   ---------------------------------------------------------------
   Neden: `verify-package.js` ikililerin varlığını ve mimarisini doğrular,
   ama asar içindeki ffmpeg yolunun app.asar.unpacked'a çözülmesini ve
   gerçek bir proxy/poster üretimini yalnızca çalışan paket gösterir.

   Kullanım:
     node tests/_qa/packaged-video-smoke.js
     node tests/_qa/packaged-video-smoke.js --exe="dist/win-unpacked/TailRef Studio.exe"
     node tests/_qa/packaged-video-smoke.js --exe="/Applications/TailRef Studio.app/Contents/MacOS/TailRef Studio"

   Windows'ta varsayılan exe `dist/win-unpacked/TailRef Studio.exe`dir. Fixture
   yoksa ffmpeg-static ile küçük bir MKV üretilir. Uygulama izole bir profilde,
   ayrı portlarda ve `TailRef_E2E=1` ile açılır; kullanıcının gerçek verisine
   dokunulmaz. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_EXE = path.join(ROOT, 'dist', 'win-unpacked', 'TailRef Studio.exe');
const DEFAULT_FIXTURE = path.join(os.tmpdir(), 'video-torture-fixtures', 'clip.mkv');
const argv = process.argv.slice(2);
const argValue = (name, fallback = '') => {
  const hit = argv.find(value => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const EXE = path.resolve(argValue('exe', DEFAULT_EXE));
const FIXTURE = path.resolve(argValue('fixture', DEFAULT_FIXTURE));
const PORT = Number(argValue('port', '9488'));
const APP_PORT = Number(argValue('app-port', '5288'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  -> ' + detail : ''}`);
}

function ensureFixture() {
  if (fs.existsSync(FIXTURE)) return;
  const ffmpeg = require('ffmpeg-static');
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  execFileSync(ffmpeg, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p',
    '-c:a', 'libopus', '-shortest', FIXTURE,
  ]);
}

/* Portable wrapper kendi çıktığını sandığında alt süreçler orphan kalabilir.
   Testten önce var olan kullanıcı süreçlerine dokunmamak için yalnızca yeni
   PID'leri kapat. */
function tailRefPids() {
  if (process.platform !== 'win32') return new Set();
  try {
    const out = execFileSync('tasklist',
      ['/FI', 'IMAGENAME eq TailRef Studio.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8' });
    return new Set(out.split(/\r?\n/)
      .map(line => /^"TailRef Studio\.exe","(\d+)"/i.exec(line))
      .filter(Boolean)
      .map(match => Number(match[1])));
  } catch {
    return new Set();
  }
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

async function waitForTarget(deadlineMs = 90000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page' && t.url.includes(`:${APP_PORT}`));
      if (page) return page;
    } catch { /* henüz açılmadı */ }
    await sleep(350);
  }
  throw new Error('hata ayıklama hedefi açılmadı');
}

async function waitAppReady(ws, deadlineMs = 90000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(ws, "typeof appReady !== 'undefined' && appReady === true", 4000)) return;
    } catch { /* reload yarışı */ }
    await sleep(300);
  }
  throw new Error('appReady true olmadı');
}

async function activeInfo(ws) {
  return JSON.parse(await evaluate(ws, `JSON.stringify((() => {
    const a = videoState.active;
    if (!a) return { active: false };
    const v = a.video;
    const it = getItem(a.itemId);
    return {
      active: true, itemId: a.itemId, usingProxy: !!a.usingProxy,
      readyState: v ? v.readyState : -1, videoWidth: v ? v.videoWidth : 0,
      src: v ? v.getAttribute('src') : '',
      transient: it ? (videoState.transient.get(it.id) || null) : null,
    };
  })())`));
}

(async () => {
  if (!fs.existsSync(EXE)) throw new Error('paketli exe bulunamadı: ' + EXE);
  ensureFixture();

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-packaged-video-'));
  const env = {
    ...process.env,
    TailRef_E2E: '1',
    TailRef_USER_DATA: userData,
    TailRef_PORT: String(APP_PORT),
    TailRef_TEST_SCREEN: '3',
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const preexistingPids = tailRefPids();
  const app = spawn(EXE, [`--remote-debugging-port=${PORT}`, '--no-sandbox'], {
    cwd: ROOT, env, stdio: 'ignore',
  });
  let ws = null;
  let exitCode = 0;
  try {
    const target = await waitForTarget();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    await waitAppReady(ws);
    check('paketli uygulama appReady', true);

    await evaluate(ws, `(() => {
      const w = document.getElementById('persistenceWelcome');
      if (w && !w.hidden && typeof closePersistenceWelcome === 'function') closePersistenceWelcome('auto');
      const m = document.getElementById('newCanvasModal');
      if (m && !m.hidden) { if (typeof newCanvasClose === 'function') newCanvasClose(); else m.hidden = true; }
      window.__packagedErrors = [];
      window.addEventListener('error', e => window.__packagedErrors.push(String(e.message || e)));
      window.addEventListener('unhandledrejection', e => window.__packagedErrors.push(String(e.reason || e)));
      return true;
    })()`);

    const bytes = Buffer.concat([fs.readFileSync(FIXTURE), Buffer.from('|packaged-smoke|')]);
    const imported = JSON.parse(await evaluate(ws, `(async () => {
      const b64 = ${JSON.stringify(bytes.toString('base64'))};
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const before = state.items.length;
      let error = '';
      try { await addFiles([new File([arr], 'packaged.mkv')], null); }
      catch (e) { error = String(e && e.message || e); }
      await new Promise(r => setTimeout(r, 80));
      const added = state.items.slice(before).map(it => ({
        id: it.id, kind: it.kind, videoId: it.videoId || '', pending: !!it.videoPending,
      }));
      return JSON.stringify({ before, after: state.items.length, error, added });
    })()`, 120000));
    const item = imported.added.find(x => x.kind === 'video' && x.videoId);
    check('MKV içe aktarıldı', !!item && imported.error === '', JSON.stringify(imported));
    if (!item) throw new Error('içe aktarılan video öğesi yok');

    await evaluate(ws, `(() => {
      const it = state.items.find(x => x.id === ${JSON.stringify(item.id)});
      if (!it) return 'missing';
      videoOpenPlayer(it);
      return 'opened';
    })()`);
    let info = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      info = await activeInfo(ws);
      if (info.active && info.itemId === item.id &&
          (info.readyState >= 2 || (info.transient && info.transient.stage === 'error'))) break;
      await sleep(250);
    }
    check('paketli proxy oynatılabilir', !!info && info.readyState >= 2 && info.videoWidth > 0,
      JSON.stringify(info));
    check('proxy yolu kullanıldı', !!info && info.usingProxy === true && /\/__media\/proxy\//.test(info.src || ''),
      info && info.src);

    const played = await evaluate(ws, `(async () => {
      const a = videoState.active;
      if (!a || !a.video) return false;
      try { await a.video.play(); } catch {}
      const start = a.video.currentTime;
      await new Promise(r => setTimeout(r, 700));
      const end = a.video.currentTime;
      a.video.pause();
      return end > start;
    })()`, 10000);
    check('paketli proxy oynatma ilerliyor', played === true);

    let poster = null;
    const posterDeadline = Date.now() + 20000;
    while (Date.now() < posterDeadline) {
      poster = JSON.parse(await evaluate(ws, `(async () => {
        const it = state.items.find(x => x.id === ${JSON.stringify(item.id)});
        const r = await fetch('/__media/poster/' + it.videoId);
        return JSON.stringify({ status: r.status, type: r.headers.get('content-type') });
      })()`, 10000));
      if (poster.status === 200) break;
      await sleep(400);
    }
    check('paketli poster üretildi', poster && poster.status === 200 && /image\/jpeg/.test(poster.type || ''),
      JSON.stringify(poster));

    const errors = await evaluate(ws, `JSON.stringify((window.__packagedErrors || []).slice(0, 5))`);
    check('yakalanmamış renderer hatası yok', errors === '[]', errors);
  } catch (error) {
    check('paketli video smoke', false, String(error && error.message || error));
    exitCode = 1;
  } finally {
    if (fail) exitCode = 1;
    try { if (ws) ws.close(); } catch { /* yok say */ }
    try { app.kill(); } catch { /* yok say */ }
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); }
      catch { /* zaten kapalı */ }
    }
    await sleep(800);
    if (process.platform === 'win32') {
      for (const pid of tailRefPids()) {
        if (preexistingPids.has(pid)) continue;
        try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); }
        catch { /* zaten kapalı */ }
      }
    }
    await sleep(400);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { fs.rmSync(userData, { recursive: true, force: true }); break; }
      catch { await sleep(300); }
    }
  }
  console.log(`\nPAKETLİ VİDEO SMOKE: ${pass} geçti · ${fail} kırmızı`);
  process.exit(exitCode);
})();
