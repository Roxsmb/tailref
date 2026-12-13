'use strict';

/* TailRef — video reference: format registry, magic-byte detection and
   ffprobe result normalization (PURE, Electron-free).

   The registry is deliberately data-only: adding a future container means
   adding one entry here, not touching the import, playback or transcode
   code paths. Playback decisions are conservative: only the codec/container
   combinations explicitly listed as native are offered to Chromium first;
   everything else is transcoded to an H.264/AAC proxy. */

const LIMITS = Object.freeze({
  /* Hard import ceiling. Above this the file is rejected outright. */
  MAX_SOURCE_BYTES: 4 * 1024 * 1024 * 1024,
  /* Warn + explicit confirmation above this size. */
  WARN_SOURCE_BYTES: 1536 * 1024 * 1024,
  /* Clipboard fallback copies bytes over IPC; keep that path bounded. */
  MAX_IPC_BYTES: 256 * 1024 * 1024,
  /* A proxy longer than this is refused (6 h). */
  MAX_TRANSCODE_DURATION_SEC: 6 * 60 * 60,
  /* Guard against pathological encoder output. */
  MAX_PROXY_BYTES: 6 * 1024 * 1024 * 1024,
  /* Proxy long edge; smaller sources are not upscaled. */
  PROXY_LONG_EDGE: 1920,
  PROXY_CRF: 20,
  PROXY_PRESET: 'medium',
  PROXY_AUDIO_BITRATE: '160k',
  TRANSCODE_CONCURRENCY: 2,
});

const VIDEO_FORMATS = Object.freeze({
  mp4: {
    id: 'mp4',
    label: 'MP4',
    extensions: ['mp4'],
    mime: 'video/mp4',
    playbackMime: 'video/mp4',
    probeFormats: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'],
    nativeVideo: ['h264', 'av1'],
    nativeAudio: ['aac'],
  },
  m4v: {
    id: 'm4v',
    label: 'M4V',
    extensions: ['m4v'],
    mime: 'video/x-m4v',
    playbackMime: 'video/mp4',
    probeFormats: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'],
    nativeVideo: ['h264', 'av1'],
    nativeAudio: ['aac'],
  },
  mov: {
    id: 'mov',
    label: 'MOV',
    extensions: ['mov'],
    mime: 'video/quicktime',
    playbackMime: 'video/mp4',
    probeFormats: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'],
    nativeVideo: ['h264'],
    nativeAudio: ['aac'],
  },
  webm: {
    id: 'webm',
    label: 'WebM',
    extensions: ['webm'],
    mime: 'video/webm',
    playbackMime: 'video/webm',
    probeFormats: ['matroska', 'webm'],
    nativeVideo: ['vp8', 'vp9', 'av1'],
    nativeAudio: ['opus', 'vorbis'],
  },
  mkv: {
    id: 'mkv',
    label: 'MKV',
    extensions: ['mkv'],
    mime: 'video/x-matroska',
    playbackMime: '',
    probeFormats: ['matroska', 'webm'],
    nativeVideo: [],
    nativeAudio: [],
  },
  avi: {
    id: 'avi',
    label: 'AVI',
    extensions: ['avi'],
    mime: 'video/x-msvideo',
    playbackMime: '',
    probeFormats: ['avi'],
    nativeVideo: [],
    nativeAudio: [],
  },
  wmv: {
    id: 'wmv',
    label: 'WMV',
    extensions: ['wmv'],
    mime: 'video/x-ms-wmv',
    playbackMime: '',
    probeFormats: ['asf'],
    nativeVideo: [],
    nativeAudio: [],
  },
  flv: {
    id: 'flv',
    label: 'FLV',
    extensions: ['flv'],
    mime: 'video/x-flv',
    playbackMime: '',
    probeFormats: ['flv'],
    nativeVideo: [],
    nativeAudio: [],
  },
  mpg: {
    id: 'mpg',
    label: 'MPEG',
    extensions: ['mpg', 'mpeg'],
    mime: 'video/mpeg',
    playbackMime: '',
    probeFormats: ['mpeg'],
    nativeVideo: [],
    nativeAudio: [],
  },
  '3gp': {
    id: '3gp',
    label: '3GP',
    extensions: ['3gp'],
    mime: 'video/3gpp',
    playbackMime: '',
    probeFormats: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'],
    nativeVideo: [],
    nativeAudio: [],
  },
});

