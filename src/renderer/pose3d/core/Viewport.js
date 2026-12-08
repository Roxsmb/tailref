import * as THREE from '../../vendor/three.module.js';
import { OutlineEffect } from '../../vendor/OutlineEffect.js';

/* Sahne ve renderer'ın tek sahibi. Diğer modüller renderer'ı ödünç alır. */
export class Viewport {
  constructor({ canvas, pixelRatio = 2 }) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, pixelRatio));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.65;
    /* Multi-pass Outline/PostProcessing'te toplam draw call/triangle sayısı
       korunur; her pass'te renderer sayacını sıfırlamayız. */
    this.renderer.info.autoReset = false;

    this.outline = new OutlineEffect(this.renderer, {
      defaultThickness: 0.004,
      defaultColor: [0, 0, 0],
      defaultAlpha: 1,
      defaultKeepAlive: true,
    });

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100);
    this.camera.position.set(2.8, 1.7, 4.2);
    this.scene.add(this.camera);
    this.pipeline = null;

    this._frameHooks = new Set();
    /* Render SONRASI kancalar: otomatik kalite gözcüsü yalnız gerçekten
       çizilen kareleri saymalı; rAF poll'ları (boşta 140ms adımları)
       FPS'i düşük göstermesin. */
    this._renderHooks = new Set();
    /* Teşhis paneli (Ctrl+Alt+P): çizilen karelerin zaman damgaları
       (son 300 kare). Kare başına tek dizi push'u — ölçümün kendisi
       ölçülebilir yükün altında kalır. */
    this._renderTimes = [];
    /* Gerçek frame p95 + long-task ölçümü. Frame interval'leri boştaki
       >1sn kareleri ayrı tutar; on-demand rendering FPS'i bozmaz. */
    this._renderDurationSamples = [];
    this._longTasks = [];
    this._longTasksSupported = false;
    this._longTaskObserver = null;
    this._profileStartedAt = performance.now();
    try {
      if (typeof PerformanceObserver !== 'undefined') {
        this._longTaskObserver = new PerformanceObserver(list => {
          list.getEntries().forEach(entry => {
            this._longTasks.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name || 'longtask' });
            if (this._longTasks.length > 200) this._longTasks.splice(0, this._longTasks.length - 200);
          });
        });
        this._longTaskObserver.observe({ type: 'longtask', buffered: true });
        this._longTasksSupported = true;
      }
    } catch { this._longTaskObserver = null; }
    this._raf = 0;
    this._idleTimer = 0;
    this._inStep = false;
    this._wantNextRaf = false;
    this._resizeHooks = new Set();
    this._cameraHooks = new Set();
    this._dirty = true;
    this._running = false;
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(canvas);
    this._onWindowResize = () => this.resize();
    window.addEventListener('resize', this._onWindowResize);
    this.resize();
  }

  /* Kare başına çalışacak güncelleme (controls, controller takibi…). */
  onFrame(fn) { this._frameHooks.add(fn); return () => this._frameHooks.delete(fn); }

  /** Çizilen her karenin hemen ardından çağrılır (boşta poll sayılmaz). */
  onRender(fn) { this._renderHooks.add(fn); return () => this._renderHooks.delete(fn); }

  onResize(fn) { this._resizeHooks.add(fn); return () => this._resizeHooks.delete(fn); }

  onCameraChange(fn) { this._cameraHooks.add(fn); return () => this._cameraHooks.delete(fn); }

  setCamera(camera) {
    if (this.camera === camera) return;
    this.camera = camera;
    if (!camera.parent) this.scene.add(camera);
    this._cameraHooks.forEach(fn => fn(camera));
    this.resize(true);
  }

  invalidate() {
    this._dirty = true;
    if (!this._running) return;
    if (this._inStep) this._wantNextRaf = true;   /* kare zarında: akış devam */
    else if (this._scheduleFrame) this._scheduleFrame();
  }

  start() {
    if (this._running) return;
    this._running = true;
    /* Talep-temelli döngü: dirty yoksa rAF zinciri kırılır, 140ms poll'e
       iner; invalidate() anında rAF'e döner. Bir hook/render hatası
       zamanlayıcıyı kalıcı olarak öldüremez. */
    const step = () => {
      this._raf = 0;
      this._inStep = true;
      this._wantNextRaf = false;
      try {
        this._frameHooks.forEach(fn => {
          try { fn(); } catch (error) { console.warn('3D kare kancası hatası', error); }
        });
        if (this._dirty && !document.hidden) {
          this._dirty = false;
          this.renderFrame();
        }
      } catch (error) {
        console.error('3D kare çizilemedi', error);
      } finally {
        this._inStep = false;
        if (!this._running) return;
        this._idleCheckClear();
        if (this._wantNextRaf) this._raf = requestAnimationFrame(step);
        else this._idleTimer = setTimeout(step, 140);
      }
    };
    this._idleCheckClear = () => {
      if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = 0; }
    };
    this._scheduleFrame = () => {
      this._idleCheckClear();
      if (!this._raf) this._raf = requestAnimationFrame(step);
    };
    this._raf = requestAnimationFrame(step);
  }

  stop() {
    this._running = false;
    this._idleCheckClear?.();
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  renderFrame() {
    const startedAt = performance.now();
    let completed = false;
    this.renderer.info.reset();
    try {
      /* Birden fazla scene pass'i olsa bile gölge yalnız ilk pass'te üretilir. */
      if (this.renderer.shadowMap.enabled) this.renderer.shadowMap.needsUpdate = true;
      if (this.pipeline && this.pipeline.enabled) this.pipeline.render();
      else this.outline.render(this.scene, this.camera);
      const times = this._renderTimes;
      times.push(performance.now());
      if (times.length > 300) times.shift();
      this._renderHooks.forEach(fn => {
        try { fn(); } catch (error) { console.warn('render kancası hatası', error); }
      });
      completed = true;
    } finally {
      if (completed) this._recordRenderSample(startedAt);
    }
  }

  _recordRenderSample(startedAt) {
    const endedAt = performance.now();
    this._renderDurationSamples.push({ at: endedAt, duration: Math.max(0, endedAt - startedAt) });
    if (this._renderDurationSamples.length > 300) this._renderDurationSamples.shift();
  }

  resetProfile() {
    this._renderTimes.length = 0;
    this._renderDurationSamples.length = 0;
    this._longTasks.length = 0;
    this._profileStartedAt = performance.now();
  }

  /** CPU render + scheduling p95, GPU sayaçları ve long-task raporu. */
  getProfile(windowMs = 5000) {
    const now = performance.now();
    const since = Math.max(this._profileStartedAt, now - Math.max(1, windowMs));
    const times = this._renderTimes.filter(value => value >= since);
    const durations = this._renderDurationSamples.filter(sample => sample.at >= since).map(sample => sample.duration);
    const intervals = [];
    for (let i = 1; i < times.length; i++) {
      const interval = times[i] - times[i - 1];
      if (interval > 0 && interval < 1000) intervals.push(interval);
    }
    const span = times.length > 1 ? times[times.length - 1] - times[0] : 0;
    const fps = span > 0 ? (times.length - 1) / (span / 1000) : 0;
    const memory = this.renderer?.info?.memory || {};
    const render = this.renderer?.info?.render || {};
    const longTasks = this._longTasks.filter(entry => entry.startTime + entry.duration >= since).map(entry => ({ ...entry }));
    return {
      generatedAt: now,
      windowMs,
      samples: times.length,
      fps,
      frameP50Ms: percentile(intervals, 0.5),
      frameP95Ms: percentile(intervals, 0.95),
      frameMaxMs: intervals.length ? Math.max(...intervals) : 0,
      renderAvgMs: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0,
      renderP95Ms: percentile(durations, 0.95),
      renderMaxMs: durations.length ? Math.max(...durations) : 0,
      longTasksSupported: this._longTasksSupported,
      longTaskCount: longTasks.length,
      longestLongTaskMs: longTasks.length ? Math.max(...longTasks.map(entry => entry.duration)) : 0,
      longTasks,
      drawCalls: render.calls ?? 0,
      triangles: render.triangles ?? 0,
      geometryCount: memory.geometries ?? 0,
      textureCount: memory.textures ?? 0,
      programCount: this.renderer?.info?.programs?.length ?? 0,
      gpuMemory: this.readGpuMemory(),
    };
  }

  readGpuMemory() {
    const result = { supported: false, dedicatedKB: null, totalAvailableKB: null, currentAvailableKB: null, usedKB: null };
    try {
      const gl = this.renderer?.getContext?.();
      const extension = gl?.getExtension?.('WEBGL_memory_info');
      if (!gl || !extension) return result;
      const read = key => { try { return Number(gl.getParameter(extension[key])); } catch { return null; } };
      const dedicatedKB = read('GPU_MEMORY_INFO_DEDICATED_VIDMEM_NVX');
      const totalAvailableKB = read('GPU_MEMORY_INFO_TOTAL_AVAILABLE_MEMORY_NVX');
      const currentAvailableKB = read('GPU_MEMORY_INFO_CURRENT_AVAILABLE_MEMORY_NVX');
      const valid = value => Number.isFinite(value) && value >= 0;
      return {
        supported: valid(dedicatedKB) || valid(totalAvailableKB) || valid(currentAvailableKB),
        dedicatedKB: valid(dedicatedKB) ? dedicatedKB : null,
        totalAvailableKB: valid(totalAvailableKB) ? totalAvailableKB : null,
        currentAvailableKB: valid(currentAvailableKB) ? currentAvailableKB : null,
        usedKB: valid(dedicatedKB) && valid(currentAvailableKB) ? Math.max(0, dedicatedKB - currentAvailableKB) : null,
      };
    } catch { return result; }
  }

  resize(force = false) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    /* Gizli canvas 0×0 olur: son geçerli boyutu ve GPU hedeflerini koru. */
    if (!width || !height) return;
    if (!force && width === this._cssWidth && height === this._cssHeight) return;
    this._cssWidth = width;
    this._cssHeight = height;
    this.renderer.setSize(width, height, false);
    if (this.camera.isPerspectiveCamera) {
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    }
    this._resizeHooks.forEach(fn => fn(width, height));
    this.invalidate();
  }

  dispose() {
    this.stop();
    this._resizeObserver.disconnect();
    window.removeEventListener('resize', this._onWindowResize);
    this._frameHooks.clear();
    this._renderHooks.clear();
    this._resizeHooks.clear();
    this._cameraHooks.clear();
    this.outline.dispose?.();
    this._longTaskObserver?.disconnect?.();
    this._longTaskObserver = null;
    this._longTasks.length = 0;
    this.renderer.dispose();
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}
