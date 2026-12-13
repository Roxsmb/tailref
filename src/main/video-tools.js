'use strict';

/* TailRef — ffmpeg/ffprobe process helpers.
   ------------------------------------------------------------------
   • Arguments are always a fixed array; no shell is ever used.
   • Paths come from the caller after the main-process path policy has
     approved them. ffprobe input is passed through `-i`.
   • Metadata is parsed as untrusted JSON by video-formats.js.
   • Binary resolution supports packaged resources, npm-installed static
     builds and (development only) the system PATH. */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { normalizeProbe, LIMITS } = require('./video-formats');

const PROBE_MAX_STDOUT = 8 * 1024 * 1024;
const PROBE_MAX_STDERR = 64 * 1024;
const PROBE_TIMEOUT_MS = 30 * 1000;

function unpackedPath(value) {
  if (typeof value !== 'string' || !value) return value;
  return value.includes('app.asar') && !value.includes('app.asar.unpacked')
    ? value.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    : value;
}

function isExecutableFile(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) return false;
  try {
    return fs.statSync(value).isFile();
  } catch {
    return false;
  }
}

function packageBinary(name) {
  try {
    if (name === 'ffmpeg') {
      const value = require('ffmpeg-static');
      return typeof value === 'string' ? unpackedPath(value) : '';
    }
    try {
      const value = require('@ffprobe-installer/ffprobe');
      if (value && typeof value.path === 'string') return unpackedPath(value.path);
    } catch { /* next package */ }
    try {
      const value = require('ffprobe-static');
      if (value && typeof value.path === 'string') return unpackedPath(value.path);
    } catch { /* no static package */ }
  } catch { /* optional dependency */ }
  return '';
}

/** Resolves one tool. Explicit options win (tests), then environment,
    packaged resources, npm static packages, and finally the system PATH. */
function resolveTool(name, options = {}) {
  const explicit = name === 'ffmpeg' ? options.ffmpegPath : options.ffprobePath;
  if (isExecutableFile(explicit)) return explicit;
  const envName = name === 'ffmpeg' ? 'TAILREF_FFMPEG' : 'TAILREF_FFPROBE';
  if (isExecutableFile(process.env[envName])) return process.env[envName];
  const resources = options.resourcesPath || '';
  if (resources) {
    for (const candidate of [
      path.join(resources, name),
      path.join(resources, name + (process.platform === 'win32' ? '.exe' : '')),
      path.join(resources, 'tools', name + (process.platform === 'win32' ? '.exe' : '')),
    ]) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const pkg = packageBinary(name);
  if (isExecutableFile(pkg)) return pkg;
  return process.platform === 'win32' ? name + '.exe' : name;
}

function runProcess(file, args, options = {}) {
  const maxStdout = Number.isFinite(options.maxStdout) ? options.maxStdout : 1024 * 1024;
  const maxStderr = Number.isFinite(options.maxStderr) ? options.maxStderr : 64 * 1024;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 0;
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(file, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env || process.env,
      });
    } catch (error) {
      resolve({ ok: false, code: 'spawn', error: error.message, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        finish({ ok: false, code: 'timeout', error: 'Process timed out', stdout, stderr });
      }, timeoutMs);
      if (timer.unref) timer.unref();
    }
    child.on('error', error => {
      finish({ ok: false, code: error.code || 'spawn', error: error.message, stdout, stderr });
    });
    child.stdout.on('data', chunk => {
      if (stdout.length + chunk.length > maxStdout) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        finish({ ok: false, code: 'stdout-limit', error: 'Process output exceeded the limit', stdout, stderr });
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < maxStderr) stderr += chunk.toString('utf8').slice(0, maxStderr - stderr.length);
    });
    child.on('close', (code, signal) => {
      finish({ ok: code === 0, code, signal, stdout, stderr, error: code === 0 ? '' : (stderr.trim() || `Exit ${code}`) });
    });
  });
}

async function probeVideoFile(ffprobePath, filePath, container) {
  const result = await runProcess(ffprobePath, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    '-i', filePath,
  ], { maxStdout: PROBE_MAX_STDOUT, maxStderr: PROBE_MAX_STDERR, timeoutMs: PROBE_TIMEOUT_MS });
  if (!result.ok) {
    return { ok: false, code: result.code === 'ENOENT' ? 'video-error-tools-missing' : 'video-error-corrupt', detail: result.error };
  }
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return { ok: false, code: 'video-error-corrupt' };
  }
  return normalizeProbe(json, container);
}

function scaleFilter(longEdge) {
  /* Long edge cap, no upscaling, even output dimensions for yuv420p. */
  const edge = Math.max(2, Math.round(Number(longEdge) || LIMITS.PROXY_LONG_EDGE));
  return `scale=w='if(gte(iw,ih),min(iw,${edge}),-2)':h='if(gte(iw,ih),-2,min(ih,${edge}))'`;
}

function buildProxyArgs(sourcePath, outputPath) {
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    /* Autorotation is on by default. Passing -autorotate explicitly is
       rejected by the bundled ffmpeg 6.1.1 ("input option ... output file"),
       which broke every proxy and poster. Only -noautorotate is accepted;
       leaving the flag out preserves rotation metadata handling. */
    '-i', sourcePath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-vf', scaleFilter(LIMITS.PROXY_LONG_EDGE),
    '-c:v', 'libx264',
    '-preset', LIMITS.PROXY_PRESET,
    '-crf', String(LIMITS.PROXY_CRF),
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', LIMITS.PROXY_AUDIO_BITRATE,
    '-movflags', '+faststart',
    '-max_muxing_queue_size', '1024',
    '-f', 'mp4',
    '-progress', 'pipe:1',
    '-nostats',
    outputPath,
  ];
}

function buildPosterArgs(sourcePath, outputPath, seconds = 0) {
  const seek = Math.max(0, Number(seconds) || 0);
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
  /* Do not seek for the default poster. Some FLV streams start at 25 ms;
       `-ss 0` before -i can then produce a successful run with zero frames. */
  if (seek > 0) args.push('-ss', seek.toFixed(3));
  args.push(
    /* Autorotation is on by default; see buildProxyArgs. */
    '-i', sourcePath,
    '-frames:v', '1',
    '-vf', scaleFilter(640),
    '-q:v', '4',
    /* FLV/MPEG sources reach the JPEG encoder as limited-range YUV. Newer
       ffmpeg refuses that as non-standard MJPEG; full-range yuvj420p keeps
       poster generation valid for every supported container. */
    '-pix_fmt', 'yuvj420p',
    '-an',
    '-update', '1',
    outputPath,
  );
  return args;
}

function parseProgressLine(line, duration) {
  const text = String(line || '').trim();
  if (!text || !text.includes('=')) return null;
  const index = text.indexOf('=');
  const key = text.slice(0, index);
  const value = text.slice(index + 1);
  if (key === 'progress') return { done: value === 'end' };
  if (key === 'out_time_us' || key === 'out_time_ms') {
    const micros = Number(value);
    if (!Number.isFinite(micros) || micros < 0) return null;
    const seconds = micros / 1e6;
    const total = Number(duration);
    const percent = total > 0 ? Math.min(99.5, Math.max(0, (seconds / total) * 100)) : 0;
    return { seconds, percent };
  }
  if (key === 'total_size') {
    const bytes = Number(value);
    return Number.isFinite(bytes) ? { bytes } : null;
  }
  return null;
}

module.exports = {
  resolveTool,
  unpackedPath,
  runProcess,
  probeVideoFile,
  buildProxyArgs,
  buildPosterArgs,
  parseProgressLine,
  scaleFilter,
};
