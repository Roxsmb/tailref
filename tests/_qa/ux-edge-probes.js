'use strict';

/* Yeni UX kodunun kenar sondaları (zincir dışı):
   - rAF tamamen kapalıyken dock kaydırma geri yükleme
   - karışık ve tamamen başarısız toplu import özeti
   - retry + klavye ile seek önizleme
*/

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const PORT = 9477;
const APP_PORT = 5277;
const FIXTURES = path.join(os.tmpdir(), 'video-torture-fixtures');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
};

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
    reject(new Error(method + ' zaman aşımı'));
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
    throw new Error((d.exception && d.exception.description || d.text || 'eval').slice(0, 700));
  }
  return result.result.value;
};
const evalJson = async (ws, expression, timeout) => JSON.parse(await evaluate(ws, expression, timeout));

async function waitForTarget() {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page' && t.url.includes(`:${APP_PORT}`));
      if (page) return page;
    } catch { /* bekle */ }
    await sleep(350);
  }
  throw new Error('hata ayıklama portu açılmadı');
}

async function appReady(ws) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(ws, "typeof appReady !== 'undefined' && appReady === true", 4000)) break;
    } catch { /* yarış */ }
    await sleep(350);
  }
  await evaluate(ws, `(async () => {
    const w = document.getElementById('persistenceWelcome');
    if (w && !w.hidden && typeof closePersistenceWelcome === 'function') closePersistenceWelcome('auto');
    return true;
  })()`);
}

