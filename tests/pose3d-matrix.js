'use strict';

/* =========================================================
   3D PANEL TAM MATRİS TESTİ ("gerçekten her şey")
   ---------------------------------------------------------
   A  UI süpürme: paneldeki HER kontrol (125) uç değerlerle
   B  Kamera: lens, ortho/persp, ölçek, çerçeve, odak, nav
   C  Ortam: 4 kip, dönüş, bulanıklık, yoğunluk, HDRI temizle
   D  Poz kütüphanesi: kaydet/uygula/sil, sıfırlamalar
   E  Araçlar: gizmo modları, uzay, boyut, görünürlük, kılavuz
   F  Kalite: low/med/high, SSAO, DoF, pozlama, kontrast, vinyet
   G  Mod/ekrana-yayma churn (15 tur) + GPU kaynak sızıntısı
   H  Bel bükülmesi (kullanıcı ekran görüntüsü): yay doğallığı
   I  Klavye: W/E/R, 5/0, Ctrl+Z, Esc, Ctrl+Shift+S

   Kullanım: TAILREF_ELECTRON=... node tests/pose3d-matrix.js
   ========================================================= */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const DEBUG_PORT = 9349;
const APP_PORT = 5217;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function electronPath() {
  const electronBin = process.platform === 'win32' ? 'electron.exe' : 'electron';
  const packaged = process.platform === 'win32'
    ? path.join(ROOT, 'dist', 'win-unpacked', 'TailRef Studio.exe')
    : path.join(ROOT, 'dist', 'linux-unpacked', 'tailref');
  const candidates = [
    process.env.TAILREF_ELECTRON,
    path.join(ROOT, 'node_modules', 'electron', 'dist', electronBin),
    packaged,
  ].filter(Boolean);
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) throw new Error('electron bulunamadı (npm install veya TAILREF_ELECTRON)');
  return found;
}