const CONTAINER_IDS = Object.freeze(Object.keys(VIDEO_FORMATS));
const VIDEO_EXTENSIONS = Object.freeze(
  [...new Set(CONTAINER_IDS.flatMap(id => VIDEO_FORMATS[id].extensions))]
);

const ERROR_CODES = Object.freeze({
  NOT_VIDEO: 'video-error-not-video',
  CORRUPT: 'video-error-corrupt',
  NO_VIDEO: 'video-error-no-video',
  UNSUPPORTED: 'video-error-unsupported',
  TOO_LARGE: 'video-error-too-large',
  TOO_LONG: 'video-error-duration',
  OUTPUT_TOO_LARGE: 'video-error-output-too-large',
  TRANSCODE_FAILED: 'video-error-transcode',
  CANCELLED: 'video-error-cancelled',
  SOURCE_MISSING: 'video-error-source-missing',
  TOOLS_MISSING: 'video-error-tools-missing',
  PATH: 'video-error-path',
  BYTES_TOO_LARGE: 'video-error-bytes-too-large',
});

const ASF_GUID = Buffer.from([
  0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11,
  0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C,
]);

function ascii(buffer, start, end) {
  if (!Buffer.isBuffer(buffer)) return '';
  return buffer.subarray(start, end).toString('ascii');
}

function startsWith(buffer, bytes) {
  if (!Buffer.isBuffer(buffer) || buffer.length < bytes.length) return false;
  return buffer.subarray(0, bytes.length).equals(bytes);
}

function isIsoBmffBox(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const type = ascii(buffer, 4, 8);
  return type === 'ftyp' || type === 'moov' || type === 'mdat' ||
    type === 'wide' || type === 'free' || type === 'skip';
}

function isoBrands(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return [];
  const type = ascii(buffer, 4, 8);
  const brands = [];
  if (type === 'ftyp') {
    /* major_brand + compatible_brands; both are 4-byte printable tags. */
    for (let offset = 8; offset + 4 <= Math.min(buffer.length, 128); offset += 4) {
      const brand = ascii(buffer, offset, offset + 4);
      if (!/^[\x20-\x7e]{4}$/.test(brand)) continue;
      brands.push(brand);
    }
  }
  return brands;
}

/** Detects one of the ten supported containers from content bytes alone.
    Returns a registry id or null. Extensions are never consulted. */
function detectContainer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  if (isIsoBmffBox(buffer)) {
    const brands = isoBrands(buffer);
    const lowered = brands.map(brand => brand.toLowerCase());
    if (lowered.some(brand => brand === 'qt  ')) return 'mov';
    if (lowered.some(brand => brand.startsWith('3gp') || brand.startsWith('3g2'))) return '3gp';
    if (lowered.some(brand => brand === 'm4v ' || brand === 'm4vh' || brand === 'm4vp')) return 'm4v';
    /* An ISO BMFF file without an ftyp is almost always QuickTime. */
    return ascii(buffer, 4, 8) === 'ftyp' ? 'mp4' : 'mov';
  }

  if (buffer.length >= 4 && buffer[0] === 0x1A && buffer[1] === 0x45 &&
      buffer[2] === 0xDF && buffer[3] === 0xA3) {
    const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1').toLowerCase();
    if (head.includes('webm')) return 'webm';
    return 'mkv';
  }

  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'AVI ') {
    return 'avi';
  }

  if (startsWith(buffer, ASF_GUID)) return 'wmv';

  if (buffer.length >= 3 && ascii(buffer, 0, 3) === 'FLV') return 'flv';

  if (buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 &&
      (buffer[3] === 0xBA || buffer[3] === 0xB3 || buffer[3] === 0xB0)) {
    return 'mpg';
  }

  return null;
}

function formatFor(container) {
  return VIDEO_FORMATS[container] || null;
}