async function importNames(ws, names) {
  const payload = names.map(name => ({
    name,
    b64: fs.readFileSync(path.join(FIXTURES, name)).toString('base64'),
  }));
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
    await addFiles(files, null);
    return JSON.stringify({ before, after: state.items.length,
      ids: state.items.slice(before).map(x => x.id) });
  })()`, 90000);
}

(async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-ux-edge-'));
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
  try {
    const page = await waitForTarget();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    await send(ws, 'Runtime.enable', {});
    await send(ws, 'Page.enable', {});
    await send(ws, 'Page.bringToFront', {});
    await appReady(ws);

    console.log('\n=== rAF kapalıyken dock kaydırması ===');
    await evaluate(ws, "openStudioPanel(document.getElementById('settings')); true");
    await sleep(400);
    await evaluate(ws, "document.getElementById('settingsPages').scrollTop = 420; true");
    await evaluate(ws, `(async () => {
      await detachPanelToWindow(document.getElementById('settings'));
      return true;
    })()`);
    const detached = await evalJson(ws, `JSON.stringify((() => {
      const panel = document.getElementById('settings');
      return { detached: panel.dataset.detached || '', top: document.getElementById('settingsPages').scrollTop };
    })())`);
    check('ayrı pencereye taşındı ve scroll hazır', detached.detached === '1' && detached.top === 420,
      JSON.stringify(detached));
    await evaluate(ws, 'window.requestAnimationFrame = () => 0; true');
    await evaluate(ws, "window.tailref.closePanelWindow('settings', true)");
    await sleep(700);
    const restored = await evalJson(ws, `JSON.stringify({
      top: document.getElementById('settingsPages').scrollTop,
      hidden: document.getElementById('settings').hidden,
      detached: document.getElementById('settings').dataset.detached || '',
    })`);
    check('rAF=0 iken kaydırma 420 geri yüklenir', restored.top === 420 && restored.hidden === false && restored.detached !== '1',
      JSON.stringify(restored));
    await evaluate(ws, `(async () => {
      await detachPanelToWindow(document.getElementById('settings'));
      detachedPanelState.get('settings').dockScroll = { settingsPages: { top: 420, left: 0 } };
      return true;
    })()`);
    await evaluate(ws, "window.tailref.closePanelWindow('settings', true)");
    await sleep(30);
    await evaluate(ws, "document.getElementById('settingsPages').scrollTop = 100; true");
    await sleep(450);
    const userScroll = await evaluate(ws, "document.getElementById('settingsPages').scrollTop");
    check('kullanıcının yeni kaydırması geri yükleme tarafından ezilmez', userScroll === 100,
      `beklenen 100 · ölçülen ${userScroll}`);

    console.log('\n=== karışık / tamamen başarısız toplu import ===');
    await evaluate(ws, `(() => {
      window.__uxToasts = [];
      const original = window.toast;
      window.toast = (message, ms) => {
        window.__uxToasts.push(String(message));
        return original(message, ms);
      };
      return true;
    })()`);
    const mixed = await importNames(ws, ['clip.mp4', 'fake.mp4']);
    const mixedToasts = await evaluate(ws, 'JSON.stringify(window.__uxToasts)');
    check('1 başarılı + 1 bozuk: tek karışık özet', mixedToasts.includes('1 videos added · 1 failed'), mixedToasts);
    check('karışık import canlı öğe bırakır', mixed.after === mixed.before + 1, JSON.stringify(mixed));
    await evaluate(ws, `(async () => {
      removeItems(${JSON.stringify(mixed.ids)}, true, { toTrash: false });
      window.__uxToasts.length = 0;
      return true;
    })()`);
    const failed = await importNames(ws, ['fake.mp4', 'audio.mp4']);
    const failedToasts = await evaluate(ws, 'JSON.stringify(window.__uxToasts)');
    check('tümü bozuk: tek başarısız özet', failedToasts.includes('2 videos could not be added'), failedToasts);
    check('başarısız importta öğe yok', failed.after === failed.before, JSON.stringify(failed));

    console.log('\n=== retry + klavye seek ===');
    const imported = await importNames(ws, ['clip.mp4']);
    const id = imported.ids[0];
    await evaluate(ws, `videoOpenPlayer(getItem(${JSON.stringify(id)})); true`);
    const deadline = Date.now() + 30000;
    let ready = false;
    while (Date.now() < deadline) {
      ready = await evaluate(ws, `(() => {
        const a = videoState.active;
        return !!(a && a.video && a.video.readyState >= 2 && a.video.videoWidth > 0);
      })()`);
      if (ready) break;
      await sleep(250);
    }
    check('decoder hazır', ready === true);
    await evaluate(ws, `(async () => {
      const it = getItem(${JSON.stringify(id)});
      videoSetTransient(it, 'error', { code: 'video-error-transcode' });
      videoUpdateBar(it);
      return true;
    })()`);
    check('retry görünür', (await evaluate(ws, 'document.getElementById("videoRetryPrep").hidden')) === false);
    await evaluate(ws, 'document.getElementById("videoRetryPrep").click(); true');
    await sleep(700);
    const retry = await evalJson(ws, `JSON.stringify((() => {
      const a = videoState.active;
      const it = getItem(${JSON.stringify(id)});
      return { open: !!a, readyState: a && a.video.readyState,
        transient: videoState.transient.get(it.id) || null };
    })())`);
    check('retry hatayı temizleyip oynatır', retry.open === true && retry.readyState >= 2 && !retry.transient,
      JSON.stringify(retry));
    await evaluate(ws, `(async () => {
      const seek = document.getElementById('videoSeek');
      seek.focus();
      seek.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      seek.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const hint = await evalJson(ws, `JSON.stringify((() => {
      const el = document.querySelector('.videoSeekHint');
      return { hidden: el.hidden, text: el.textContent };
    })())`);
    check('klavye ile seek önizleme', hint.hidden === false && hint.text.includes('/'), JSON.stringify(hint));
    await evaluate(ws, 'document.getElementById("videoSeek").blur(); true');
    check('blur sonrası hint kapalı', (await evaluate(ws, 'document.querySelector(".videoSeekHint").hidden')) === true);
    await evaluate(ws, 'videoClosePlayer(); true');
  } catch (error) {
    check('ana akış istisnası', false, String(error && error.stack || error).slice(0, 1000));
  } finally {
    try { if (ws) ws.close(); } catch { /* sessiz */ }
    try { app.kill(); } catch { /* sessiz */ }
    await sleep(300);
  }
  console.log(`\nUX-EDGE: ${pass} geçti · ${fail} kırmızı`);
  process.exit(fail ? 1 : 0);
})();
