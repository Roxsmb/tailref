'use strict';

/* Repeatable real Electron profile. Works on pre-profiler revisions too,
   so the same script can collect before/after samples from two worktrees. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(process.env.TAILREF_APP_ROOT || path.join(__dirname, '..'));
const CURRENT_ROOT = path.resolve(__dirname, '..');
const APP_PORT = Number(process.env.TAILREF_PORT || 5317);
const DEBUG_PORT = Number(process.env.TAILREF_DEBUG_PORT || 9451);
const DURATION_MS = Math.max(500, Number(process.env.TAILREF_PROFILE_MS || 5000));
const MODE = process.env.TAILREF_PROFILE_MODE === 'all' ? 'all' : 'simple';
const OUTPUT = process.env.TAILREF_PROFILE_OUTPUT || '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class Client {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 30000);
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result?.result?.value;
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}

async function main() {
  const electron = process.env.TAILREF_ELECTRON
    || path.join(CURRENT_ROOT, 'node_modules', 'electron', 'dist', 'electron');
  if (!fs.existsSync(electron)) throw new Error(`Electron not found: ${electron}`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-profile-'));
  const app = spawn(electron, ['.', `--remote-debugging-port=${DEBUG_PORT}`, '--no-sandbox'], {
    cwd: ROOT,
    env: { ...process.env, TailRef_USER_DATA: userDataDir, TailRef_PORT: String(APP_PORT), TailRef_TEST_SCREEN: '3', TailRef_E2E: '1' },
    stdio: 'ignore',
  });
  let client = null;
  try {
    let page = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        page = pages.find(item => item.type === 'page' && item.url.includes(`:${APP_PORT}`));
        if (page) break;
      } catch { /* waiting */ }
      await sleep(200);
    }
    if (!page) throw new Error('Application page not found');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    client = new Client(ws);
    await client.send('Runtime.enable');
    await client.send('Performance.enable').catch(() => {});

    for (let attempt = 0; attempt < 100; attempt++) {
      const welcome = await client.eval(`(() => { const w=document.getElementById('persistenceWelcome'); if(w&&!w.hidden){(w.querySelector('.pwOption[data-mode="auto"]')||w.querySelector('.pwOption'))?.click();document.getElementById('pwContinue')?.click();} return !w||w.hidden; })()`).catch(() => false);
      if (welcome && attempt > 2) break;
      await sleep(200);
    }
    await client.eval(`document.getElementById('mode3dBtn').click();1`);
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await client.eval(`!!window.__pose3dDebug`)) break;
      await sleep(200);
    }
    if (!await client.eval(`!!window.__pose3dDebug`)) throw new Error('3D engine not ready');

    await client.eval(`(() => {
      const d=window.__pose3dDebug;
      d.posing.setDetail?.(${JSON.stringify(MODE)});
      d.posing.setVisible?.(true);
      d.panelController.perfSetManual?.('medium');
      d.panelController.applyQuality?.('medium','profile');
      d.pipeline.setQuality?.('medium');
      window.__profileLongTasks=[];
      window.__profileLongTaskSupported=false;
      try { window.__profileLongTaskObserver=new PerformanceObserver(list=>{for(const e of list.getEntries())window.__profileLongTasks.push({startTime:e.startTime,duration:e.duration,name:e.name||'longtask'});});window.__profileLongTaskObserver.observe({type:'longtask',buffered:false});window.__profileLongTaskSupported=true; }catch(e){}
      return true;
    })()`);
    await sleep(1200);

    const setup = await client.eval(`(() => {
      const vp=window.__pose3dDebug.viewport;
      vp.resetProfile?.();
      if(!vp.resetProfile)vp._renderTimes.length=0;
      window.__profileLongTasks.length=0;
      window.__profileRendered=0;
      window.__profileOff=vp.onRender(()=>window.__profileRendered++);
      window.__profileStart=performance.now();
      window.__profileIv=setInterval(()=>vp.invalidate(),15);
      return true;
    })()`);
    if (!setup) throw new Error('Profile setup failed');
    await sleep(DURATION_MS);

    const result = await client.eval(`(() => {
      const d=window.__pose3dDebug,vp=d.viewport,r=vp.renderer,times=vp._renderTimes||[];
      clearInterval(window.__profileIv);window.__profileOff?.();window.__profileLongTaskObserver?.disconnect();
      const now=performance.now(),start=window.__profileStart,span=times.length>1?times[times.length-1]-times[0]:0;
      const intervals=[];for(let i=1;i<times.length;i++){const v=times[i]-times[i-1];if(v>0&&v<1000)intervals.push(v);}
      const native=vp.getProfile?.(${DURATION_MS})||null;
      const tasks=(window.__profileLongTasks||[]).concat(vp._longTasks||[]);
      const unique=[];for(const t of tasks){if(!unique.some(u=>u.startTime===t.startTime&&u.duration===t.duration))unique.push(t);}
      const memory=r.info.memory||{},render=r.info.render||{};
      const frameP95=${percentile.toString()}(intervals,.95);
      return {
        appRoot:${JSON.stringify(ROOT)},mode:${JSON.stringify(MODE)},durationMs:${DURATION_MS},quality:d.pipeline.quality,
        samples:times.length,rendered:window.__profileRendered,
        fps:span>0?(times.length-1)/(span/1000):(window.__profileRendered||0)/((now-start)/1000),
        frameP50Ms:${percentile.toString()}(intervals,.5),frameP95Ms:frameP95,frameMaxMs:intervals.length?Math.max(...intervals):0,
        renderAvgMs:native?.renderAvgMs??null,renderP95Ms:native?.renderP95Ms??null,renderMaxMs:native?.renderMaxMs??null,
        longTasksSupported:window.__profileLongTaskSupported||native?.longTasksSupported||false,longTaskCount:unique.length,longestLongTaskMs:unique.length?Math.max(...unique.map(t=>t.duration)):0,longTasks:unique,
        drawCalls:render.calls??0,triangles:render.triangles??0,geometryCount:memory.geometries??0,textureCount:memory.textures??0,programCount:r.info.programs?.length??0,
        gpuMemory:native?.gpuMemory??null,jsHeapUsedMB:performance.memory?performance.memory.usedJSHeapSize/1048576:null,
        controllers:d.posing.handles.length,nativeProfile:native
      };
    })()`);
    const [performance, dom] = await Promise.allSettled([
      client.send('Performance.getMetrics'),
      client.send('Memory.getDomCounters'),
    ]);
    const browser = await browserCommand(DEBUG_PORT, 'SystemInfo.getInfo').catch(() => null);
    const processes = await browserCommand(DEBUG_PORT, 'SystemInfo.getProcessInfo').catch(() => null);
    if (result) {
      result.performanceMetrics = performance.status === 'fulfilled' ? performance.value.metrics : null;
      result.gpuSystemInfo = browser?.gpu || null;
      result.processInfo = processes || null;
      result.domCounters = dom.status === 'fulfilled' ? dom.value : null;
    }
    const json = JSON.stringify(result, null, 2);
    if (OUTPUT) fs.writeFileSync(OUTPUT, json + '\n');
    console.log(json);
  } finally {
    try { client?.ws.close(); } catch { /* ignore */ }
    app.kill();
  }
}

async function browserCommand(port, method, params = {}) {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const id = 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error(`CDP timeout: ${method}`)); }, 5000);
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      clearTimeout(timer); ws.close();
      message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
