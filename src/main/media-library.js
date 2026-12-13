'use strict';

/* TailRef — managed video asset library.
   ------------------------------------------------------------------
   The renderer never sees a filesystem path. Imported originals are
   copied into <userData>/Media/sources/<sha256>.<ext>; a transcode proxy
   and a poster live next to them. The content hash is the asset id, so
   importing the same file twice reuses one copy and one proxy.

   HTTP surface (same loopback origin as the app):
     /__media/source/<id>   original bytes
     /__media/proxy/<id>    H.264/AAC MP4 proxy
     /__media/poster/<id>   JPEG poster

   All routes implement byte ranges (206) for MP4 seeking. No user
   supplied path is ever used by the route; ids are looked up in the
   in-memory manifest. The module has no Electron dependency, so the
   whole import/transcode/cache surface is testable with plain Node. */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const {
  LIMITS,
  VIDEO_FORMATS,
  CONTAINER_IDS,
  VIDEO_EXTENSIONS,
  ERROR_CODES,
  detectContainer,
  defaultExtension,
  mimeFor,
  nativePlayback,
} = require('./video-formats');
const {
  resolveTool,
  runProcess,
  probeVideoFile,
  buildProxyArgs,
  buildPosterArgs,
  parseProgressLine,
} = require('./video-tools');
const { createAtomicWriter } = require('./atomic-write');

const MANIFEST_VERSION = 1;
const ID_RE = /^[a-f0-9]{64}$/;
const MEDIA_ROUTE_RE = /^\/__media\/(source|proxy|poster)\/([a-f0-9]{64})$/;
const HEAD_BYTES = 64 * 1024;
const writeFileAtomic = createAtomicWriter();

function randomToken() {
  return crypto.randomBytes(10).toString('hex');
}

function safeName(value) {
  const base = path.basename(String(value || 'video'));
  return base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || 'video';
}

function isHexId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

/** Parses a single HTTP Range header. Returns null when there is no range,
    { invalid:true } for a malformed/unsatisfiable range, or {start,end}. */
function parseRangeHeader(value, size) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match) return { invalid: true };
  const sizeNumber = Number(size);
  if (!Number.isFinite(sizeNumber) || sizeNumber < 0) return { invalid: true };
  let start;
  let end;
  if (match[1] === '' && match[2] === '') return { invalid: true };
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, sizeNumber - suffix);
    end = sizeNumber - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? sizeNumber - 1 : Number(match[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 ||
      end < start || start >= sizeNumber) {
    return { invalid: true };
  }
  end = Math.min(end, sizeNumber - 1);
  return { start, end };
}

function assetMeta(asset) {
  return asset && asset.meta && typeof asset.meta === 'object' ? asset.meta : {};
}

function publicAsset(asset) {
  if (!asset) return null;
  return {
    id: asset.id,
    name: asset.name,
    container: asset.container,
    mime: asset.mime,
    ext: asset.ext,
    size: asset.size,
    meta: assetMeta(asset),
    native: asset.native || nativePlayback(asset.container, assetMeta(asset)),
    urls: {
      source: `/__media/source/${asset.id}`,
      proxy: `/__media/proxy/${asset.id}`,
      poster: `/__media/poster/${asset.id}`,
    },
  };
}

class MediaLibrary {
  constructor(options = {}) {
    this.root = path.resolve(String(options.root || ''));
    this.sourcesDir = path.join(this.root, 'sources');
    this.proxiesDir = path.join(this.root, 'proxies');
    this.postersDir = path.join(this.root, 'posters');
    this.tmpDir = path.join(this.root, 'tmp');
    this.manifestFile = path.join(this.root, 'index.json');
    this.ffmpegPath = options.ffmpegPath || resolveTool('ffmpeg', options);
    this.ffprobePath = options.ffprobePath || resolveTool('ffprobe', options);
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.logger = options.logger || console;
    this.manifest = { version: MANIFEST_VERSION, assets: {} };
    this.ready = false;
    this.jobs = new Map();
    this.jobByAsset = new Map();
    this.queue = [];
    this.active = 0;
    this.posterInFlight = new Map();
    this.posterChains = new Map();
    this.importChains = new Map();
    this.jobWaiters = new Map();
  }