function defaultExtension(container) {
  const format = formatFor(container);
  return format ? format.extensions[0] : 'bin';
}

function mimeFor(container) {
  const format = formatFor(container);
  return format ? format.mime : 'application/octet-stream';
}

function isVideoExtension(name) {
  const text = String(name || '').toLowerCase();
  const ext = text.includes('.') ? text.slice(text.lastIndexOf('.') + 1) : '';
  return VIDEO_EXTENSIONS.includes(ext);
}

function formatNameMatches(container, formatName) {
  const format = formatFor(container);
  if (!format) return false;
  const names = String(formatName || '').toLowerCase().split(',').map(part => part.trim());
  return names.some(name => format.probeFormats.includes(name));
}

function parseFrameRate(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  const match = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(text);
  let fps = match ? Number(match[1]) / Number(match[2]) : Number(text);
  if (!Number.isFinite(fps) || fps <= 0) return 0;
  /* 240 fps is generous for reference footage; strange values fall back. */
  if (fps > 240) return 0;
  return Math.round(fps * 1000) / 1000;
}

function parseRotation(stream) {
  if (!stream || typeof stream !== 'object') return 0;
  let raw = null;
  if (Array.isArray(stream.side_data_list)) {
    for (const side of stream.side_data_list) {
      if (side && Number.isFinite(Number(side.rotation))) { raw = Number(side.rotation); break; }
    }
  }
  if (raw === null && stream.tags && Number.isFinite(Number(stream.tags.rotate))) {
    raw = Number(stream.tags.rotate);
  }
  if (raw === null) return 0;
  let rotation = Math.round(raw) % 360;
  if (rotation < 0) rotation += 360;
  return rotation;
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Turns ffprobe JSON into the small, trusted metadata we persist. The JSON
    is untrusted; every value is coerced and bounded before it reaches the
    renderer. Returns { ok:true, meta } or { ok:false, code }. */
function normalizeProbe(json, container) {
  const format = formatFor(container);
  if (!format) return { ok: false, code: ERROR_CODES.UNSUPPORTED };
  if (!json || typeof json !== 'object') return { ok: false, code: ERROR_CODES.CORRUPT };
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const video = streams.find(stream => stream && stream.codec_type === 'video');
  if (!video) return { ok: false, code: ERROR_CODES.NO_VIDEO };
  const audio = streams.find(stream => stream && stream.codec_type === 'audio') || null;
  const formatInfo = json.format && typeof json.format === 'object' ? json.format : {};
  if (!formatNameMatches(container, formatInfo.format_name)) {
    return { ok: false, code: ERROR_CODES.UNSUPPORTED };
  }

  const width = Math.max(0, Math.round(finiteNumber(video.width)));
  const height = Math.max(0, Math.round(finiteNumber(video.height)));
  if (!width || !height) return { ok: false, code: ERROR_CODES.CORRUPT };

  const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate) || 30;
  const duration = Math.max(0,
    finiteNumber(formatInfo.duration) || finiteNumber(video.duration));
  const meta = {
    container,
    formatName: String(formatInfo.format_name || '').slice(0, 80),
    videoCodec: String(video.codec_name || '').slice(0, 40),
    audioCodec: audio ? String(audio.codec_name || '').slice(0, 40) : '',
    width,
    height,
    fps,
    duration: Math.round(duration * 1000) / 1000,
    rotation: parseRotation(video),
    profile: String(video.profile || '').slice(0, 40),
    level: Math.max(0, Math.round(finiteNumber(video.level))),
    bitRate: Math.max(0, Math.round(finiteNumber(formatInfo.bit_rate))),
    size: Math.max(0, Math.round(finiteNumber(formatInfo.size))),
  };
  return { ok: true, meta };
}

/* ---------------- native codec strings ---------------- */
function hex2(n) {
  return Math.max(0, Math.min(255, n | 0)).toString(16).toUpperCase().padStart(2, '0');
}

/** RFC 6381-ish H.264 codec string. Chromium's canPlayType is the final
    authority; an approximate string only ever causes a transcode fallback. */
