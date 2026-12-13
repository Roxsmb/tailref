'use strict';

/* =========================================================
   3D POZ TORTURE TESTİ ("işkence")
   ---------------------------------------------------------
   Kullanıcı şikayetlerini birebir tekrarlar ve rig sağlamlığını
   ölçer:
   T1  İlk açılış: motor + kontroller hazır
   T2  İLK SÜRÜKLEME KAYBOLUYOR MU? — gerçek fare ile bir el
       halkasına bas, sürükle: poz DEĞİŞMELİ (şu an değişmiyor).
   T3  DİRSEK HALKASI UZVU KATLIYOR MU? — dirsek halkasını
       sürükle: kol-omuz mesafesi korunmalı (çökmemeli).
   T4  GERÇEK TORTURE: 24 tur rastgele sürükleme (canvas üstü),
       her turda rig bütünlüğü (NaN / quaternion / uzuv çökmesi).
   T5  Undo/redo fırtınası + rig sağlamlığı.
   T6  Karakter değiştirme (dişil→erkil) sırasında poz/rig.
   T7  Ölçek 5×/1× + rig sağlamlığı.
   T8  Boşta (2 sn) rig hiç kıpırdamıyor.
   T9  Konsol/sayfa hatası yok.

   Kullanım: TAILREF_ELECTRON=... node tests/pose3d-torture.js
   ========================================================= */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const DEBUG_PORT = 9340;