  async init() {
    if (this.ready) return this;
    for (const dir of [this.root, this.sourcesDir, this.proxiesDir, this.postersDir, this.tmpDir]) {
      await fs.promises.mkdir(dir, { recursive: true });
    }
    await this._loadManifest();
    /* Interrupted jobs left partial files behind; clear only our scratch dir. */
    try {
      for (const name of await fs.promises.readdir(this.tmpDir)) {
        await fs.promises.rm(path.join(this.tmpDir, name), { force: true, recursive: true });
      }
    } catch { /* scratch cleanup is best effort */ }
    this.ready = true;
    return this;
  }

  async _loadManifest() {
    let parsed = null;
    let text = '';
    try {
      text = await fs.promises.readFile(this.manifestFile, 'utf8');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (text) {
      /* A corrupt index must never be replaced by an empty library on the
         next import: that would orphan every managed source on disk. */
      parsed = JSON.parse(text);
      if (!parsed || parsed.version !== MANIFEST_VERSION ||
          !parsed.assets || typeof parsed.assets !== 'object' || Array.isArray(parsed.assets)) {
        throw new Error('Invalid video media manifest');
      }
    }
    const assets = parsed ? parsed.assets : {};
    const clean = {};
    for (const [id, asset] of Object.entries(assets)) {
      if (!isHexId(id) || !asset || asset.id !== id) {
        throw new Error('Invalid video media manifest entry');
      }
      const container = VIDEO_FORMATS[asset.container] ? asset.container : '';
      if (!container) throw new Error('Unknown video container in media manifest');
      clean[id] = {
        id,
        name: safeName(asset.name),
        container,
        ext: defaultExtension(container),
        mime: mimeFor(container),
        size: Math.max(0, Number(asset.size) || 0),
        createdAt: Number(asset.createdAt) || Date.now(),
        meta: asset.meta && typeof asset.meta === 'object' ? asset.meta : {},
        native: asset.native && typeof asset.native === 'object'
          ? asset.native
          : nativePlayback(container, asset.meta || {}),
      };
    }
    this.manifest = { version: MANIFEST_VERSION, assets: clean };
  }

  async _saveManifest() {
    writeFileAtomic(this.manifestFile, JSON.stringify(this.manifest));
  }

  sourcePath(asset) {
    return path.join(this.sourcesDir, `${asset.id}.${asset.ext}`);
  }

  proxyPath(asset) {
    return path.join(this.proxiesDir, `${asset.id}.mp4`);
  }

  posterPath(asset) {
    return path.join(this.postersDir, `${asset.id}.jpg`);
  }

  async _exists(file) {
    try {
      const stat = await fs.promises.stat(file);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  getAsset(id) {
    return isHexId(id) ? (this.manifest.assets[id] || null) : null;
  }

  getConfig() {
    return {
      limits: { ...LIMITS },
      extensions: VIDEO_EXTENSIONS.slice(),
      formats: CONTAINER_IDS.map(id => {
        const format = VIDEO_FORMATS[id];
        return {
          id,
          label: format.label,
          extensions: format.extensions.slice(),
          mime: format.mime,
          native: format.nativeVideo.length > 0,
        };
      }),
    };
  }

  _error(code, detail) {
    /* Raw ffprobe/ffmpeg/filesystem messages can contain local paths. Keep
       them in the main-process log; IPC returns only stable reason codes. */
    if (detail) this.logger.warn(`[video] ${code}:`, String(detail).slice(0, 400));
    return { ok: false, code };
  }

  async _readHead(file, length = HEAD_BYTES) {
    const handle = await fs.promises.open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const result = await handle.read(buffer, 0, length, 0);
      return buffer.subarray(0, result.bytesRead);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async _stagePath(sourcePath, destExt) {
    const tmp = path.join(this.tmpDir, `${randomToken()}.${destExt}`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const input = fs.createReadStream(sourcePath);
      const output = fs.createWriteStream(tmp, { flags: 'wx' });
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { input.destroy(); } catch { /* already closed */ }
        try { output.destroy(); } catch { /* already closed */ }
        fs.promises.rm(tmp, { force: true }).finally(() => reject(error));
      };
      input.on('error', fail);
      output.on('error', fail);
      input.on('data', chunk => {
        hash.update(chunk);
        bytes += chunk.length;
        /* stat.size is only a hint for recordings/growing files. Enforce the
           hard ceiling while streaming and remove the staged overflow. */
        if (bytes > LIMITS.MAX_SOURCE_BYTES) {
          const error = new Error('Video source exceeds the import limit');
          error.code = ERROR_CODES.TOO_LARGE;
          fail(error);
        }
      });
      input.on('end', () => { /* output finish follows */ });
      output.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      input.pipe(output);
    });
    return { tmp, id: hash.digest('hex'), bytes };
  }

  async _stageBytes(buffer, destExt) {
    const tmp = path.join(this.tmpDir, `${randomToken()}.${destExt}`);
    await fs.promises.writeFile(tmp, buffer, { flag: 'wx' });
    const id = crypto.createHash('sha256').update(buffer).digest('hex');
    return { tmp, id, bytes: buffer.length };
  }

  _importExclusive(id, worker) {
    /* Identical bytes share one source and one manifest entry. Probe/install
       and rollback must be atomic with respect to another import of the same
       hash; unrelated videos still import in parallel. */
    const previous = this.importChains.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(worker);
    this.importChains.set(id, task);
    return task.finally(() => {
      if (this.importChains.get(id) === task) this.importChains.delete(id);
    });
  }

  async _installStaged(staged, ext) {
    const dest = path.join(this.sourcesDir, `${staged.id}.${ext}`);
    if (await this._exists(dest)) {
      await fs.promises.rm(staged.tmp, { force: true });
      return dest;
    }
    try {
      await fs.promises.rename(staged.tmp, dest);
    } catch (error) {
      if (await this._exists(dest)) {
        await fs.promises.rm(staged.tmp, { force: true });
        return dest;
      }
      await fs.promises.rm(staged.tmp, { force: true });
      throw error;
    }
    return dest;
  }

  async _importFileLike(filePath, originalName, sizeHint, staged) {
    let size = Number(sizeHint) || 0;
    if (!size) {
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return this._error(ERROR_CODES.PATH);
        size = stat.size;
      } catch {
        return this._error(ERROR_CODES.SOURCE_MISSING);
      }
    }
    if (size > LIMITS.MAX_SOURCE_BYTES) {
      return { ok: false, code: ERROR_CODES.TOO_LARGE, size, max: LIMITS.MAX_SOURCE_BYTES };
    }
    let head;
    try {
      head = await this._readHead(staged ? staged.tmp : filePath);
    } catch (error) {
      return this._error(ERROR_CODES.CORRUPT, error.message);
    }
    const container = detectContainer(head);
    if (!container) {
      if (staged) await fs.promises.rm(staged.tmp, { force: true });
      return this._error(ERROR_CODES.NOT_VIDEO);
    }
    const ext = defaultExtension(container);
    if (!staged) {
      try {
        staged = await this._stagePath(filePath, ext);
      } catch (error) {
        if (error && error.code === ERROR_CODES.TOO_LARGE) {
          return { ok: false, code: ERROR_CODES.TOO_LARGE, max: LIMITS.MAX_SOURCE_BYTES };
        }
        return this._error(ERROR_CODES.PATH, error.message);
      }
    }
    if (staged.tmp && !staged.tmp.endsWith(`.${ext}`)) {
      const next = path.join(this.tmpDir, `${randomToken()}.${ext}`);
      try {
        await fs.promises.rename(staged.tmp, next);
        staged.tmp = next;
      } catch { /* use existing suffix; ffmpeg does not depend on it */ }
    }
    return this._importExclusive(staged.id, async () => {
      const previousAsset = this.manifest.assets[staged.id] || null;
      const intendedSource = path.join(this.sourcesDir, `${staged.id}.${ext}`);
      const sourceExisted = await this._exists(intendedSource);
      const sourcePath = await this._installStaged(staged, ext);
      const probe = await probeVideoFile(this.ffprobePath, sourcePath, container);
      if (!probe.ok) {
        /* Never delete an existing asset when a re-import fails (for example
           because ffprobe disappeared). Remove only a new, still-unreferenced
           source installed by this attempt. */
        if (!sourceExisted && !this.manifest.assets[staged.id]) {
          await fs.promises.rm(sourcePath, { force: true }).catch(() => {});
        }
        return this._error(probe.code || ERROR_CODES.CORRUPT, probe.detail);
      }
      const asset = {
        id: staged.id,
        name: safeName(originalName || path.basename(filePath || 'video')),
        container,
        ext,
        mime: mimeFor(container),
        size: staged.bytes || size,
        createdAt: Date.now(),
        meta: probe.meta,
        native: nativePlayback(container, probe.meta),
      };
      this.manifest.assets[asset.id] = asset;
      try {
        await this._saveManifest();
      } catch (error) {
        /* A board item must never persist an id that is absent after restart. */
        if (previousAsset) this.manifest.assets[asset.id] = previousAsset;
        else delete this.manifest.assets[asset.id];
        if (!sourceExisted && !previousAsset) {
          await fs.promises.rm(sourcePath, { force: true }).catch(() => {});
        }
        return this._error('video-error-io', error && error.message);
      }
      /* Poster is prepared in the background; the route can also generate it
         lazily after an app restart. */
      this._ensurePoster(asset).catch(() => { /* poster is optional */ });
      return { ok: true, asset: publicAsset(asset) };
    });
  }

  async importFromPath(filePath, originalName) {
    await this.init();
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      return this._error(ERROR_CODES.PATH);
    }
    let stat;
    try { stat = await fs.promises.stat(filePath); }
    catch { return this._error(ERROR_CODES.SOURCE_MISSING); }
    if (!stat.isFile()) return this._error(ERROR_CODES.PATH);
    return this._importFileLike(filePath, originalName || path.basename(filePath), stat.size, null);
  }