function h264CodecString(meta) {
  const level = meta && meta.level > 0 ? hex2(meta.level) : '1E';
  const profile = String(meta && meta.profile || '').toLowerCase();
  if (profile.includes('baseline')) return `avc1.42E0${level}`;
  if (profile.includes('main')) return `avc1.4D40${level}`;
  if (profile.includes('high')) return `avc1.6400${level}`;
  return 'avc1.42E01E';
}

function videoCodecString(codec, meta) {
  switch (String(codec || '').toLowerCase()) {
    case 'h264': return h264CodecString(meta);
    case 'av1': return 'av01.0.05M.08';
    case 'vp8': return 'vp8';
    case 'vp9': return 'vp09.00.10.08';
    default: return '';
  }
}

function audioCodecString(codec) {
  switch (String(codec || '').toLowerCase()) {
    case 'aac': return 'mp4a.40.2';
    case 'opus': return 'opus';
    case 'vorbis': return 'vorbis';
    default: return '';
  }
}

/** Decides whether this exact probe result is offered to Chromium first.
    Container, video codec and (when present) audio codec must all be on the
    registry's native list. */
function nativePlayback(container, meta) {
  const format = formatFor(container);
  if (!format || !format.playbackMime) {
    return { candidate: false, reason: 'container', mime: '', codecs: '', mimeWithCodecs: '' };
  }
  const videoCodec = String(meta && meta.videoCodec || '').toLowerCase();
  const audioCodec = String(meta && meta.audioCodec || '').toLowerCase();
  if (!format.nativeVideo.includes(videoCodec)) {
    return { candidate: false, reason: 'video-codec', mime: format.playbackMime, codecs: '', mimeWithCodecs: '' };
  }
  if (audioCodec && !format.nativeAudio.includes(audioCodec)) {
    return { candidate: false, reason: 'audio-codec', mime: format.playbackMime, codecs: '', mimeWithCodecs: '' };
  }
  const videoPart = videoCodecString(videoCodec, meta);
  const audioPart = audioCodec ? audioCodecString(audioCodec) : '';
  const codecs = [videoPart, audioPart].filter(Boolean).join(', ');
  return {
    candidate: true,
    reason: 'native',
    mime: format.playbackMime,
    codecs,
    mimeWithCodecs: codecs ? `${format.playbackMime}; codecs="${codecs}"` : format.playbackMime,
  };
}

/** Safe defaults for new/old board items. Old items simply do not have
    these fields; callers use these values without writing them back. */
const VIDEO_ITEM_DEFAULTS = Object.freeze({
  videoZoom: 1,
  videoPanX: 0,
  videoPanY: 0,
  playbackRate: 1,
  volume: 1,
  muted: false,
  loop: false,
});

function sanitizeVideoItem(item) {
  if (!item || typeof item !== 'object') return item;
  const zoom = Number(item.videoZoom);
  item.videoZoom = Number.isFinite(zoom) ? Math.min(8, Math.max(1, zoom)) : 1;
  const panX = Number(item.videoPanX);
  const panY = Number(item.videoPanY);
  item.videoPanX = Number.isFinite(panX) ? Math.min(1, Math.max(-1, panX)) : 0;
  item.videoPanY = Number.isFinite(panY) ? Math.min(1, Math.max(-1, panY)) : 0;
  const rate = Number(item.playbackRate);
  item.playbackRate = [0.25, 0.5, 1, 2].includes(rate) ? rate : 1;
  const volume = Number(item.volume);
  item.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
  item.muted = item.muted === true;
  item.loop = item.loop === true;
  return item;
}

module.exports = {
  LIMITS,
  VIDEO_FORMATS,
  CONTAINER_IDS,
  VIDEO_EXTENSIONS,
  ERROR_CODES,
  VIDEO_ITEM_DEFAULTS,
  detectContainer,
  formatFor,
  defaultExtension,
  mimeFor,
  isVideoExtension,
  formatNameMatches,
  parseFrameRate,
  parseRotation,
  normalizeProbe,
  nativePlayback,
  h264CodecString,
  videoCodecString,
  audioCodecString,
  sanitizeVideoItem,
};