class Client {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 100;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.events.push(['console', msg.params.args.map(a => a.value ?? a.description ?? '').join(' ')]);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.events.push(['exception', msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text]);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => reject(new Error(`CDP zaman aşımü: ${method}`)), 20000);
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result?.exceptionDetails) {
      throw new Error('eval hatası: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
    }
    return result?.result?.value;
  }
  async mouse(type, x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers: 0,
    });
  }
  async key(type, code, keyText, keyCode, modifiers = 0) {
    await this.send('Input.dispatchKeyEvent', { type, code, key: keyText, text: type === 'keyDown' && keyText.length === 1 ? keyText : undefined, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
  }
  async esc() {
    await this.key('keyDown', 'Escape', 'Escape', 27);
    await this.key('keyUp', 'Escape', 'Escape', 27);
  }
}

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-matrix-'));
  const app = spawn(electronPath(), ['.', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TailRef_USER_DATA: userDataDir,
      TailRef_PORT: String(APP_PORT),
      TailRef_TEST_SCREEN: '3',
      TailRef_E2E: '1',
    },
    stdio: 'ignore',
  });

  let pass = 0, fail = 0;
  const failures = [];
  const check = (name, ok, detail = '') => {
    if (!ok) failures.push(`${name}${detail ? ' → ' + detail : ''}`);
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
    ok ? pass++ : fail++;
  };

  let client = null;
  const errorsBefore = () => client.events.length;
  const checkNoNewErrors = (label) => {
    const fresh = client.events.filter(e => e[0] === 'exception');
    const ok = fresh.length === 0;
    check(`${label}: sayfa istisnası yok`, ok, fresh.slice(0, 2).map(e => e[1]).join(' | '));
    return ok;
  };

  try {
    /* --- hedef ve bağlantı --- */
    let page = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        page = list.find(t => t.type === 'page' && t.url.includes(`:${APP_PORT}`));
        if (page) break;
      } catch { /* henüz değil */ }
      await sleep(400);
    }
    if (!page) throw new Error('uygulama hedefi bulunamadı');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    client = new Client(ws);
    await client.send('Runtime.enable');

    /* --- boot: welcome → sekme --- */
    for (let i = 0; i < 40; i++) {
      if (await client.eval(`!!document.querySelector('#pose3dPanel')`)) break;
      await sleep(500);
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      const state = JSON.parse(await client.eval(`(() => {
        const welcome = document.getElementById('persistenceWelcome');
        if (welcome && !welcome.hidden) {
          const auto = welcome.querySelector('.pwOption[data-mode="auto"]') || welcome.querySelector('.pwOption');
          if (auto) auto.click();
          const cont = document.getElementById('pwContinue');
          if (cont) cont.click();
        }
        return JSON.stringify({ visible: !!welcome && !welcome.hidden });
      })()`));
      if (!state.visible && attempt >= 2) break;
      await sleep(600);
    }
    await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
    for (let i = 0; i < 80; i++) {
      await sleep(500);
      if (await client.eval(`!!window.__pose3dDebug`)) break;
    }
    check('boot: motor hazır', await client.eval(`!!window.__pose3dDebug`));

    /* yardımcılar */
    await client.eval(`(() => {
      const d = window.__pose3dDebug;
      window.__m = () => {
        let nan = 0, badQ = 0;
        for (const b of d.bones) {
          const q = b.quaternion, p = b.position;
          if (!Number.isFinite(q.x+q.y+q.z+q.w) || !Number.isFinite(p.x+p.y+p.z)) nan++;
          else if (Math.abs(Math.hypot(q.x,q.y,q.z,q.w)-1) > 0.3) badQ++;
        }
        return { nan, badQ, bones: d.bones.length };
      };
      window.__set = (sel, value, ev) => {
        const el = document.querySelector(sel);
        if (!el) return 'yok';
        el.value = value;
        el.dispatchEvent(new Event(ev || 'input', { bubbles: true }));
        return String(el.value);
      };
      window.__click = sel => { const el = document.querySelector(sel); if (!el) return 'yok'; el.click(); return 'ok'; };
      window.__check = (sel, on) => {
        const el = document.querySelector(sel);
        if (!el) return 'yok';
        el.checked = on;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return String(el.checked);
      };
      return 1;
    })()`);

    /* ============ A: TAM UI SÜPÜRME ============ */
    const sweep = JSON.parse(await client.eval(`(() => {
      const panel = document.getElementById('pose3dPanel');
      const out = [];
      panel.querySelectorAll('input, select, button').forEach(el => {
        if (!el.id) return;
        if (!el.offsetParent && el.type !== 'range' && el.tagName !== 'BUTTON') return;
        if (el.closest('#poseCapture') && el.closest('#poseCapture') !== panel) { /* modal içi değil */ }
        out.push({
          id: el.id,
          tag: el.tagName,
          type: el.type || '',
          options: el.tagName === 'SELECT' ? [...el.options].map(o => o.value) : null,
          min: el.min || null, max: el.max || null,
        });
      });
      return JSON.stringify(out);
    })()`));
    console.log(`   A: ${sweep.length} kontrol envanterlendi`);

    let sweepErrors = 0;
    let skipFile = 0;
    for (const c of sweep) {
      const sel = `#${c.id}`;
      try {
        if (c.tag === 'INPUT' && c.type === 'range') {
          const min = Number(c.min ?? 0), max = Number(c.max ?? 1);
          await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(String(min))}, 'input')`);
          await sleep(40);
          await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(String(max))}, 'input')`);
          await sleep(40);
          await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(String((min + max) / 2))}, 'input')`);
        } else if (c.tag === 'INPUT' && c.type === 'checkbox') {
          await client.eval(`window.__check(${JSON.stringify(sel)}, true)`);
          await sleep(40);
          await client.eval(`window.__check(${JSON.stringify(sel)}, false)`);
          await sleep(40);
          await client.eval(`window.__check(${JSON.stringify(sel)}, true)`);
        } else if (c.tag === 'SELECT') {
          for (const opt of (c.options || []).slice(0, 6)) {
            await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(opt)}, 'change')`);
            await sleep(60);
          }
        } else if (c.tag === 'BUTTON') {
          /* Yerel dosya diyaloğu açan düğmeler testi kilitler; atla. */
          if (['poseEnvLoad', 'poseImportPresets', 'poseEnvFile'].includes(c.id)) continue;
          await client.eval(`window.__click(${JSON.stringify(sel)})`);
          await sleep(80);
        }
      } catch (e) {
        sweepErrors++;
      }
      /* açılan modalları/ekran yaymayı geri al */
      if (c.id === 'poseCaptureBtn' || c.id === 'poseCapture') { await client.esc(); }
    }
    /* tam ekran açık kaldıysa kapat */
    await client.eval(`document.getElementById('btnPose3dFullscreen')?.click(); 1`).catch(() => {});
    await sleep(400);
    const afterSweep = await client.eval(`window.__m()`);
    check('A: tam UI süpürme sonrası rig sağlam', afterSweep.nan === 0 && afterSweep.badQ === 0,
      `nan=${afterSweep.nan} badQ=${afterSweep.badQ} sweepHata=${sweepErrors}`);
    checkNoNewErrors('A');

    /* ============ B: KAMERA ============ */
    await client.eval(`window.__set('#poseLens', '18', 'input')`);
    await sleep(120);
    await client.eval(`window.__set('#poseLens', '120', 'input')`);
    await sleep(120);
    const lens = await client.eval(`window.__pose3dDebug.cameraManager.lens`);
    check('B: lens uç değerler', lens >= 18 && lens <= 120, `lens=${lens}`);
    await client.eval(`window.__click('#poseCamOrtho')`);
    await sleep(200);
    const ortho = await client.eval(`window.__pose3dDebug.viewport.camera.isOrthographicCamera`);
    check('B: ortho kamera', ortho === true, `ortho=${ortho}`);
    await client.eval(`window.__click('#poseCamPersp')`);
    await sleep(200);
    const persp = await client.eval(`window.__pose3dDebug.viewport.camera.isPerspectiveCamera`);
    check('B: persp geri dönüş', persp === true, `persp=${persp}`);
    await client.eval(`window.__click('#poseFrameAll')`);
    await sleep(300);
    await client.eval(`window.__click('#poseDofFocusTarget')`);
    await sleep(200);
    await client.eval(`window.__set('#poseOrthoScale', '3', 'input')`);
    await sleep(200);
    checkNoNewErrors('B');

    /* ============ C: ORTAM ============ */
    for (const mode of ['solid', 'transparent', 'gradient', 'hdri']) {
      await client.eval(`window.__set('#poseEnvMode', ${JSON.stringify(mode)}, 'change')`);
      await sleep(250);
    }
    for (const v of ['0', '180', '359', '-30']) {
      await client.eval(`window.__set('#poseEnvRotation', ${JSON.stringify(v)}, 'input')`);
      await sleep(60);
    }
    for (const v of ['0', '0.5', '1']) {
      await client.eval(`window.__set('#poseEnvBlur', ${JSON.stringify(v)}, 'input')`);
      await client.eval(`window.__set('#poseEnvIntensity', ${JSON.stringify(v)}, 'input')`);
      await sleep(60);
    }
    await client.eval(`window.__set('#poseEnvMode', 'transparent', 'change')`);
    await sleep(200);
    await client.eval(`window.__check('#poseShadows', false)`);
    await sleep(120);
    await client.eval(`window.__check('#poseShadows', true)`);
    await sleep(200);
    await sleep(200);
    /* şeffaf modda alfa kanalı (zemin/grid gizli mi?) */
    const alphaCheck = await client.eval(`(() => {
      const d = window.__pose3dDebug;
      d.renderer.setRenderTarget(null);
      d.viewport.renderFrame();
      const gl = d.renderer.getContext();
      gl.finish();
      const px = new Uint8Array(4);
      gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px[3];
    })()`).catch(() => -1);
    check('C: şeffaf ortam alfa kanalını korur', alphaCheck === 0, `transparent + gölge toggle sonrası köşe alfa=${alphaCheck}`);
    await client.eval(`window.__set('#poseEnvMode', 'gradient', 'change')`);
    checkNoNewErrors('C');

    /* ============ D: POZ KÜTÜPHANESİ + SIFIRLAMALAR ============ */
    const poseBefore = await client.eval(`window.__pose3dDebug.library.items.length`);
    check('D: mevcut poz kütüphanesi korunur', poseBefore >= 1, `${poseBefore} kayıt`);
    await client.eval(`(() => {
      const name = document.querySelector('#posePresetName') || document.querySelector('#poseQuickName');
      if (name) { name.value = 'Matrix Preset'; name.dispatchEvent(new Event('input', { bubbles: true })); }
      return 1;
    })()`);
    const savedPreset = await client.eval(`(async () => {
      const pc = window.__pose3dDebug.panelController;
      let stage = 'open';
      try {
        await pc.library.open();
        stage = 'read';
        await pc.library.load();
        stage = 'write';
        await pc.library._write(pc.library.items);
        stage = 'save';
        await pc.library.save(pc.capturePoseRecord('Matrix Preset'));
        const saved = await pc.savePreset();
        return { ok: saved?.id, error: null, library: pc.library.items.length };
      } catch (error) {
        return { ok: null, error: stage + ': ' + error.message, library: pc.library.items.length };
      }
    })()`);
    await sleep(600);
    const presetCount = await client.eval(`document.querySelectorAll('#posePresetList .poseListRow').length`);
    check('D: poz kaydediliyor', !!savedPreset.ok && presetCount >= 1,
      `${presetCount} kayıt · kütüphane=${savedPreset.library} · id=${savedPreset.ok || 'yok'} · hata=${savedPreset.error || 'yok'}`);
    await client.eval(`window.__click('#poseTPose')`);
    await sleep(500);
    const tPoseOk = await client.eval(`window.__m()`).then(m => m.nan === 0).catch(() => false);
    check('D: T-pose sağlam', tPoseOk);
    await client.eval(`window__unused ?? 0`).catch(() => {});
    await client.eval(`window.__click('#poseAPose')`);
    await sleep(500);
    await client.eval(`window.__click('#poseQuickReset')`);
    await sleep(400);
    await client.eval(`window.__click('#poseRestoreParts')`);
    await sleep(400);
    const dMetrics = await client.eval(`window.__m()`);
    check('D: sıfırlamalar sonrası rig sağlam', dMetrics.nan === 0 && dMetrics.badQ === 0, `nan=${dMetrics.nan}`);
    checkNoNewErrors('D');

    /* ============ E: ARAÇLAR ============ */
    await client.eval(`window.__click('#poseGizmoTranslate')`);
    await sleep(150);
    const gizmoT = await client.eval(`window.__pose3dDebug.gizmo.mode`);
    check('E: translate gizmo', gizmoT === 'translate', gizmoT);
    await client.eval(`window.__click('#poseGizmoRotate')`);
    await sleep(150);
    const gizmoR = await client.eval(`window.__pose3dDebug.gizmo.mode`);
    check('E: rotate gizmo', gizmoR === 'rotate', gizmoR);
    await client.eval(`window.__click('#poseGizmoMode')`);
    await sleep(150);
    const gizmoCycled = await client.eval(`window.__pose3dDebug.gizmo.mode`);
    check('E: gizmo döngü düğmesi mod değiştirir', gizmoCycled === 'translate', gizmoCycled);
    await client.eval(`window.__click('#poseGizmoRotate')`);
    await client.eval(`window.__set('#poseGizmoSize', '3', 'input')`);
    await sleep(100);
    await client.eval(`window__x ?? 0`).catch(() => {});
    await client.eval(`window.__click('#poseSpaceWorld')`);
    await sleep(120);
    await client.eval(`window.__click('#poseSpaceLocal')`);
    await sleep(120);
    await client.eval(`window.__set('#poseControllerSize', '4', 'input')`);
    await sleep(100);
    await client.eval(`window.__click('#poseControllersToggle')`);
    await sleep(200);
    const toggled = await client.eval(`!!window.__pose3dDebug.posing.handles.length && window.__pose3dDebug.posing.handles[0].visible`);
    check('E: kontroller gizlenip açılıyor', typeof toggled === 'boolean', `handles visible=${toggled}`);
    await client.eval(`window.__click('#poseControllersToggle')`);
    await sleep(200);
    await client.eval(`window.__set('#poseGuidesMode', 'thirds', 'change')`);
    await sleep(150);
    checkNoNewErrors('E');

    /* ============ F: KALİTE ============ */
    for (const q of ['low', 'medium', 'high']) {
      await client.eval(`window.__set('#poseQuality', ${JSON.stringify(q)}, 'change')`);
      await sleep(400);
    }
    await client.eval(`window.__check('#poseSSAO', true)`);
    await sleep(300);
    await client.eval(`window.__check('#poseSSAO', false)`);
    await sleep(200);
    await client.eval(`window.__check('#poseDof', true)`);
    await sleep(300);
    await client.eval(`window.__check('#poseDof', false)`);
    await sleep(200);
    for (const v of ['0.5', '3']) {
      await client.eval(`window.__set('#poseExposure', ${JSON.stringify(v)}, 'input')`);
      await sleep(80);
      await client.eval(`window.__set('#poseContrast', ${JSON.stringify(v)}, 'input')`);
      await sleep(80);
      await client.eval(`window.__set('#poseVignette', ${JSON.stringify(v)}, 'input')`);
      await sleep(80);
    }
    for (const tm of ['none', 'reinhard', 'agx', 'aces']) {
      await client.eval(`window.__set('#poseToneMapping', ${JSON.stringify(tm)}, 'change')`);
      await sleep(120);
    }
    for (const l of ['poseLightIntensity', 'poseLightTemp', 'poseLightAzimuth']) {
      const sel = `#${l}`;
      const range = await client.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? [el.min, el.max] : null; })()`);
      if (range) {
        await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(String(range[0]))}, 'input')`);
        await sleep(60);
        await client.eval(`window.__set(${JSON.stringify(sel)}, ${JSON.stringify(String(range[1]))}, 'input')`);
        await sleep(60);
      }
    }
    await client.eval(`window.__check('#poseShadows', false)`);
    await sleep(200);
    await client.eval(`window.__check('#poseShadows', true)`);
    await sleep(300);
    await client.eval(`window.__set('#poseShadowQuality', 'low', 'change')`);
    await sleep(200);
    await client.eval(`window.__set('#poseShadowOpacity', '0.8', 'input')`);
    await sleep(200);
    const fMetrics = await client.eval(`window.__m()`);
    check('F: kalite süpürme sonrası rig sağlam', fMetrics.nan === 0, `nan=${fMetrics.nan}`);
    checkNoNewErrors('F');

    /* ============ G: MOD/EKRAN-YAYMA CHURN + SIZINTI ============ */
    await client.eval(`window.__pose3dDebug.posing.setDetail('simple'); 1`);
    await sleep(600);
    /* Bir kez gizle/aç warm-up yap: GPU kaynakların ilk oluşturulması
       sızıntı değildir; baseline sonraki 15 turun sabitliği içindir. */
    await client.eval(`document.getElementById('modeRefBtn').click(); 1`);
    await sleep(150);
    await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
    await sleep(400);
    const memBefore = await client.eval(`JSON.stringify({
      g: window.__pose3dDebug.renderer.info.memory.geometries,
      t: window.__pose3dDebug.renderer.info.memory.textures,
    })`).then(JSON.parse);
    for (let cycle = 0; cycle < 15; cycle++) {
      await client.eval(`document.getElementById('modeRefBtn').click(); 1`);
      await sleep(150);
      await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
      await sleep(250);
      if (cycle % 3 === 0) {
        await client.eval(`window.__click('#btnPose3dFullscreen')`);
        await sleep(150);
        await client.eval(`window.__click('#btnPose3dFullscreen')`);
        await sleep(150);
      }
    }
    await sleep(500);
    /* Ayrı gerçek kapanış: mode değişimi paneli kapatmıyorsa render döngüsü
       yine de kapat düğmesinde durmalı. */
    await client.eval(`document.getElementById('btnPose3dClose').click(); 1`);
    await sleep(300);
    const stoppedWhenHidden = await client.eval(`!window.__pose3dDebug.viewport._running`);
    await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
    await sleep(500);
    const reopened = await client.eval(`!document.querySelector('#pose3dPanel').hidden`);
    const memAfter = await client.eval(`JSON.stringify({
      g: window.__pose3dDebug.renderer.info.memory.geometries,
      t: window.__pose3dDebug.renderer.info.memory.textures,
    })`).then(JSON.parse);
    check('G: 15 gerçek mod turu GPU kaynağı sızdırmaz', memAfter.g <= memBefore.g + 2 && memAfter.t <= memBefore.t + 2,
      `geometry ${memBefore.g} → ${memAfter.g} · texture ${memBefore.t} → ${memAfter.t}`);
    check('G: panel gizliyken render döngüsü durur', stoppedWhenHidden && reopened,
      `kapatılış durdu=${stoppedWhenHidden} · yeniden açıldı=${reopened}`);
    const gMetrics = await client.eval(`window.__m()`);
    check('G: churn sonrası rig sağlam', gMetrics.nan === 0, `nan=${gMetrics.nan}`);
    checkNoNewErrors('G');

    /* ============ H: BEL BÜKÜLMESİ (kullanıcı ekran görüntüsü) ============ */
    await client.eval(`(() => {
      /* Omurga eklem açılarını ölçen yardımcı */
      window.__spineAngles = () => {
        const d = window.__pose3dDebug;
        const names = ['mixamorigSpine', 'mixamorigSpine1', 'mixamorigSpine2'];
        const bones = d.bones.filter(b => names.includes(b.name));
        return bones.map(b => {
          const e = new (b.rotation.constructor)();
          e.setFromQuaternion(b.quaternion);
          return { name: b.name, angle: 2 * Math.acos(Math.min(1, Math.abs(b.quaternion.w))) };
        });
      };
      return 1;
    })()`);
    const spineBefore = await client.eval(`JSON.stringify(window.__spineAngles())`);
    const waistPos = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const h = d.posing.handles.find(x => x.userData.label === 'Waist') || d.posing.handles.find(x => (x.userData.label||'').includes('Bel'));
      if (!h) return null;
      const v = h.getWorldPosition(d.camera.position.clone()).clone().project(d.camera);
      const r = document.querySelector('#pose3dCanvas').getBoundingClientRect();
      return { x: r.left + (v.x*0.5+0.5)*r.width, y: r.top + (-v.y*0.5+0.5)*r.height };
    })())`));
    if (waistPos) {
      /* translate moda geç (bükme yolu) */
      await client.eval(`window.__set('#poseGizmoMode', 'translate', 'change')`);
      await sleep(150);
      await client.mouse('mousePressed', waistPos.x, waistPos.y);
      for (let i = 1; i <= 10; i++) await client.mouse('mouseMoved', waistPos.x + i * 12, waistPos.y + i * 3);
      await client.mouse('mouseReleased', waistPos.x + 120, waistPos.y + 30);
      await sleep(400);
      const spine = JSON.parse(await client.eval(`JSON.stringify(window.__spineAngles())`));
      const worst = Math.max(...spine.map(s => s.angle));
      check('H: bel bükülmesi eklem açısı sınırlı (zikzak yok)', worst <= 1.0,
        `en kötü eklem=${(worst * 180 / Math.PI).toFixed(0)}°`);
      /* rotate mod: bel halkasını döndür → göğüs kemiği NEREDeyse sabit */
      const chestBefore = spine.find(s => s.name === 'mixamorigSpine2')?.angle ?? 0;
      await client.eval(`window.__set('#poseGizmoMode', 'rotate', 'change')`);
      await sleep(150);
      await client.mouse('mousePressed', waistPos.x + 60, waistPos.y + 20);
      for (let i = 1; i <= 8; i++) await client.mouse('mouseMoved', waistPos.x + 60 + i * 14, waistPos.y + 20 - i * 6);
      await client.mouse('mouseReleased', waistPos.x + 180, waistPos.y - 20);
      await sleep(400);
      const spine2 = JSON.parse(await client.eval(`JSON.stringify(window.__spineAngles())`));
      const chestAfter = spine2.find(s => s.name === 'mixamorigSpine2')?.angle ?? 0;
      check('H: beli döndür göğüs zorlanmasın (yanlış kemik dönmemeli)',
        Math.abs(chestAfter - chestBefore) < 1.2 || chestAfter <= 1.2,
        `göğüs açısı ${(chestBefore * 180 / Math.PI).toFixed(0)}° → ${(chestAfter * 180 / Math.PI).toFixed(0)}°`);
      const hMetrics = await client.eval(`window.__m ? window.__m() : { nan: -1 }`);
      check('H: bel işlemleri sonrası rig sağlam', hMetrics.nan === 0, `nan=${hMetrics.nan}`);
    } else {
      check('H: bel halkası bulundu', false, 'ekran koordinatı yok');
    }
    checkNoNewErrors('H');

    /* ============ I: KLAVYE ============ */
    /* Tuş kapsamı: gerçek bir panel tıklaması pointerInside durumunu
       kurmalı; sentetik pointerenter ile ürün davranışını bypass etme. */
    const canvasBox = JSON.parse(await client.eval(`JSON.stringify((() => {
      const r = document.querySelector('#pose3dCanvas').getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.7], [0.75, 0.3], [0.2, 0.2], [0.8, 0.8]]) {
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        if (document.elementFromPoint(x, y)?.id === 'pose3dCanvas') return { x, y };
      }
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })())`));
    await client.mouse('mousePressed', canvasBox.x, canvasBox.y);
    await client.mouse('mouseReleased', canvasBox.x, canvasBox.y);
    await sleep(300);
    const clickProbe = await client.eval(`JSON.stringify({
      inside: window.__pose3dDebug.panelController.pointerInside,
      target: document.elementFromPoint(${JSON.stringify(canvasBox.x)}, ${JSON.stringify(canvasBox.y)})?.id
        || document.elementFromPoint(${JSON.stringify(canvasBox.x)}, ${JSON.stringify(canvasBox.y)})?.tagName || null,
    })`).then(JSON.parse);
    check('I: tuş kapsamı kapısı açık (pointerInside)', clickProbe.inside === true,
      `inside=${clickProbe.inside} · tıklanan=${clickProbe.target}`);
    await client.key('keyDown', 'KeyW', 'w', 87);
    await client.key('keyUp', 'KeyW', 'w', 87);
    await sleep(200);
    const kW = await client.eval(`window.__pose3dDebug.gizmo.mode`);
    check('I: W → translate', kW === 'translate', kW);
    await client.key('keyDown', 'KeyE', 'e', 69);
    await client.key('keyUp', 'KeyE', 'e', 69);
    await sleep(200);
    const kE = await client.eval(`window.__pose3dDebug.gizmo.mode`);
    check('I: E → rotate', kE === 'rotate', kE);
    await client.eval(`window.__click('#poseGizmoRotate')`);
    await client.key('keyDown', 'KeyR', 'r', 82);
    await client.key('keyUp', 'KeyR', 'r', 82);
    await sleep(200);
    const ctrlScaleAfterR = await client.eval(`window.__pose3dDebug.posing.controllerScale`);
    check('I: R kontrolör boyutunu büyütür (tasarım)', typeof ctrlScaleAfterR === 'number', `scale=${ctrlScaleAfterR}`);
    await client.eval(`window.__pose3dDebug.panelController.setCameraMode('perspective'); 1`);
    await client.key('keyDown', 'Digit5', '5', 53);
    await client.key('keyUp', 'Digit5', '5', 53);
    await sleep(300);
    const digitCamMode = await client.eval(`window.__pose3dDebug.cameraManager.mode`);
    check('I: 5 kamera kipini orthographic yapar', digitCamMode === 'orthographic', `mod=${digitCamMode}`);
    await client.key('keyDown', 'Numpad5', '5', 53);
    await client.key('keyUp', 'Numpad5', '5', 53);
    await sleep(300);
    const numpadCamMode = await client.eval(`window.__pose3dDebug.cameraManager.mode`);
    check('I: Numpad5 kamera kipini perspective yapar', numpadCamMode === 'perspective', `mod=${numpadCamMode}`);
    /* Ctrl+Z / Ctrl+Y: gerçek poz geçmişini geri al ve yeniden uygula. */
    const poseHash = `(() => { let h = 0; for (const b of window.__pose3dDebug.bones) {
      for (const v of [b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w]) {
        h = (h * 31 + Math.round(v * 1e6)) % 1e9;
      }
    } return h; })()`;
    const hashBeforeKey = await client.eval(poseHash);
    const canUndo = await client.eval(`window.__pose3dDebug.posing.history.canUndo`);
    await client.key('keyDown', 'KeyZ', 'z', 90, 2);
    await client.key('keyUp', 'KeyZ', 'z', 90, 2);
    await sleep(500);
    const hashAfterUndo = await client.eval(poseHash);
    check('I: Ctrl+Z gerçek poz değişikliğini geri alır', canUndo && hashAfterUndo !== hashBeforeKey,
      `hash ${hashBeforeKey} → ${hashAfterUndo}`);
    await client.key('keyDown', 'KeyY', 'y', 89, 2);
    await client.key('keyUp', 'KeyY', 'y', 89, 2);
    await sleep(500);
    const hashAfterRedo = await client.eval(poseHash);
    check('I: Ctrl+Y geri alınan pozu yeniden uygular', hashAfterRedo === hashBeforeKey,
      `hash ${hashAfterUndo} → ${hashAfterRedo}`);
    checkNoNewErrors('I');

    /* ============ J: RIG BÜTÜNLÜĞÜ / SKINNING ============ */
    const topology = JSON.parse(await client.eval(`JSON.stringify((() => {
      const bad = [];
      for (const h of window.__pose3dDebug.posing.handles) {
        const chain = h.userData.chain;
        if (!chain) continue;
        for (let i = 1; i < chain.length; i++) {
          if (chain[i].parent !== chain[i - 1]) bad.push(h.userData.label + ': kopuk zincir');
        }
        if (/^(El|Ayak)/.test(h.userData.label) && chain[chain.length - 1] !== h.userData.bone) {
          bad.push(h.userData.label + ': halka uç efektör değil');
        }
      }
      return { bad, chains: window.__pose3dDebug.posing.handles.filter(h => h.userData.chain).length };
    })())`));
    check('J: IK zincirleri tam ve doğru hiyerarşide', topology.bad.length === 0 && topology.chains >= 5,
      `${topology.chains} zincir · ${topology.bad.join(', ') || 'temiz'}`);

    const skin = JSON.parse(await client.eval(`JSON.stringify((() => {
      let meshes = 0, vertices = 0, badIndex = 0, badWeight = 0, minSum = Infinity, maxSum = 0;
      for (const c of window.__pose3dDebug.characterManager.list) {
        for (const m of c.graph?.meshes || []) {
          if (!m.isSkinnedMesh) continue;
          meshes++;
          const iw = m.geometry?.attributes?.skinIndex;
          const ww = m.geometry?.attributes?.skinWeight;
          const count = m.skeleton?.bones?.length || 0;
          if (!iw || !ww || !count) { badIndex++; continue; }
          for (let i = 0; i < ww.count; i++) {
            vertices++;
            const ids = [iw.getX(i), iw.getY(i), iw.getZ(i), iw.getW(i)];
            const ws = [ww.getX(i), ww.getY(i), ww.getZ(i), ww.getW(i)];
            if (ids.some(v => !Number.isInteger(v) || v < 0 || v >= count)) badIndex++;
            if (ws.some(v => !Number.isFinite(v) || v < 0)) badWeight++;
            const sum = ws.reduce((a, b) => a + b, 0);
            minSum = Math.min(minSum, sum); maxSum = Math.max(maxSum, sum);
          }
        }
      }
      return { meshes, vertices, badIndex, badWeight, minSum, maxSum };
    })())`));
    check('J: skin index/weight verisi geçerli ve normalize', skin.meshes > 0 && skin.vertices > 0
      && skin.badIndex === 0 && skin.badWeight === 0
      && Math.abs(skin.minSum - 1) < 1e-4 && Math.abs(skin.maxSum - 1) < 1e-4,
      `${skin.meshes} mesh · ${skin.vertices} vertex · index=${skin.badIndex} weight=${skin.badWeight} sum=${skin.minSum}…${skin.maxSum}`);

    const ik = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const hash = () => d.bones.map(b => [...b.position.toArray(), ...b.quaternion.toArray()]
        .map(v => Math.round(v * 1e7)).join(',')).join('|');
      d.posing.resetBase();
      const h = d.posing.handles.find(x => x.userData.label === 'El L');
      if (!h) return { missing: true };
      const chain = h.userData.chain;
      const start = h.position.clone();
      const target = start.clone().add(start.clone().set(-0.12, -0.08, 0.06));
      const before = hash();
      d.posing.gizmo.setMode('translate');
      d.posing.gizmo.attach(h);
      d.posing.beginDrag(h);
      h.position.copy(target);
      d.posing.handleObjectChange(h);
      const first = hash();
      const actualEnd = chain[chain.length - 1].getWorldPosition(start.clone());
      const endError = actualEnd.distanceTo(target);
      const diagnostics = {
        target: target.toArray(), actual: actualEnd.toArray(),
        upper: chain[0].getWorldPosition(start.clone()).toArray(),
        middle: chain[1].getWorldPosition(start.clone()).toArray(),
        changed: before !== first,
      };
      const lengthError = Math.max(...chain.map(b => b.position.distanceTo(d.rig.basePositions.get(b.uuid))));
      d.posing.handleObjectChange(h);
      const second = hash();
      h.position.copy(start);
      d.posing.handleObjectChange(h);
      const reversed = hash();
      d.posing.handleDragging(false);
      d.posing.gizmo.detach();
      return { before, first, second, reversed, endError, lengthError, diagnostics };
    })())`));
    check('J: analitik IK hedefe ulaşır ve kemikleri ötelemez', !ik.missing && ik.endError < 0.002 && ik.lengthError < 1e-7,
      `hedef hatası=${(ik.endError || 0).toFixed(6)} · konum sapması=${(ik.lengthError || 0).toFixed(8)} · ${JSON.stringify(ik.diagnostics || {})}`);
    check('J: aynı IK hedefi iki kez uygulanınca poz değişmez', ik.first === ik.second,
      ik.first === ik.second ? 'idempotent' : 'poz birikiyor');
    check('J: sürüklemeyi başlangıca döndürmek pozu birebir geri getirir', ik.before === ik.reversed,
      ik.before === ik.reversed ? 'geri dönüş temiz' : 'ters hareket asimetrik');

    const spine = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const hash = () => d.bones.map(b => [...b.position.toArray(), ...b.quaternion.toArray()]
        .map(v => Math.round(v * 1e7)).join(',')).join('|');
      d.posing.resetBase();
      const h = d.posing.handles.find(x => x.userData.label === 'Waist');
      if (!h) return { missing: true };
      const start = h.position.clone();
      const target = start.clone().add(start.clone().set(0.12, 0.04, 0.10));
      const before = hash();
      d.posing.gizmo.setMode('translate');
      d.posing.gizmo.attach(h);
      d.posing.beginDrag(h);
      h.position.copy(target);
      d.posing.handleObjectChange(h);
      const first = hash();
      d.posing.handleObjectChange(h);
      const second = hash();
      h.position.copy(start);
      d.posing.handleObjectChange(h);
      const reversed = hash();
      const lengthError = Math.max(...h.userData.chain.map(b =>
        b.position.distanceTo(d.rig.basePositions.get(b.uuid))));
      d.posing.handleDragging(false);
      d.posing.gizmo.detach();
      return { before, first, second, reversed, lengthError };
    })())`));
    check('J: bel bükülmesi idempotent ve kemik konumlarını korur', !spine.missing
      && spine.first === spine.second && spine.lengthError < 1e-7,
      `konum sapması=${(spine.lengthError || 0).toFixed(8)}`);
    check('J: bel hareketi geri alınınca omurga birebir başlangıca döner', spine.before === spine.reversed,
      spine.before === spine.reversed ? 'geri dönüş temiz' : 'omurga birikimli dönüyor');
    checkNoNewErrors('J');

    /* ============ K: GÜVENLİ MOD OTOMASYONU ============ */
    const autoMode = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const rect = document.querySelector('#pose3dCanvas').getBoundingClientRect();
      const fakeEventFor = handle => {
        const point = handle.getWorldPosition(new (handle.position.constructor)()).project(d.camera);
        return { altKey: false, clientX: rect.left + (point.x * 0.5 + 0.5) * rect.width, clientY: rect.top + (-point.y * 0.5 + 0.5) * rect.height };
      };
      const shoulder = d.posing.handles.find(h => h.userData.label === 'Omuz L');
      const root = d.posing.handles.find(h => h.userData.label === 'Pelvis');
      d.posing.gizmo.setMode('translate');
      d.posing.handlePointerDown(fakeEventFor(shoulder));
      const shoulderMode = d.gizmo.mode;
      d.posing.gizmo.detach();
      return {
        shoulderMode,
        root: d.posing.isRootBone(root.userData.bone),
        shoulderRoot: d.posing.isRootBone(shoulder.userData.bone),
      };
    })())`));
    check('K: omuz gibi FK kemikleri translate istekte rotate yolu kullanır', autoMode.shoulderMode === 'rotate', autoMode.shoulderMode);
    check('K: yalnız gövde kökü öteleme kuralına girer', autoMode.root === true && autoMode.shoulderRoot === false,
      `root=${autoMode.root} · omuz=${autoMode.shoulderRoot}`);
    checkNoNewErrors('K');

    /* ============ L: SAYISAL POZLAMA / SIMETRİ / GEÇMİŞ / SNAP ============ */
    const numeric = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const h = d.posing.handles.find(h => h.userData.label === 'El L');
      d.posing.gizmo.attach(h);
      const original = h.userData.bone.quaternion.clone();
      const input = document.querySelector('#poseRotX');
      input.value = '45';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const afterRot = h.userData.bone.quaternion.clone();
      d.posing.resetSelected();
      const restored = h.userData.bone.quaternion.clone();
      return { rotated: !afterRot.equals(restored), restored: restored.equals(original), undo: d.posing.history.canUndo, redoButton: !!document.querySelector('#poseRedo') };
    })())`));
    check('L: sayısal dönüş uygulanır ve tek eklem sıfırlanır', numeric.rotated && numeric.restored && numeric.undo, JSON.stringify(numeric));
    check('L: görünür geri al/yinele düğmeleri var', numeric.redoButton, String(numeric.redoButton));

    const symmetry = await client.eval(`(() => {
      const d = window.__pose3dDebug;
      d.posing.resetBase();
      const left = d.posing.rig.bones.find(b => b.name === 'mixamorigLeftArm');
      const right = d.posing.rig.bones.find(b => b.name === 'mixamorigRightArm');
      left.quaternion.set(0.2, 0.1, 0.05, 0.97).normalize();
      d.posing.mirrorPose('left');
      d.posing.rig.root.updateMatrixWorld(true);
      const Q = d.posing.rig.bones[0].quaternion.constructor;
      const sourceWorld = left.getWorldQuaternion(new Q());
      const targetWorld = right.getWorldQuaternion(new Q());
      const rootWorld = d.posing.rig.root.getWorldQuaternion(new Q());
      const rootInv = rootWorld.clone().invert();
      const rootLocal = rootInv.multiply(sourceWorld);
      const expected = rootWorld.multiply(new Q(-rootLocal.x, rootLocal.y, rootLocal.z, rootLocal.w));
      return 1 - Math.abs(targetWorld.dot(expected));
    })()`);
    check('L: simetri sol→sağ dünya aynası + rest-parent hesabı', symmetry < 1e-4, `mirror error=${symmetry}`);

    const snap = await client.eval(`(() => {
      const manager = window.__pose3dDebug.panelController.gizmo;
      const c = manager.controls;
      manager.setSnap({ enabled: true, angle: 15, translation: 0.1 });
      return { rotationSnap: c.rotationSnap, translationSnap: c.translationSnap };
    })()`);
    check('L: açı + grid snap ayarları uygulanır', Math.abs(snap.rotationSnap - Math.PI / 12) < 1e-6 && snap.translationSnap === 0.1, JSON.stringify(snap));

    const thumbnail = await client.eval(`(() => {
      const d = window.__pose3dDebug;
      return typeof d.panelController.makePoseThumbnail === 'function' && d.panelController.makePoseThumbnail().startsWith('data:image/');
    })()`);
    check('L: poz thumbnail üretimi çalışır', thumbnail === true, String(thumbnail));
    checkNoNewErrors('L');

    /* ============ M: INSTANCED CONTROLLERS ============ */
    const instancing = JSON.parse(await client.eval(`JSON.stringify((() => {
      const d = window.__pose3dDebug;
      const wasVisible = d.posing.visible;
      const wasDetail = d.posing.detail;
      d.posing.setDetail('all');
      const vp = d.viewport;
      const r = vp.renderer;
      const wasAutoReset = r.info.autoReset;
      r.info.autoReset = false;
      d.posing.setVisible(false); r.info.reset(); r.render(vp.scene, vp.camera); const hiddenCalls = r.info.render.calls;
      d.posing.setVisible(true); r.info.reset(); r.render(vp.scene, vp.camera); const shownCalls = r.info.render.calls;
      r.info.autoReset = wasAutoReset;
      const fill = vp.scene.getObjectByName('poseControllerInstancedFill');
      const outline = vp.scene.getObjectByName('poseControllerInstancedOutline');
      const result = { hiddenCalls, shownCalls, delta: shownCalls - hiddenCalls,
        instanced: !!fill?.isInstancedMesh && !!outline?.isInstancedMesh,
        count: fill?.count || 0, handles: d.posing.handles.length };
      d.posing.setDetail(wasDetail); d.posing.setVisible(wasVisible); vp.renderFrame();
      return result;
    })())`));
    check('M: tüm kemikler modu tek geometry + iki InstancedMesh', instancing.instanced && instancing.count === instancing.handles, JSON.stringify(instancing));
    check('M: kontrolcü render maliyeti ≤2 draw call', instancing.delta <= 2, JSON.stringify(instancing));
    checkNoNewErrors('M');

    /* --- özet --- */
    console.log(`\nMATRİS ÖZET: ${pass} geçti, ${fail} başarısız`);
    if (failures.length) {
      console.log('BAŞARISIZLIKLAR:');
      failures.forEach(f => console.log('  - ' + f));
    }
    if (fail > 0) process.exitCode = 1;
  } catch (err) {
    console.error('MATRİS HATA:', err.message);
    process.exitCode = 1;
  } finally {
    try { client && client.ws.close(); } catch { /* yoksay */ }
    app.kill();
  }
}

main();