  async importFromBytes(bytes, originalName) {
    await this.init();
    /* Validate the structured-clone type and length before allocating. Plain
       array-like objects are not accepted as an unbounded allocation path. */
    const isBuffer = Buffer.isBuffer(bytes);
    const isArrayBuffer = bytes instanceof ArrayBuffer;
    const isView = !isBuffer && ArrayBuffer.isView(bytes);
    if (!isBuffer && !isArrayBuffer && !isView) return this._error(ERROR_CODES.CORRUPT);
    const length = Number(bytes.byteLength);
    if (!Number.isSafeInteger(length) || length <= 0) return this._error(ERROR_CODES.CORRUPT);
    if (length > LIMITS.MAX_IPC_BYTES) {
      return { ok: false, code: ERROR_CODES.BYTES_TOO_LARGE, size: length, max: LIMITS.MAX_IPC_BYTES };
    }
    const buffer = isBuffer ? bytes
      : isArrayBuffer ? Buffer.from(bytes)
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const container = detectContainer(buffer.subarray(0, HEAD_BYTES));
    if (!container) return this._error(ERROR_CODES.NOT_VIDEO);
    const staged = await this._stageBytes(buffer, defaultExtension(container));
    return this._importFileLike(null, originalName, buffer.length, staged);
  }