const APP_PORT = 5210;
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
      setTimeout(() => reject(new Error(`CDP zaman aşımı: ${method}`)), 20000);
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result?.result?.exceptionDetails) {
      throw new Error('eval hatası: ' + (result.result.exceptionDetails.exception?.description || result.result.exceptionDetails.text));
    }
    return result?.result?.value;
  }
  async mouse(type, x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers: 0,
    });
  }
}

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-torture-'));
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
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
    ok ? pass++ : fail++;
  };

  let client = null;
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

    /* --- panel hazır + aç --- */
    for (let i = 0; i < 40; i++) {
      if (await client.eval(`!!document.querySelector('#pose3dPanel')`)) break;
      await sleep(500);
    }
    /* İlk açılış rehberi (#poseGuide) canvas'ı kapatır: fare olayları
       rehbere gider. Rehberi kapat (Esc) — gerçek kullanıcı da okuduktan
       sonra kapatır; test sürüklemeleri için kapalı olmalı. */
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(400);
    await client.eval(`(() => {
      const guide = document.getElementById('poseGuide');
      if (guide && !guide.hidden) { const close = document.getElementById('poseGuideClose'); if (close) close.click(); }
      return 1;
    })()`);
    await sleep(300);
    /* İlk açılışta "kayıt modu seç" ekranı (#persistenceWelcome) tüm
       pencereyi kaplıyor ve panel açılışını engelliyor. Ekranın gösterilme
       zamanı init ile yarışıyor: gizli kalana kadar döngüde geç (otomatik
       kip + Continue — kullanıcının ilk akışı). */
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
    /* Gerçek kullanıcı yolu: mod sekmesi (3D Poz) tıklaması. */
    await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
    /* İlk açılış rehberi (#poseGuide) canvas'ı kapatır: Esc ile geç. */
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(400);
    await client.eval(`(() => {
      const guide = document.getElementById('poseGuide');
      if (guide && !guide.hidden) { const close = document.getElementById('poseGuideClose'); if (close) close.click(); }
      return 1;
    })()`);
    await sleep(400);
    for (let i = 0; i < 80; i++) {
      await sleep(500);
      if (await client.eval(`!!window.__pose3dDebug`)) break;
    }
    const debugReady = await client.eval(`!!window.__pose3dDebug`);
    check('T1 motor hazır (panel açıldı, rig yüklendi)', !!debugReady && (await client.eval(`(window.__pose3dDebug.bones||[]).length`)) > 10,
      `kemik=${debugReady ? await client.eval(`(window.__pose3dDebug.bones||[]).length`) : 'yok'}`);

    /* --- yardımcılar: ekran koordinatı + rig ölçümleri --- */
    await client.eval(`(() => {
      const d = window.__pose3dDebug;
      const scratch = d.camera.position.clone();
      window.__screenOf = label => {
        const h = d.posing.handles.find(x => String(x.userData.label || '').toLowerCase().includes(label.toLowerCase()));
        if (!h) return null;
        const v = h.getWorldPosition(scratch).clone().project(d.camera);
        const r = document.querySelector('#pose3dCanvas').getBoundingClientRect();
        return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (-v.y * 0.5 + 0.5) * r.height };
      };
      window.__poseHash = () => {
        const bones = d.bones || [];
        let h = 0;
        for (const b of bones) {
          h = (h * 31 + Math.round(b.quaternion.x * 1e6) + Math.round(b.quaternion.y * 1e6) + Math.round(b.quaternion.z * 1e6)) % 1e9;
        }
        return h;
      };
      window.__rigMetrics = () => {
        const bones = d.bones || [];
        let nan = 0, badQ = 0;
        for (const b of bones) {
          const q = b.quaternion, p = b.position;
          if (!Number.isFinite(q.x + q.y + q.z + q.w) || !Number.isFinite(p.x + p.y + p.z)) { nan++; continue; }
          if (Math.abs(Math.hypot(q.x, q.y, q.z, q.w) - 1) > 0.3) badQ++;
        }
        /* uzuv çökmesi: zincirli halkalarda ilk–son kemik arası mesafe,
           toplam kemik uzunluğunun %40'ının altına düşerse "çöktü" say */
        let collapsed = 0, chains = 0;
        const collapsedLabels = [];
        const collapsedInfo = [];
        for (const h of d.posing.handles) {
          const chain = h.userData.chain;
          if (!chain || chain.length < 2) continue;
          chains++;
          let reach = 0;
          const pts = chain.map(b => { const p = b.getWorldPosition(d.camera.position.clone()); return p; });
          for (let i = 0; i < pts.length - 1; i++) reach += pts[i].distanceTo(pts[i + 1]);
          const actual = pts[0].distanceTo(pts[pts.length - 1]);
          if (reach > 1e-6 && actual / reach < 0.4) {
            collapsed++;
            collapsedLabels.push(h.userData.label + ':' + (actual / reach).toFixed(2));
            collapsedInfo.push({
              label: h.userData.label,
              chain: chain.map(b => b.name),
              world: pts.map(p => [p.x, p.y, p.z]),
              local: chain.map(b => [b.position.x, b.position.y, b.position.z]),
              mode: d.gizmo.mode,
              dragging: d.gizmo.dragging,
              solve: d.posing.lastSolve,
            });
          }
        }
        return { nan, badQ, bones: bones.length, chains, collapsed, collapsedLabels, collapsedInfo, lastSolve: d.posing.lastSolve || null };
      };
      window.__screenOfCanvas = label => {
        /* Halkanın ekran noktası canvas'ın ÜSTÜNDE mi? Panel düğmeleri
           halkayı kapatıyorsa fare oraya gider — o halkayı test hedefi yapma. */
        const base = window.__screenOf(label);
        if (!base) return null;
        const el = document.elementFromPoint(base.x, base.y);
        return (el && el.id === 'pose3dCanvas') ? base : null;
      };
      return 1;
    })()`);

    const metrics = () => client.eval(`window.__rigMetrics()`);
    const baseMetrics = await metrics();
    check('T1b temel rig sağlığı', baseMetrics.nan === 0 && baseMetrics.badQ === 0 && baseMetrics.bones > 10,
      `nan=${baseMetrics.nan} badQ=${baseMetrics.badQ} kemik=${baseMetrics.bones} zincir=${baseMetrics.chains}`);

    /* --- T1c: HALKALAR DOĞRU KEMİKLERE BAĞLI MI? ---
       (Regresyon: "El R" halkası sol elin yüzük parmağına bağlıydı —
        kullanıcı sağ eli tutup sürüklerken sol parmak bükülüyordu.) */
    const binding = JSON.parse(await client.eval(`JSON.stringify(window.__pose3dDebug.posing.handles
      .filter(h => h.userData.label)
      .map(h => ({ label: h.userData.label, bone: h.userData.bone?.name || '', chain: h.userData.chain?.length || 0, pole: h.userData.pole?.name || null })))`));
    const handR = binding.find(h => h.label === 'El R');
    const handL = binding.find(h => h.label === 'El L');
    check('T1c "El R" gerçek sağ el kemiğine bağlı', !!handR && handR.bone === 'mixamorigRightHand',
      `El R → ${handR ? handR.bone : 'yok'}`);
    const mainLimbs = ['El L', 'El R', 'Ayak L', 'Ayak R', 'Knee L', 'Knee R', 'Dirsek L', 'Dirsek R', 'Head', 'Waist', 'Omuz L', 'Omuz R'];
    const badMain = binding.filter(h => mainLimbs.includes(h.label) && /(index|middle|ring|pinky|thumb|toe)/i.test(h.bone));
    check('T1c ana uzuv halkaları parmak kemiğine takılmamış', badMain.length === 0,
      badMain.map(h => `${h.label}→${h.bone}`).join(', ') || 'temiz');
    const armPoles = binding.filter(h => (h.label === 'El L' || h.label === 'El R') && h.pole);
    check('T1c kol dirsek yönü (pole) çözümlü', armPoles.length === 2,
      `${armPoles.length}/2 kol pole'lu`);

    /* --- T2: ilk sürükleme kayboluyor mu? --- */
    const handRaw = await client.eval(`JSON.stringify(['el l','el r','ayak l','ayak r','head','waist'].map(l => window.__screenOfCanvas(l)).find(Boolean) || null)`);
    const handPos = JSON.parse(handRaw);
    if (handPos) {
      const p = handPos;
      const before = await client.eval(`window.__poseHash()`);
      await client.eval(`(() => {
        const posing = window.__pose3dDebug.posing;
        window.__objectChanges = 0;
        window.__originalObjectChange = posing.handleObjectChange;
        posing.handleObjectChange = function (...args) {
          window.__objectChanges++;
          return window.__originalObjectChange.apply(this, args);
        };
        return 1;
      })()`);
      await client.mouse('mousePressed', p.x, p.y);
      for (let i = 1; i <= 8; i++) await client.mouse('mouseMoved', p.x + i * 12, p.y + i * 6);
      await client.mouse('mouseReleased', p.x + 96, p.y + 48);
      await sleep(300);
      const after = await client.eval(`window.__poseHash()`);
      const objectChanges = await client.eval(`window.__objectChanges`);
      await client.eval(`(() => {
        const posing = window.__pose3dDebug.posing;
        posing.handleObjectChange = window.__originalObjectChange;
        delete window.__originalObjectChange;
        return 1;
      })()`);
      check('T2 ilk sürükleme poz veriyor (el halkası)', before !== after, `hash ${before} → ${after}`);
      check('T2 her pointermove tam bir objectChange üretir', objectChanges === 8,
        `8 hareket → ${objectChanges} çözüm`);
    } else {
      check('T2 el halkası bulundu', false, 'ekran koordinatı alınamadı');
    }

    /* --- T3: dirsek halkası uzvu katlatıyor mu? --- */
    const elbowRaw = await client.eval(`JSON.stringify(['dirsek','knee'].map(l => window.__screenOfCanvas(l)).find(Boolean) || null)`);
    const elbowPos = JSON.parse(elbowRaw);
    if (elbowPos) {
      const p = elbowPos;
      await client.mouse('mousePressed', p.x, p.y);
      for (let i = 1; i <= 10; i++) await client.mouse('mouseMoved', p.x + i * 14, p.y + i * 4);
      await client.mouse('mouseReleased', p.x + 140, p.y + 40);
      await sleep(300);
      const m = await metrics();
      check('T3 dirsek sürüklemesi uzvu katlamıyor', m.collapsed === 0 && m.nan === 0,
        `çöken zincir=${m.collapsed}/${m.chains} nan=${m.nan}`);
    } else {
      check('T3 dirsek halkası bulundu', false, 'ekran koordinatı alınamadı');
    }

    /* --- T4: gerçek torture — rastgele fare sürüklemeleri --- */
    /* Yarıda kesilen sürükleme takılı kalmamalı. */
    const cancelPos = JSON.parse(await client.eval(`JSON.stringify(window.__screenOfCanvas('el l') || window.__screenOfCanvas('waist') || null)`));
    if (cancelPos) {
      await client.mouse('mousePressed', cancelPos.x, cancelPos.y);
      await client.mouse('mouseMoved', cancelPos.x + 24, cancelPos.y + 8);
      const draggingBefore = await client.eval(`window.__pose3dDebug.gizmo.dragging`);
      await client.eval(`(() => {
        const canvas = document.querySelector('#pose3dCanvas');
        canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, button: 0, bubbles: true }));
        return 1;
      })()`);
      await sleep(100);
      const cancelState = JSON.parse(await client.eval(`JSON.stringify({
        dragging: window.__pose3dDebug.gizmo.dragging,
        session: !!window.__pose3dDebug.posing._dragSession,
      })`));
      check('T3c pointercancel sürükleme oturumunu kapatır', draggingBefore && !cancelState.dragging && !cancelState.session,
        `önce=${draggingBefore} sonra=${cancelState.dragging} oturum=${cancelState.session}`);
      await client.mouse('mouseReleased', cancelPos.x + 24, cancelPos.y + 8);
    } else {
      check('T3c pointercancel için halka bulundu', false, 'ekran koordinatı yok');
    }

    const canvas = JSON.parse(await client.eval(`(() => {
      const r = document.querySelector('#pose3dCanvas').getBoundingClientRect();
      return JSON.stringify({ x: r.x, y: r.y, w: r.width, h: r.height });
    })()`));
    let seed = 987654321;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    let worst = { nan: 0, badQ: 0, collapsed: 0 };
    for (let round = 0; round < 24; round++) {
      /* %60 hedef sürükleme (halka üstünden), %40 canvas üstü rastgele */
      const targeted = rnd() < 0.6;
      let px, py;
      if (targeted) {
        const labels = ['el l', 'el r', 'ayak l', 'ayak r', 'dirsek', 'knee', 'head', 'waist', 'omuz'];
        const label = labels[Math.floor(rnd() * labels.length)];
        const pos = JSON.parse(await client.eval(`JSON.stringify(window.__screenOfCanvas(${JSON.stringify(label)}) || null)`));
        if (!pos) { round--; continue; }
        px = pos.x; py = pos.y;
      } else {
        px = canvas.x + canvas.w * (0.2 + rnd() * 0.6);
        py = canvas.y + canvas.h * (0.2 + rnd() * 0.6);
      }
      await client.mouse('mousePressed', px, py);
      for (let step = 0; step < 6; step++) {
        await client.mouse('mouseMoved', px + (rnd() - 0.5) * 260, py + (rnd() - 0.5) * 260);
        await sleep(20);
      }
      await client.mouse('mouseReleased', px, py);
      const m = await metrics();
      if (m.collapsed > 0) console.log('    round=' + round + ' çöken=' + m.collapsedLabels.join(', ') + ' bilgi=' + JSON.stringify(m.collapsedInfo));
      worst.nan = Math.max(worst.nan, m.nan);
      worst.badQ = Math.max(worst.badQ, m.badQ);
      worst.collapsed = Math.max(worst.collapsed, m.collapsed);
      if (m.nan > 0 || m.collapsed > 0) break;
    }
    check('T4 24 tur torture sonrası rig sağlam', worst.nan === 0 && worst.badQ === 0 && worst.collapsed === 0,
      `en kötü: nan=${worst.nan} badQ=${worst.badQ} çöken=${worst.collapsed}`);

    /* --- T5: undo/redo fırtınası --- */
    for (let i = 0; i < 12; i++) {
      await client.eval(`(() => { const d = window.__pose3dDebug; d.posing.undo?.(); return 1; })()`).catch(() => {});
      await sleep(50);
    }
    for (let i = 0; i < 6; i++) {
      await client.eval(`(() => { const d = window.__pose3dDebug; d.posing.redo?.(); return 1; })()`).catch(() => {});
      await sleep(50);
    }
    const m5 = await metrics();
    check('T5 undo/redo fırtınası sonrası rig sağlam', m5.nan === 0 && m5.badQ === 0,
      `nan=${m5.nan} badQ=${m5.badQ} çöken=${m5.collapsed}`);

    /* --- T6: gerçek karakter manager'ı ile değiştirme --- */
    const before6 = await metrics();
    const activated6 = await client.eval(`(() => {
      const d = window.__pose3dDebug;
      return d.characterManager.activate('male');
    })()`);
    await sleep(800);
    const after6 = await metrics();
    const active6 = await client.eval(`window.__pose3dDebug.activeCharacterId`);
    check('T6 karakter değişimi rig\'i bozmuyor', activated6 === true && active6 === 'male'
      && after6.nan === 0 && after6.badQ === 0 && after6.bones > 10,
      `aktif=${active6} · nan=${after6.nan} badQ=${after6.badQ} kemik ${before6.bones}→${after6.bones} çöken=${after6.collapsed}`);

    /* --- T7: gerçek ölçek köprüsü --- */
    await client.eval(`(() => { const d = window.__pose3dDebug; d.viewport.pipeline.setQuality('low'); return 1; })()`).catch(() => {});
    const scaled7 = await client.eval(`(() => {
      const d = window.__pose3dDebug;
      const id = d.activeCharacterId;
      return d.characterManager.setScale(id, 5);
    })()`);
    await sleep(500);
    const m7 = await metrics();
    const scale7 = await client.eval(`window.__pose3dDebug.characterManager.getScale(window.__pose3dDebug.activeCharacterId)`);
    check('T7 ölçek değişiminde rig sağlam', scaled7 === 5 && scale7 === 5
      && m7.nan === 0 && m7.badQ === 0 && m7.collapsed === 0,
      `ölçek=${scale7} · nan=${m7.nan} badQ=${m7.badQ} çöken=${m7.collapsed}/${m7.chains}`);
    await client.eval(`window.__pose3dDebug.characterManager.setScale(window.__pose3dDebug.activeCharacterId, 1)`);

    /* --- T8: boşta kıpırdamıyor --- */
    const idleA = await client.eval(`window.__poseHash()`);
    await sleep(2000);
    const idleB = await client.eval(`window.__poseHash()`);
    check('T8 boşta rig hiç kıpırdamıyor', idleA === idleB, `hash ${idleA} → ${idleB}`);

    /* --- T9: hatalar --- */
    const fatal = client.events.filter(e => e[0] === 'exception');
    check('T9 sayfa istisnası yok', fatal.length === 0, fatal.slice(0, 2).map(e => e[1]).join(' | '));

    /* --- T10: küçük ekranda 3D açılışı (kullanıcı raporu) --- */
    try {
      await client.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
      await sleep(600);
      /* sekmeyle kapat-aç (gerçek kullanıcı yolu) */
      await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
      await sleep(900);
      await client.eval(`document.getElementById('mode3dBtn').click(); 1`);
      await sleep(2500);
      const small = JSON.parse(await client.eval(`(() => {
        const panel = document.querySelector('#pose3dPanel');
        const canvas = document.querySelector('#pose3dCanvas');
        const pr = panel.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
        const overlay = document.elementFromPoint(cr.left + cr.width/2, cr.top + cr.height/2);
        return JSON.stringify({
          panelW: Math.round(pr.width), panelH: Math.round(pr.height), hidden: panel.hidden,
          canvasW: Math.round(cr.width), canvasH: Math.round(cr.height),
          overlay: overlay ? overlay.id || overlay.tagName : 'none',
        });
      })()`));
      check('T10 küçük ekranda (720×540) 3D açılıyor ve canvas görünür',
        !small.hidden && small.canvasW > 100 && small.canvasH > 100 && small.overlay === 'pose3dCanvas',
        `panel=${small.panelW}×${small.panelH} canvas=${small.canvasW}×${small.canvasH} üstte=${small.overlay}`);
      const smallDrag = JSON.parse(await client.eval(`JSON.stringify(window.__pose3dDebug.posing.handles.map(h => {
        const v = h.getWorldPosition(window.__pose3dDebug.camera.position.clone()).clone().project(window.__pose3dDebug.camera);
        const r = document.querySelector('#pose3dCanvas').getBoundingClientRect();
        const x = r.left + (v.x*0.5+0.5)*r.width, y = r.top + (-v.y*0.5+0.5)*r.height;
        const el = document.elementFromPoint(x, y);
        return el && el.id === 'pose3dCanvas' ? h.userData.label : null;
      }).filter(Boolean))`));
      check('T10 küçük ekranda sürüklenebilir halkalar var', smallDrag.length > 0, `${smallDrag.length} halka`);
    } catch (e) {
      check('T10 küçük ekran testi', false, e.message);
    }

    console.log(`\nTORTURE ÖZET: ${pass} geçti, ${fail} başarısız`);
    if (fail > 0) process.exitCode = 1;
  } catch (err) {
    console.error('TORTURE HATA:', err.message);
    process.exitCode = 1;
  } finally {
    try { client && client.ws.close(); } catch { /* yoksay */ }
    app.kill();
  }
}

main();