  async assetStatus(id) {
    await this.init();
    const asset = this.getAsset(id);
    if (!asset) return { ok: false, code: ERROR_CODES.SOURCE_MISSING };
    return {
      ok: true,
      source: await this._exists(this.sourcePath(asset)),
      proxy: await this._exists(this.proxyPath(asset)),
      poster: await this._exists(this.posterPath(asset)),
      asset: publicAsset(asset),
    };
  }

  _posterExclusive(id, worker) {
    /* Initial generation and user-selected frames share one per-asset lane.
       Whichever request is queued last is the poster that remains on disk. */
    const previous = this.posterChains.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(worker);
    this.posterChains.set(id, task);
    return task.finally(() => {
      if (this.posterChains.get(id) === task) this.posterChains.delete(id);
    });
  }

  async _ensurePoster(asset) {
    if (!asset) return null;
    const output = this.posterPath(asset);
    if (await this._exists(output)) return output;
    if (this.posterInFlight.has(asset.id)) return this.posterInFlight.get(asset.id);
    const task = this._posterExclusive(asset.id, async () => {
      if (await this._exists(output)) return output;
      const source = this.sourcePath(asset);
      if (!(await this._exists(source))) return null;
      const tmp = path.join(this.tmpDir, `poster-${randomToken()}.jpg`);
      const result = await runProcess(this.ffmpegPath, buildPosterArgs(source, tmp), {
        maxStdout: 64 * 1024,
        maxStderr: 64 * 1024,
        timeoutMs: 60 * 1000,
      });
      if (!result.ok) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        this.logger.warn('video poster could not be generated', asset.id, result.error);
        return null;
      }
      try {
        await fs.promises.rename(tmp, output);
      } catch (error) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        if (!(await this._exists(output))) throw error;
      }
      return output;
    }).finally(() => this.posterInFlight.delete(asset.id));
    this.posterInFlight.set(asset.id, task);
    return task;
  }

  /** Replaces the cached poster with a frame from the given position.
      Only the main process touches the file; the renderer receives a
      boolean result and cache-busts the existing /__media/poster URL. */
  async setPoster(id, seconds) {
    await this.init();
    const asset = this.getAsset(id);
    if (!asset) return this._error(ERROR_CODES.SOURCE_MISSING);
    const duration = Number(assetMeta(asset).duration) || 0;
    let seek = Number(seconds);
    if (!Number.isFinite(seek) || seek < 0) return this._error(ERROR_CODES.CORRUPT);
    if (duration > 0) seek = Math.min(seek, Math.max(0, duration - 0.05));
    return this._posterExclusive(id, async () => {
      const source = this.sourcePath(asset);
      if (!(await this._exists(source))) return this._error(ERROR_CODES.SOURCE_MISSING);
      const tmp = path.join(this.tmpDir, `poster-${randomToken()}.jpg`);
      const result = await runProcess(this.ffmpegPath, buildPosterArgs(source, tmp, seek), {
        maxStdout: 64 * 1024,
        maxStderr: 64 * 1024,
        timeoutMs: 60 * 1000,
      });
      if (!result.ok) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        return this._error(ERROR_CODES.TRANSCODE_FAILED, result.error);
      }
      const output = this.posterPath(asset);
      try {
        await fs.promises.rename(tmp, output);
      } catch (error) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        return this._error(ERROR_CODES.TRANSCODE_FAILED, error.message);
      }
      return { ok: true, url: `/__media/poster/${asset.id}`, seconds: seek };
    });
  }

  /* ---------------- transcode queue ---------------- */

  _emit(payload) {
    try { this.onEvent(payload); } catch { /* listener must not break jobs */ }
  }

  _newJob(asset) {
    const job = {
      id: 'vjob_' + randomToken(),
      assetId: asset.id,
      asset,
      status: 'queued',
      progress: 0,
      child: null,
      partial: '',
      cancelled: false,
      finished: false,
      startedAt: 0,
      outputBytes: 0,
      outputTooLarge: false,
    };
    this.jobs.set(job.id, job);
    this.jobByAsset.set(asset.id, job.id);
    return job;
  }

  async requestProxy(id) {
    await this.init();
    const asset = this.getAsset(id);
    if (!asset) return this._error(ERROR_CODES.SOURCE_MISSING);
    if (!(await this._exists(this.sourcePath(asset)))) {
      return this._error(ERROR_CODES.SOURCE_MISSING);
    }
    if (await this._exists(this.proxyPath(asset))) {
      return { ok: true, cached: true, url: `/__media/proxy/${asset.id}` };
    }
    const existing = this.jobByAsset.get(asset.id);
    const existingJob = existing ? this.jobs.get(existing) : null;
    if (existingJob && !existingJob.cancelled && !existingJob.finished &&
        ['queued', 'starting', 'running'].includes(existingJob.status)) {
      return { ok: true, jobId: existing, queued: true };
    }
    const duration = Number(assetMeta(asset).duration) || 0;
    if (duration > LIMITS.MAX_TRANSCODE_DURATION_SEC) {
      return {
        ok: false,
        code: ERROR_CODES.TOO_LONG,
        duration,
        max: LIMITS.MAX_TRANSCODE_DURATION_SEC,
      };
    }
    const job = this._newJob(asset);
    this.queue.push(job);
    this._emit({ type: 'video-job', jobId: job.id, assetId: asset.id, status: 'queued', progress: 0 });
    this._pump();
    return { ok: true, jobId: job.id, queued: true };
  }

  _pump() {
    while (this.active < LIMITS.TRANSCODE_CONCURRENCY && this.queue.length) {
      const job = this.queue.shift();
      if (job.cancelled) continue;
      this.active += 1;
      this._runJob(job).finally(() => {
        this.active = Math.max(0, this.active - 1);
        this._pump();
      });
    }
  }

  async _runJob(job) {
    /* _pump has already removed the job from `queue`, so cancellation now
       belongs to this short starting state and must be checked again after
       the filesystem await. */
    job.status = 'starting';
    const asset = job.asset;
    const source = this.sourcePath(asset);
    if (!(await this._exists(source))) {
      this._finishJob(job, job.cancelled ? 'cancelled' : 'error',
        job.cancelled ? ERROR_CODES.CANCELLED : ERROR_CODES.SOURCE_MISSING);
      return;
    }
    if (job.cancelled) {
      this._finishJob(job, 'cancelled', ERROR_CODES.CANCELLED);
      return;
    }
    const proxy = this.proxyPath(asset);
    const partial = path.join(this.tmpDir, `proxy-${job.id}.mp4`);
    job.partial = partial;
    job.status = 'running';
    job.startedAt = Date.now();
    const args = buildProxyArgs(source, partial);
    this._emit({ type: 'video-job', jobId: job.id, assetId: asset.id, status: 'running', progress: 0 });

    await new Promise(resolve => {
      let child;
      try {
        child = require('child_process').spawn(this.ffmpegPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (error) {
        this._finishJob(job, 'error', ERROR_CODES.TRANSCODE_FAILED, error.message);
        resolve();
        return;
      }
      job.child = child;
      let lineBuffer = '';
      let stderr = '';
      let lastEmit = 0;
      child.stdout.on('data', chunk => {
        lineBuffer += chunk.toString('utf8');
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || '';
        for (const line of lines) {
          const parsed = parseProgressLine(line, assetMeta(asset).duration);
          if (!parsed) continue;
          if (parsed.percent !== undefined) {
            job.progress = parsed.percent;
            const now = Date.now();
            if (now - lastEmit >= 250) {
              lastEmit = now;
              this._emit({
                type: 'video-job', jobId: job.id, assetId: asset.id,
                status: 'running', progress: job.progress,
              });
            }
          }
          if (parsed.bytes !== undefined) {
            job.outputBytes = parsed.bytes;
            /* Do not wait for a pathological output to fill the disk. The
               close handler reports a dedicated, localized reason. */
            if (parsed.bytes > LIMITS.MAX_PROXY_BYTES && !job.outputTooLarge) {
              job.outputTooLarge = true;
              try { child.kill('SIGKILL'); } catch { /* already exited */ }
            }
          }
        }
      });
      child.stderr.on('data', chunk => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
      });
      child.on('error', error => {
        this._finishJob(job, 'error', ERROR_CODES.TRANSCODE_FAILED, error.message);
        resolve();
      });
      child.on('close', async code => {
        job.child = null;
        if (job.cancelled) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'cancelled', ERROR_CODES.CANCELLED);
          resolve();
          return;
        }
        if (job.outputTooLarge) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'error', ERROR_CODES.OUTPUT_TOO_LARGE, 'proxy output too large');
          resolve();
          return;
        }
        if (code !== 0) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'error', ERROR_CODES.TRANSCODE_FAILED, stderr.trim());
          resolve();
          return;
        }
        let stat = null;
        try { stat = await fs.promises.stat(partial); } catch { stat = null; }
        if (!stat || !stat.size) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'error', ERROR_CODES.TRANSCODE_FAILED);
          resolve();
          return;
        }
        if (stat.size > LIMITS.MAX_PROXY_BYTES) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'error', ERROR_CODES.OUTPUT_TOO_LARGE, 'proxy output too large');
          resolve();
          return;
        }
        try {
          if (await this._exists(proxy)) await fs.promises.rm(proxy, { force: true });
          await fs.promises.rename(partial, proxy);
        } catch (error) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          this._finishJob(job, 'error', ERROR_CODES.TRANSCODE_FAILED, error.message);
          resolve();
          return;
        }
        this._finishJob(job, 'done', '', '', { url: `/__media/proxy/${asset.id}`, size: stat.size });
        resolve();
      });
    });
  }

  _finishJob(job, status, code, detail, extra) {
    /* Both `error` and `close` can arrive for one child. A terminal job is
       finalized once, and only its own dedup mapping may be removed. */
    if (job.finished) return;
    job.finished = true;
    job.status = status;
    if (this.jobByAsset.get(job.assetId) === job.id) this.jobByAsset.delete(job.assetId);
    if (detail) this.logger.warn(`[video] job ${job.id} ${status}:`, String(detail).slice(0, 400));
    const payload = {
      type: 'video-job',
      jobId: job.id,
      assetId: job.assetId,
      status,
      progress: status === 'done' ? 100 : job.progress,
      code: code || '',
    };
    if (extra) Object.assign(payload, extra);
    this._emit(payload);
    const waiters = this.jobWaiters.get(job.id) || [];
    this.jobWaiters.delete(job.id);
    for (const resolve of waiters) resolve(payload);
    /* Keep completed jobs briefly so cancellation and duplicate requests
       are answered consistently; clean up on the next tick. */
    setTimeout(() => {
      this.jobs.delete(job.id);
    }, 60 * 1000).unref?.();
  }

  waitForJob(jobId, timeoutMs = 120000) {
    const finished = this.jobs.get(jobId);
    if (!finished || finished.status === 'done' || finished.status === 'error' || finished.status === 'cancelled') {
      return Promise.resolve(finished ? {
        type: 'video-job',
        jobId,
        assetId: finished.assetId,
        status: finished.status,
        progress: finished.progress,
      } : null);
    }
    return new Promise(resolve => {
      const list = this.jobWaiters.get(jobId) || [];
      this.jobWaiters.set(jobId, list);
      const timer = setTimeout(() => {
        const current = this.jobWaiters.get(jobId) || [];
        this.jobWaiters.set(jobId, current.filter(item => item !== finish));
        resolve({ type: 'video-job', jobId, status: 'timeout' });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const finish = payload => {
        clearTimeout(timer);
        resolve(payload);
      };
      list.push(finish);
      this.jobWaiters.set(jobId, list);
    });
  }

  async cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    job.cancelled = true;
    if (job.status === 'queued') {
      this.queue = this.queue.filter(item => item !== job);
      this._finishJob(job, 'cancelled', ERROR_CODES.CANCELLED);
      return true;
    }
    /* Already dequeued but not yet spawned: _runJob observes `cancelled`
       after its source check and finalizes without starting ffmpeg. */
    if (job.status === 'starting') return true;
    if (job.child) {
      try { job.child.kill('SIGKILL'); } catch { /* already exited */ }
      return true;
    }
    return false;
  }

  async cancelAsset(id) {
    const jobId = this.jobByAsset.get(id);
    return jobId ? this.cancel(jobId) : false;
  }

  dispose() {
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      if (job.child) {
        try { job.child.kill('SIGKILL'); } catch { /* already exited */ }
      }
      if (job.partial) {
        try { fs.rmSync(job.partial, { force: true }); } catch { /* already gone */ }
      }
    }
    this.queue.length = 0;
  }

  /* ---------------- HTTP ---------------- */

  async handleRequest(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { return false; }
    const match = MEDIA_ROUTE_RE.exec(url.pathname);
    if (!match) return false;
    const kind = match[1];
    const id = match[2];
    const asset = this.getAsset(id);
    if (!asset) {
      this._plain(res, 404, 'not found');
      return true;
    }
    let file = '';
    let type = '';
    if (kind === 'source') {
      file = this.sourcePath(asset);
      type = asset.mime;
    } else if (kind === 'proxy') {
      file = this.proxyPath(asset);
      type = 'video/mp4';
    } else {
      file = await this._ensurePoster(asset);
      type = 'image/jpeg';
    }
    if (!file) {
      this._plain(res, 404, 'not found');
      return true;
    }
    let stat;
    try { stat = await fs.promises.stat(file); }
    catch { this._plain(res, 404, 'not found'); return true; }
    if (!stat.isFile()) { this._plain(res, 404, 'not found'); return true; }

    const size = stat.size;
    const range = parseRangeHeader(req.headers.range, size);
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': kind === 'poster' ? 'no-store' : 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    };
    if (range && range.invalid) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
      res.end();
      return true;
    }
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range) {
      start = range.start;
      end = range.end;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = String(Math.max(0, end - start + 1));
    if (req.method === 'HEAD') {
      res.writeHead(status, headers);
      res.end();
      return true;
    }
    res.writeHead(status, headers);
    if (!size) { res.end(); return true; }
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => {
      try { res.destroy(); } catch { /* already closed */ }
    });
    req.on('close', () => {
      try { stream.destroy(); } catch { /* already closed */ }
    });
    stream.pipe(res);
    return true;
  }

  _plain(res, status, text) {
    if (res.headersSent) { try { res.destroy(); } catch { /* closed */ } return; }
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
  }
}

async function createMediaLibrary(options) {
  const library = new MediaLibrary(options);
  await library.init();
  return library;
}

module.exports = {
  MediaLibrary,
  createMediaLibrary,
  parseRangeHeader,
  publicAsset,
  safeName,
  isHexId,
};
