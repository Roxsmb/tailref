/* TailRef app · video reference items and the YouTube-style player
   ------------------------------------------------------------------
   • Import goes through the main process (magic bytes + ffprobe); the
     renderer only ever sees a content-hash id, metadata and /__media/…
     URLs. Nothing here touches the filesystem.
   • Playback is native when the exact codec string is supported;
     otherwise the main process prepares an H.264/AAC proxy.
   • Several videos can play at once, each with its own decoder session.
     A small LRU cap keeps the decoder count safe; closing one session
     pauses its element, drops the source and releases only its job.
   • One overlay bar follows the last-opened/interacted video, fades during
     playback and stays independent from the board selection. A second
     double-click or Esc closes only that focused player.
   • Playback position is deliberately transient; item geometry,
     speed, volume, mute, loop and video zoom/pan are persisted and
     participate in undo/redo through normal snapshots.
   ========================================================= */
'use strict';

const VIDEO_IPC = () => (window.tailref && window.tailref.videoConfig ? window.tailref : null);
const VIDEO_PLAYER_MIN_ZOOM = 1;
const VIDEO_PLAYER_MAX_ZOOM = 8;
const VIDEO_SPEEDS = [0.25, 0.5, 1, 2];
/* Hardware decoders are a finite resource. Six concurrent references keep a
   full board readable on modest machines without starving the UI thread. */
const VIDEO_MAX_SESSIONS = 6;
let videoLimitToastAt = 0;

const videoState = {
  config: null,
  configPromise: null,
  assets: new Map(),       // id -> { asset, source, proxy, poster }
  transient: new Map(),    // item id -> { stage, progress, code }
  posterBust: new Map(),   // id -> cache-bust token after "use current frame"
  imports: new Map(),      // item id -> latest import/relink operation token
  importResults: new Map(),// item id -> completed result waiting for redo
  importSeq: 0,
  sessions: new Map(),     // item id -> player session (one decoder each)
  active: null,            // focused session: the bar and keyboard follow it
  focusSeq: 0,
  raf: 0,
  relinkItemId: '',
  undoArmed: null,
  hideTimer: 0,
  moreOpen: false,
};

const videoBarEl = $('#videoBar');
const videoPlayEl = $('#videoPlay');
const videoSeekEl = $('#videoSeek');
const videoTimeEl = $('#videoTime');
const videoPrevFrameEl = $('#videoPrevFrame');
const videoNextFrameEl = $('#videoNextFrame');
const videoBack5El = $('#videoBack5');
const videoFwd5El = $('#videoFwd5');
const videoSpeedEl = $('#videoSpeed');
const videoMuteEl = $('#videoMute');
const videoVolumeEl = $('#videoVolume');
const videoLoopEl = $('#videoLoop');
const videoZoomOutEl = $('#videoZoomOut');
const videoZoomResetEl = $('#videoZoomReset');
const videoZoomInEl = $('#videoZoomIn');
const videoCloseEl = $('#videoClose');
const videoRelinkEl = $('#videoRelink');
const videoAddFrameEl = $('#videoAddFrame');
const videoPosterEl = $('#videoSetPoster');
const videoCancelPrepEl = $('#videoCancelPrep');
const videoRetryPrepEl = $('#videoRetryPrep');
const videoStatusEl = $('#videoStatus');
const videoProgressEl = $('#videoProgress');
const videoMoreBtnEl = $('#videoMoreBtn');
const videoMoreEl = $('#videoMore');
const videoRelinkInput = $('#videoRelinkInput');
let videoSeekHintEl = null;

function videoT(key, params) {
  try { return __t(key, params); } catch { return key; }
}

function videoSessionFor(itemOrId) {
  const id = typeof itemOrId === 'string' ? itemOrId : itemOrId && itemOrId.id;
  return id ? (videoState.sessions.get(id) || null) : null;
}

function videoIsFocused(session) {
  return !!session && videoState.active === session;
}

/** Bar and keyboard only follow the focused session, never a background one. */
function videoSessionFocused(itemOrId) {
  return videoIsFocused(videoSessionFor(itemOrId));
}

function videoNumber(value) {
  try {
    const lang = window.L10N && window.L10N.lang ? window.L10N.lang() : undefined;
    return new Intl.NumberFormat(lang || undefined).format(value);
  } catch { return String(value); }
}

function videoFormatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return videoNumber(Math.round((mb / 1024) * 10) / 10) + ' GB';
  return videoNumber(Math.round(mb)) + ' MB';
}

function videoFormatTimecode(seconds, fps) {
  const total = Math.max(0, Number(seconds) || 0);
  const rate = Math.max(1, Math.round(Number(fps) || 30));
  let whole = Math.floor(total + 1e-6);
  let frames = Math.floor((total - whole) * rate + 1e-6);
  if (frames >= rate) { whole += 1; frames = 0; }
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ff = String(frames).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}:${ff}` : `${m}:${ss}:${ff}`;
}

function videoFormatSpeed(rate) {
  const value = Number(rate) || 1;
  const text = videoNumber(value) + '×';
  return text;
}

function videoErrorText(code) {
  const map = {
    'video-error-not-video': 'The selected file is not a video.',
    'video-error-corrupt': 'This video file is damaged or could not be read.',
    'video-error-no-video': 'The file has no video track.',
    'video-error-unsupported': 'This video format is not supported.',
    'video-error-too-large': 'The video is too large.',
    'video-error-duration': 'The video is too long to prepare.',
    'video-error-output-too-large': 'The prepared video exceeds the output size limit.',
    'video-error-transcode': 'The video could not be prepared for playback.',
    'video-error-cancelled': 'Video preparation was cancelled.',
    'video-error-tools-missing': 'The video tools are not available.',
    'video-error-source-missing': 'Video source is missing. Relink the file to play it.',
    'video-error-path': 'The video file path is not valid.',
    'video-error-bytes-too-large': 'This file is too large to paste. Drag it from disk instead.',
    'video-error-io': 'The video could not be read.',
    'video-error-unavailable': 'Video preparation is not available in this build.',
  };
  return videoT(map[code] || 'The video could not be prepared for playback.');
}

function videoEnsureConfig() {
  if (videoState.config) return Promise.resolve(videoState.config);
  if (videoState.configPromise) return videoState.configPromise;
  const api = VIDEO_IPC();
  if (!api) return Promise.resolve(null);
  videoState.configPromise = api.videoConfig()
    .then(result => {
      if (result && result.ok && result.config) videoState.config = result.config;
      return videoState.config;
    })
    .catch(() => null)
    .finally(() => { videoState.configPromise = null; });
  return videoState.configPromise;
}

function videoIsCandidateFile(file) {
  const type = String(file && file.type || '').toLowerCase();
  if (type.startsWith('video/')) return true;
  if (!file) return false;
  const name = String(file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  if (!ext) return false;
  const list = videoState.config && Array.isArray(videoState.config.extensions)
    ? videoState.config.extensions
    : [];
  return list.includes(ext);
}

function videoSanitizeBoardItems(items, options = {}) {
  if (!Array.isArray(items)) return;
  const dropPending = options.dropPending !== false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item || item.kind !== 'video') continue;
    /* Initial project load drops a placeholder saved mid-import. History
       restore must keep it so the tokenized import can finish on the clone. */
    if (dropPending && !item.videoId && item.videoPending) {
      items.splice(index, 1);
      continue;
    }
    const zoom = Number(item.videoZoom);
    item.videoZoom = Number.isFinite(zoom) ? Math.min(VIDEO_PLAYER_MAX_ZOOM, Math.max(VIDEO_PLAYER_MIN_ZOOM, zoom)) : 1;
    const panX = Number(item.videoPanX);
    const panY = Number(item.videoPanY);
    item.videoPanX = Number.isFinite(panX) ? Math.min(1, Math.max(-1, panX)) : 0;
    item.videoPanY = Number.isFinite(panY) ? Math.min(1, Math.max(-1, panY)) : 0;
    const rate = Number(item.playbackRate);
    item.playbackRate = VIDEO_SPEEDS.includes(rate) ? rate : 1;
    const volume = Number(item.volume);
    item.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    item.muted = item.muted === true;
    item.loop = item.loop === true;
    const width = Number(item.videoW);
    const height = Number(item.videoH);
    item.videoW = Number.isFinite(width) && width > 0 ? width : 0;
    item.videoH = Number.isFinite(height) && height > 0 ? height : 0;
    const fps = Number(item.videoFps);
    item.videoFps = Number.isFinite(fps) && fps > 0 && fps <= 240 ? fps : 30;
    const duration = Number(item.videoDuration);
    item.videoDuration = Number.isFinite(duration) && duration >= 0 ? duration : 0;
    item.videoName = String(item.videoName || 'video').replace(/\s+/g, ' ').trim().slice(0, 180) || 'video';
    if (item.videoId) item.videoPending = false;
  }
}

function videoItemFps(item) {
  const fps = Number(item && item.videoFps);
  return Number.isFinite(fps) && fps > 0 ? Math.min(240, fps) : 30;
}

function videoItemDuration(item) {
  const duration = Number(item && item.videoDuration);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function videoDisplaySize(meta, maxWidth, maxHeight) {
  const rotation = Number(meta && meta.rotation) || 0;
  let width = Number(meta && meta.width) || 16;
  let height = Number(meta && meta.height) || 9;
  if (rotation === 90 || rotation === 270) {
    const swap = width;
    width = height;
    height = swap;
  }
  const maxW = Math.max(80, Number(maxWidth) || 640);
  const maxH = Math.max(60, Number(maxHeight) || 360);
  const scale = Math.min(1, maxW / width, maxH / height);
  return {
    w: Math.max(40, Math.round(width * scale * 100) / 100),
    h: Math.max(30, Math.round(height * scale * 100) / 100),
  };
}

function videoStagePlaceholder(item) {
  const state = videoState.transient.get(item.id);
  return state || null;
}

function videoPosterUrl(item) {
  if (!item || !item.videoId) return '';
  const bust = videoState.posterBust.get(item.videoId);
  return `/__media/poster/${item.videoId}${bust ? '?v=' + bust : ''}`;
}

function videoCreateMedia(item) {
  const media = document.createElement('div');
  media.className = 'media videoMedia';

  const content = document.createElement('div');
  content.className = 'videoContent';

  const poster = document.createElement('img');
  poster.className = 'videoPoster';
  poster.alt = '';
  poster.draggable = false;

  const video = document.createElement('video');
  video.className = 'videoEl';
  video.playsInline = true;
  video.preload = 'none';
  video.controls = false;
  video.disablePictureInPicture = true;
  video.setAttribute('aria-hidden', 'true');

  const overlay = document.createElement('div');
  overlay.className = 'videoOverlay';
  overlay.hidden = true;
  const spinner = document.createElement('span');
  spinner.className = 'videoSpinner';
  spinner.hidden = true;
  spinner.setAttribute('aria-hidden', 'true');
  const overlayText = document.createElement('span');
  overlayText.className = 'videoOverlayText';
  overlay.append(spinner, overlayText);

  const badge = document.createElement('div');
  badge.className = 'videoBadge';
  badge.setAttribute('aria-hidden', 'true');

  const hint = document.createElement('div');
  hint.className = 'videoHint';
  hint.setAttribute('aria-hidden', 'true');

  content.append(poster, video, overlay, badge, hint);
  media.append(content);

  media.addEventListener('dblclick', event => {
    event.preventDefault();
    event.stopPropagation();
    const live = getItem(item.id);
    if (live) videoOpenPlayer(live);
  });

  return media;
}

function videoRenderOverlay(item, el) {
  const media = el && el.querySelector('.videoMedia');
  if (!media) return;
  const overlay = media.querySelector('.videoOverlay');
  const text = media.querySelector('.videoOverlayText');
  const spinner = media.querySelector('.videoSpinner');
  if (!overlay || !text || !spinner) return;
  const transient = videoStagePlaceholder(item);
  const active = !!videoSessionFor(item);
  let label = '';
  let busy = false;
  if (transient) {
    if (transient.stage === 'import') { label = videoT('Importing video…'); busy = true; }
    else if (transient.stage === 'prepare') {
      label = transient.progress > 0
        ? videoT('Preparing video for playback… {n}%', { n: Math.round(transient.progress) })
        : videoT('Preparing video…');
      busy = true;
    } else if (transient.stage === 'error') {
      label = videoErrorText(transient.code);
    }
  }
  if (active && transient && transient.stage === 'prepare') {
    /* The bar already shows progress; keep the tile readable. */
    busy = true;
  }
  if (active && !transient) {
    /* Do not cover the decoded frame or poster while playing. */
    overlay.hidden = true;
    return;
  }
  if (!label && !item.videoId) {
    label = item.videoPending ? videoT('Importing video…') : videoT('Video cannot be played');
    busy = !!item.videoPending;
  }
  if (!label) {
    overlay.hidden = true;
    return;
  }
  overlay.hidden = false;
  overlay.classList.toggle('is-error', !busy && !!label);
  spinner.hidden = !busy;
  if (text.textContent !== label) text.textContent = label;
}

function videoSyncMediaTransform(item, el) {
  const media = el && el.querySelector('.videoMedia');
  const content = media && media.querySelector('.videoContent');
  if (!content) return;
  const zoom = Math.min(VIDEO_PLAYER_MAX_ZOOM, Math.max(VIDEO_PLAYER_MIN_ZOOM, Number(item.videoZoom) || 1));
  const spanX = Math.max(0, (Number(item.w) || 0) * (zoom - 1) / 2);
  const spanY = Math.max(0, (Number(item.h) || 0) * (zoom - 1) / 2);
  const panX = Math.min(1, Math.max(-1, Number(item.videoPanX) || 0)) * spanX;
  const panY = Math.min(1, Math.max(-1, Number(item.videoPanY) || 0)) * spanY;
  const next = `translate3d(${panX.toFixed(2)}px, ${panY.toFixed(2)}px, 0) scale(${zoom.toFixed(4)})`;
  if (content.style.transform !== next) content.style.transform = next;
}

/* Küçük keşif yardımcıları: kartın süre/format rozeti ve hover'da
   çift-tık/kapat ipucu. Oynatıcının kompakt yapısını bozmaz. */
function videoSyncBadges(item, el) {
  const media = el && el.querySelector('.videoMedia');
  if (!media) return;
  const badge = media.querySelector('.videoBadge');
  const hint = media.querySelector('.videoHint');
  const known = item.videoId ? videoState.assets.get(item.videoId) : null;
  const container = known && known.asset && known.asset.container
    ? String(known.asset.container).toUpperCase()
    : (String(item.videoName || '').includes('.')
      ? String(item.videoName).split('.').pop().toUpperCase() : '');
  const duration = videoItemDuration(item);
  const parts = [];
  if (duration > 0) parts.push(videoFormatTimecode(duration, videoItemFps(item)));
  if (container) parts.push(container);
  if (badge) {
    const text = parts.join(' · ');
    if (badge.textContent !== text) badge.textContent = text;
    badge.hidden = !text;
    badge.classList.toggle('is-muted', item.muted === true);
  }
  if (hint) {
    const active = videoSessionFocused(item);
    const transient = videoState.transient.get(item.id);
    const busy = !!item.videoPending || !!(transient && ['import', 'prepare'].includes(transient.stage));
    const text = active ? videoT('Close player') + ' · Esc' : videoT('Double-click a video');
    if (hint.textContent !== text) hint.textContent = text;
    hint.classList.toggle('is-active', !!active);
    hint.hidden = busy;
    if (media.title !== text) media.title = text;
  }
}

function videoSyncItem(item, el) {
  if (!el) return;
  const media = el.querySelector('.videoMedia');
  if (!media) return;
  const content = media.querySelector('.videoContent');
  const poster = media.querySelector('.videoPoster');
  const video = media.querySelector('.videoEl');
  if (!content || !poster || !video) return;

  if (poster.dataset.videoId !== (item.videoId || '')) {
    poster.dataset.videoId = item.videoId || '';
    poster.dataset.retries = '0';
    if (item.videoId) {
      poster.src = videoPosterUrl(item);
      poster.hidden = false;
    } else {
      poster.removeAttribute('src');
      poster.hidden = true;
    }
  } else if (item.videoId && videoPosterUrl(item) !== poster.getAttribute('src') &&
             videoState.posterBust.has(item.videoId)) {
    poster.src = videoPosterUrl(item);
  }

  videoEnsureAssetKnown(item);
  const known = item.videoId ? videoState.assets.get(item.videoId) : null;
  const knownMissing = !!known && (known.ok === false ||
    (known.ok === true && known.source === false && known.proxy === false));
  if (knownMissing) {
    const error = videoState.transient.get(item.id);
    if (!error || error.code !== 'video-error-source-missing') {
      videoSetTransient(item, 'error', { code: 'video-error-source-missing' });
    }
  } else if (known && known.ok === true) {
    const error = videoState.transient.get(item.id);
    if (error && error.code === 'video-error-source-missing') videoSetTransient(item, null);
  }

  const session = videoSessionFor(item);
  const focused = videoIsFocused(session);
  content.classList.toggle('is-active', !!session);
  videoSyncMediaTransform(item, el);
  videoRenderOverlay(item, el);
  videoSyncBadges(item, el);

  const isZoomed = (Number(item.videoZoom) || 1) > 1.001;
  media.classList.toggle('can-pan', !!focused && isZoomed);
  el.classList.toggle('is-playing', !!(session && session.video && !session.video.paused));

  if (session && session.video) {
    const v = session.video;
    if (v.muted !== (item.muted === true)) v.muted = item.muted === true;
    if (v.loop !== (item.loop === true)) v.loop = item.loop === true;
    const rate = VIDEO_SPEEDS.includes(Number(item.playbackRate)) ? Number(item.playbackRate) : 1;
    if (v.playbackRate !== rate) v.playbackRate = rate;
    const volume = Number.isFinite(Number(item.volume)) ? Math.min(1, Math.max(0, Number(item.volume))) : 1;
    if (Math.abs(v.volume - volume) > 1e-4) v.volume = volume;
  }

  const name = item.videoName || '';
  const title = name
    ? name + ' · ' + videoT('Double-click a video')
    : videoT('Double-click a video');
  if (el.title !== title) el.title = title;
}

function videoPosterRetry(itemId, poster) {
  if (!poster || !poster.isConnected) return;
  const tries = Number(poster.dataset.retries) || 0;
  if (tries >= 3) return;
  poster.dataset.retries = String(tries + 1);
  setTimeout(() => {
    if (!poster.isConnected) return;
    const item = getItem(itemId);
    if (!item || !item.videoId) return;
    const bust = videoState.posterBust.get(item.videoId);
    poster.src = `/__media/poster/${item.videoId}?r=${tries + 1}${bust ? '&v=' + bust : ''}`;
  }, 900 + tries * 1200);
}

function videoBindPosterErrors() {
  world.addEventListener('error', event => {
    const img = event.target;
    if (!img || !img.classList || !img.classList.contains('videoPoster')) return;
    const itemEl = img.closest && img.closest('.item');
    if (!itemEl) return;
    videoPosterRetry(itemEl.dataset.id, img);
  }, true);
}

function videoCacheStatus(id, status) {
  if (!id) return;
  /* A successful (re)import invalidates an earlier missing-source probe. */
  if (status === null) videoState.assets.delete(id);
  else if (status) videoState.assets.set(id, status);
}

/** One status probe per asset, even when the item re-renders often. The
    result tells the tile whether the managed source still exists on this
    machine (project moved without its Media folder). */
function videoEnsureAssetKnown(item) {
  if (!item || !item.videoId || videoState.assets.has(item.videoId)) return;
  const api = VIDEO_IPC();
  if (!api) return;
  videoState.assets.set(item.videoId, { ok: true, pending: true });
  api.videoStatus(item.videoId).then(status => {
    videoState.assets.set(item.videoId,
      status && status.ok ? status : { ok: false, code: status && status.code || 'video-error-source-missing' });
    const live = getItem(item.id);
    if (live && live.videoId === item.videoId) {
      const el = elMap.get(live.id);
      if (el) updateItemEl(live, el);
    }
  }).catch(() => {
    videoState.assets.set(item.videoId, { ok: false, code: 'video-error-io' });
    const live = getItem(item.id);
    if (live && live.videoId === item.videoId) {
      const el = elMap.get(live.id);
      if (el) updateItemEl(live, el);
    }
  });
}

function videoApplyAssetToItem(item, asset) {
  if (!item || !asset) return;
  const meta = asset.meta && typeof asset.meta === 'object' ? asset.meta : {};
  item.videoId = asset.id;
  item.videoPending = false;
  item.videoName = asset.name || item.videoName || 'video';
  item.videoW = Number(meta.width) || item.videoW || 0;
  item.videoH = Number(meta.height) || item.videoH || 0;
  item.videoDuration = Number(meta.duration) || 0;
  const fps = Number(meta.fps);
  item.videoFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  item.videoZoom = 1;
  item.videoPanX = 0;
  item.videoPanY = 0;

  const maxW = (stage.clientWidth / state.view.scale) * 0.55;
  const maxH = (stage.clientHeight / state.view.scale) * 0.55;
  const size = videoDisplaySize(meta, maxW, maxH);
  const centerX = (Number(item.x) || 0) + (Number(item.w) || 0) / 2;
  const centerY = (Number(item.y) || 0) + (Number(item.h) || 0) / 2;
  item.w = size.w;
  item.h = size.h;
  item.x = centerX - item.w / 2;
  item.y = centerY - item.h / 2;
  videoState.transient.delete(item.id);
}

function videoSetTransient(item, stageName, extra = {}) {
  if (stageName === null) videoState.transient.delete(item.id);
  else videoState.transient.set(item.id, { stage: stageName, progress: 0, ...extra });
  const el = elMap.get(item.id);
  if (el) {
    updateItemEl(item, el);
    videoRenderOverlay(item, el);
  }
}

function videoBeginImport(itemId) {
  const token = ++videoState.importSeq;
  videoState.imports.set(itemId, token);
  return token;
}

function videoImportItem(itemId, token) {
  /* Undo/redo replaces item objects. Re-resolve by id so a completed import
     updates the live clone, never a detached object from an old snapshot. */
  if (videoState.imports.get(itemId) !== token) return null;
  return getItem(itemId);
}

function videoEndImport(itemId, token) {
  if (videoState.imports.get(itemId) === token) videoState.imports.delete(itemId);
}

function videoRestoreImportResults(items) {
  /* An import can finish after its addition was undone. Keep that outcome
     until redo restores the placeholder; otherwise the tile is pending
     forever with no operation left to complete it. */
  if (!Array.isArray(items)) return;
  for (const [itemId, result] of [...videoState.importResults]) {
    const index = items.findIndex(candidate => candidate && candidate.id === itemId);
    if (index < 0) continue;
    const item = items[index];
    const runningToken = videoState.imports.get(itemId);
    if (item.videoId || (runningToken && runningToken !== result.token)) {
      videoState.importResults.delete(itemId);
      continue;
    }
    videoState.importResults.delete(itemId);
    if (result.asset) {
      videoApplyAssetToItem(item, result.asset);
      videoCacheStatus(result.asset.id, null);
    } else {
      /* A failed import must not redo into an unresolvable pending tile. */
      items.splice(index, 1);
      selection.delete(itemId);
      videoState.transient.delete(itemId);
    }
  }
}

function videoRemovePlaceholder(item) {
  if (!item) return;
  state.items = state.items.filter(candidate => candidate && candidate.id !== item.id);
  selection.delete(item.id);
  const el = elMap.get(item.id);
  if (el) {
    elMap.delete(item.id);
    retireItemEl(el);
  }
  videoState.transient.delete(item.id);
  syncAll();
}

function videoStoreImportResult(itemId, token, result) {
  if (videoState.imports.get(itemId) !== token) return;
  videoState.importResults.set(itemId, {
    token,
    asset: result && result.ok && result.asset ? result.asset : null,
    error: result && result.ok ? '' : (result && result.code) || 'video-error-cancelled',
  });
}

async function videoImportFile(file, placeholder, options = {}) {
  const itemId = placeholder.id;
  const token = videoBeginImport(itemId);
  const anchor = { x: Number(placeholder.x) || 0, y: Number(placeholder.y) || 0 };
  const api = VIDEO_IPC();
  if (!api) {
    videoStoreImportResult(itemId, token, { ok: false, code: 'video-error-unavailable' });
    videoRemovePlaceholder(videoImportItem(itemId, token));
    videoEndImport(itemId, token);
    toast(videoT('Video preparation is not available in this build.'), 4600);
    return false;
  }
  const config = await videoEnsureConfig();
  let item = videoImportItem(itemId, token);
  if (!item) {
    videoStoreImportResult(itemId, token, { ok: false, code: 'video-error-cancelled' });
    videoEndImport(itemId, token);
    return false;
  }
  if (config && file.size > config.limits.WARN_SOURCE_BYTES) {
    const ok = await appConfirm(
      videoT('Video is larger than {size}. Preparing it may take a long time and use extra disk space. Continue?', {
        size: videoFormatBytes(config.limits.WARN_SOURCE_BYTES),
      }),
      videoT('Preparing a large video can take several minutes.'),
    );
    item = videoImportItem(itemId, token);
    if (!item) {
      videoStoreImportResult(itemId, token, { ok: false, code: 'video-error-cancelled' });
      videoEndImport(itemId, token);
      return false;
    }
    if (!ok) {
      videoStoreImportResult(itemId, token, { ok: false, code: 'video-error-cancelled' });
      videoRemovePlaceholder(item);
      videoEndImport(itemId, token);
      return false;
    }
  }

  let result = null;
  try {
    let filePath = '';
    try {
      if (api.pathForDroppedFile) filePath = api.pathForDroppedFile(file) || '';
    } catch { filePath = ''; }
    if (filePath) {
      result = await api.videoImportPath(filePath);
    } else {
      if (config && file.size > config.limits.MAX_IPC_BYTES) {
        result = { ok: false, code: 'video-error-bytes-too-large' };
      } else {
        const buffer = new Uint8Array(await file.arrayBuffer());
        result = await api.videoImportBytes(buffer, file.name || 'video');
      }
    }
  } catch (error) {
    console.warn('video import failed', error);
    result = { ok: false, code: 'video-error-io' };
  }

  item = videoImportItem(itemId, token);
  if (!item) {
    videoStoreImportResult(itemId, token, result);
    videoEndImport(itemId, token);
    return false;
  }
  if (!result || !result.ok || !result.asset) {
    videoStoreImportResult(itemId, token, result);
    videoRemovePlaceholder(item);
    videoEndImport(itemId, token);
    /* Toplu importta her dosya için ayrı toast yağmuru yerine çağıran
       özet gösterir; tek dosyada ayrıntılı hata korunur. */
    if (options.silent !== true) toast(videoErrorText(result && result.code), 5200);
    return false;
  }
  videoState.importResults.delete(itemId);
  /* The placeholder was 320×240; the real frame is usually larger and could
     now cover a neighbour. Re-check placement with the final geometry, but
     only when the user has not moved the pending tile in the meantime. */
  const unmoved = item.x === anchor.x && item.y === anchor.y;
  videoApplyAssetToItem(item, result.asset);
  videoCacheStatus(result.asset.id, null);
  videoEndImport(itemId, token);
  if (unmoved) placeAddedClearOfBoard([item]);
  syncAll();
  scheduleSave();
  return true;
}

async function addVideoFiles(files, atWorld) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return [];
  const api = VIDEO_IPC();
  if (!api) {
    toast(videoT('Video preparation is not available in this build.'), 4400);
    return [];
  }
  await videoEnsureConfig();
  pushUndo();
  const base = atWorld || screenToWorld({ x: stage.clientWidth / 2, y: stage.clientHeight / 2 });
  const maxW = (stage.clientWidth / state.view.scale) * 0.55;
  const maxH = (stage.clientHeight / state.view.scale) * 0.55;
  const size = videoDisplaySize(null, maxW, maxH);
  const added = [];
  for (const file of list) {
    const item = {
      id: 'it_' + newId(),
      kind: 'video',
      videoId: '',
      videoPending: true,
      videoName: file.name || 'video',
      x: base.x - size.w / 2,
      y: base.y - size.h / 2,
      w: size.w,
      h: size.h,
      rot: 0,
      z: nextZ(),
      videoZoom: 1,
      videoPanX: 0,
      videoPanY: 0,
      playbackRate: 1,
      volume: 1,
      muted: false,
      loop: false,
    };
    state.items.push(item);
    added.push(item);
    videoState.transient.set(item.id, { stage: 'import', progress: 0 });
  }
  layoutAdded(added, base);
  placeAddedClearOfBoard(added);
  selection = new Set(added.map(item => item.id));
  syncAll();
  syncSelection();

  let succeeded = 0;
  let failed = 0;
  for (let index = 0; index < added.length; index += 1) {
    const item = added[index];
    const ok = await videoImportFile(list[index], item, { silent: list.length > 1 });
    if (ok) succeeded += 1;
    else failed += 1;
  }
  if (list.length > 1) {
    if (succeeded && !failed) toast(videoT('{n} videos added', { n: succeeded }), 3200);
    else if (!succeeded && failed) toast(videoT('{n} videos could not be added', { n: failed }), 5200);
    else if (succeeded && failed) toast(videoT('{n} videos added · {m} failed', { n: succeeded, m: failed }), 4600);
  }
  return added;
}

function videoSerializePlayerSettings(item) {
  return {
    videoZoom: item.videoZoom,
    videoPanX: item.videoPanX,
    videoPanY: item.videoPanY,
    playbackRate: item.playbackRate,
    volume: item.volume,
    muted: item.muted,
    loop: item.loop,
  };
}

function videoSetStatus(text, isError) {
  if (!videoStatusEl) return;
  const value = String(text || '');
  if (videoStatusEl.textContent !== value) videoStatusEl.textContent = value;
  videoStatusEl.classList.toggle('is-error', !!isError);
  videoStatusEl.hidden = !value;
  /* A status message must stay readable even while the mouse is still. */
  if (value && videoState.active) videoBarShow();
}

function videoRefreshLocalizedStatus() {
  const active = videoState.active;
  if (!active) return;
  const item = getItem(active.itemId);
  if (!item) return;
  const transient = videoState.transient.get(item.id);
  if (!transient) return;
  if (transient.stage === 'error') {
    videoSetStatus(videoErrorText(transient.code), true);
  } else if (transient.stage === 'prepare') {
    const progress = Number(transient.progress) || 0;
    videoSetStatus(progress > 0
      ? videoT('Preparing video for playback… {n}%', { n: Math.round(progress) })
      : videoT('Preparing video…'), false);
  } else if (transient.stage === 'import') {
    videoSetStatus(videoT('Importing video…'), false);
  }
}

function videoSetProgress(percent) {
  if (!videoProgressEl) return;
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  videoProgressEl.value = value;
  videoProgressEl.hidden = !(value > 0 && value < 100);
}

function videoUpdateBar(item) {
  if (!videoBarEl || !item) return;
  const active = videoState.active && videoState.active.itemId === item.id ? videoState.active : null;
  const video = active && active.video;
  const duration = video && Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : videoItemDuration(item);
  const current = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const fps = videoItemFps(item);
  const playing = !!(video && !video.paused && !video.ended);
  const hasSource = !!(video && video.getAttribute('src'));
  videoBarEl.classList.toggle('is-playing', playing);

  if (videoPlayEl) {
    const label = playing ? videoT('Pause') : videoT('Play');
    videoPlayEl.dataset.state = playing ? 'pause' : 'play';
    videoPlayEl.setAttribute('aria-label', label);
    videoPlayEl.setAttribute('title', label);
    const icon = videoPlayEl.querySelector('svg');
    if (icon) icon.innerHTML = playing
      ? '<path d="M8 5h3v14H8zM13 5h3v14h-3z"/>'
      : '<path d="M8 5v14l11-7z"/>';
  }
  if (videoSeekEl) {
    const max = duration > 0 ? 1000 : 0;
    videoSeekEl.disabled = !(duration > 0);
    if (document.activeElement !== videoSeekEl) {
      const next = duration > 0 ? Math.round((current / duration) * 1000) : 0;
      if (videoSeekEl.value !== String(next)) videoSeekEl.value = String(next);
    }
    videoSeekEl.setAttribute('aria-valuetext', videoFormatTimecode(current, fps) + ' / ' + videoFormatTimecode(duration, fps));
    videoSeekEl.setAttribute('aria-label', videoT('Seek'));
  }
  if (videoTimeEl) {
    const text = videoFormatTimecode(current, fps) + ' / ' + videoFormatTimecode(duration, fps);
    if (videoTimeEl.textContent !== text) videoTimeEl.textContent = text;
    videoTimeEl.setAttribute('aria-label', videoT('Playback time'));
  }
  if (videoSpeedEl) {
    const rate = VIDEO_SPEEDS.includes(Number(item.playbackRate)) ? Number(item.playbackRate) : 1;
    if (videoSpeedEl.value !== String(rate)) videoSpeedEl.value = String(rate);
  }
  if (videoVolumeEl) {
    const volume = Number.isFinite(Number(item.volume)) ? Math.min(1, Math.max(0, Number(item.volume))) : 1;
    const value = String(Math.round(volume * 100));
    if (videoVolumeEl.value !== value) videoVolumeEl.value = value;
    videoVolumeEl.setAttribute('aria-label', videoT('Volume'));
  }
  if (videoMuteEl) {
    const muted = item.muted === true;
    videoMuteEl.dataset.muted = muted ? 'true' : 'false';
    videoMuteEl.setAttribute('aria-pressed', muted ? 'true' : 'false');
    const label = muted ? videoT('Unmute') : videoT('Mute');
    videoMuteEl.setAttribute('aria-label', label);
    videoMuteEl.setAttribute('title', label);
  }
  if (videoLoopEl) {
    const loop = item.loop === true;
    const label = videoT('Loop');
    videoLoopEl.setAttribute('aria-pressed', loop ? 'true' : 'false');
    videoLoopEl.setAttribute('aria-label', label);
    videoLoopEl.setAttribute('title', label);
    if (videoLoopEl.textContent !== label) videoLoopEl.textContent = label;
  }
  if (videoZoomResetEl) {
    const zoom = Math.round((Number(item.videoZoom) || 1) * 100);
    const label = videoNumber(zoom) + '%';
    if (videoZoomResetEl.textContent !== label) videoZoomResetEl.textContent = label;
    videoZoomResetEl.setAttribute('aria-label', videoT('Video zoom') + ': ' + label);
    videoZoomResetEl.setAttribute('title', videoT('Double-click to fit'));
  }
  const hasAsset = !!item.videoId;
  const known = hasAsset ? videoState.assets.get(item.videoId) : null;
  const knownMissing = !!known && (known.ok === false ||
    (known.ok === true && known.source === false && known.proxy === false));
  const missing = !hasAsset || knownMissing ||
    (videoState.transient.get(item.id) || {}).code === 'video-error-source-missing';
  if (videoRelinkEl) videoRelinkEl.hidden = !missing;
  const hasFrame = !!(video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0);
  if (videoAddFrameEl) videoAddFrameEl.hidden = !active || !hasSource || !hasFrame;
  if (videoPosterEl) videoPosterEl.hidden = !active || !hasAsset || !hasSource || !video;
  if (videoCancelPrepEl) videoCancelPrepEl.hidden = !(active && active.jobId);
  if (videoRetryPrepEl) {
    const transient = videoState.transient.get(item.id);
    const show = !!(active && transient && transient.stage === 'error' && !active.jobId);
    videoRetryPrepEl.hidden = !show;
    const label = videoT('Try again');
    videoRetryPrepEl.setAttribute('aria-label', label);
    videoRetryPrepEl.setAttribute('title', label);
    if (videoRetryPrepEl.textContent !== label) videoRetryPrepEl.textContent = label;
  }
  const busy = active && active.jobId;
  if (videoProgressEl) videoProgressEl.hidden = !busy;
  if (videoSeekEl) videoSeekEl.disabled = !(duration > 0) || !!busy || !hasSource;
}

function videoSyncUi() {
  if (!videoBarEl) return;
  /* Re-render may delete or hide items. Close every session whose tile is
     gone; each close pauses only its own decoder. */
  for (const session of [...videoState.sessions.values()]) {
    const live = getItem(session.itemId);
    if (!live || live.kind !== 'video' || live.hidden) videoClosePlayer(session.itemId);
  }
  const active = videoState.active;
  if (!active) {
    if (!videoBarEl.hidden) videoBarEl.hidden = true;
    videoStopTicker();
    return;
  }
  /* Playback is independent from the selection: clicking the board to draw
     or selecting another item must not stop the reference video. Only an
     explicit close, a second double-click or deleting the item ends it. */
  const item = getItem(active.itemId);
  if (!item || item.kind !== 'video' || item.hidden) {
    videoClosePlayer(active.itemId);
    return;
  }
  const wasHidden = videoBarEl.hidden;
  videoBarEl.hidden = false;
  videoUpdateBar(item);
  videoPositionBar();
  if (wasHidden) videoBarShow();
}

/** Makes an existing session the one the bar and keyboard control. */
function videoFocusSession(session, options = {}) {
  if (!session || videoState.sessions.get(session.itemId) !== session) return;
  const item = getItem(session.itemId);
  if (!item || item.kind !== 'video' || item.hidden) return;
  session.focusedAt = ++videoState.focusSeq;
  videoState.active = session;
  if (!videoBarEl) return;
  const wasHidden = videoBarEl.hidden;
  videoBarEl.hidden = false;
  videoUpdateBar(item);
  const transient = videoState.transient.get(item.id);
  if (transient) {
    videoSetProgress(transient.stage === 'prepare' ? Number(transient.progress) || 0 : 0);
    videoRefreshLocalizedStatus();
  } else {
    videoSetProgress(0);
    videoSetStatus('', false);
  }
  videoPositionBar();
  if (options.show !== false && wasHidden) videoBarShow();
  videoStartTicker();
}

/* ---------------- YouTube-style overlay chrome ---------------- */

const VIDEO_BAR_IDLE_MS = 2400;

function videoBarPlaying() {
  const active = videoState.active;
  return !!(active && active.video && !active.video.paused && !active.video.ended);
}

function videoBarShow() {
  if (!videoBarEl) return;
  if (videoState.hideTimer) {
    clearTimeout(videoState.hideTimer);
    videoState.hideTimer = 0;
  }
  videoBarEl.classList.remove('is-idle');
  const active = videoState.active;
  if (active && active.el) active.el.classList.remove('is-video-idle');
}

function videoBarScheduleHide() {
  if (!videoBarEl) return;
  if (videoState.hideTimer) {
    clearTimeout(videoState.hideTimer);
    videoState.hideTimer = 0;
  }
  if (!videoBarPlaying() || videoState.moreOpen) return;
  videoState.hideTimer = setTimeout(() => {
    videoState.hideTimer = 0;
    if (!videoBarPlaying() || videoState.moreOpen) return;
    /* Never fade the controls out from under the pointer or keyboard focus. */
    if (videoBarEl.matches(':hover') || videoBarEl.contains(document.activeElement)) return;
    videoBarEl.classList.add('is-idle');
    const active = videoState.active;
    if (active && active.el) active.el.classList.add('is-video-idle');
  }, VIDEO_BAR_IDLE_MS);
}

function videoBarWake() {
  if (!videoBarEl) return;
  videoBarShow();
  videoBarScheduleHide();
}

function videoSetMoreOpen(open) {
  const next = !!open && !!videoMoreEl;
  videoState.moreOpen = next;
  if (videoMoreEl) videoMoreEl.hidden = !next;
  if (videoMoreBtnEl) videoMoreBtnEl.setAttribute('aria-expanded', next ? 'true' : 'false');
  if (next) videoBarShow();
  else videoBarScheduleHide();
  videoPositionBar();
}

/* The main toolbar is a fixed dock above the stage. A video settings panel
   can fit inside the viewport and still slide underneath it, so its bottom
   edge is the real top limit for the panel. */
function videoToolbarDockRect() {
  const dock = document.getElementById('barDock') || document.getElementById('bar');
  if (!dock) return null;
  const rect = dock.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2 || rect.top > innerHeight / 2) return null;
  return rect;
}

function videoPositionBar() {
  if (!videoBarEl || videoBarEl.hidden) return;
  const active = videoState.active;
  if (!active) return;
  const el = elMap.get(active.itemId) || active.el;
  if (!el || !el.isConnected) return;
  const rect = el.getBoundingClientRect();
  if (!(rect.width > 0) || !(rect.height > 0)) return;
  const margin = 8;
  const maxWidth = Math.max(220, innerWidth - margin * 2);
  const width = Math.max(240, Math.min(rect.width, maxWidth));
  const roundedWidth = Math.round(width) + 'px';
  if (videoBarEl.style.width !== roundedWidth) videoBarEl.style.width = roundedWidth;
  const barHeight = videoBarEl.offsetHeight || 46;
  let left = rect.left + (rect.width - width) / 2;
  left = Math.max(margin, Math.min(left, innerWidth - width - margin));
  let top = rect.bottom - barHeight - 4;
  if (top + barHeight > innerHeight - margin) top = innerHeight - margin - barHeight;
  if (top < margin) top = margin;
  const nextLeft = Math.round(left) + 'px';
  const nextTop = Math.round(top) + 'px';
  if (videoBarEl.style.left !== nextLeft) videoBarEl.style.left = nextLeft;
  if (videoBarEl.style.top !== nextTop) videoBarEl.style.top = nextTop;
  videoBarEl.classList.toggle('is-narrow', width < 380);
  /* Place the settings panel above the bar unless it would leave the viewport
     or slide under the main toolbar. offsetHeight is layout-stable regardless
     of which side the panel uses. */
  if (videoState.moreOpen && videoMoreEl) {
    const panelWidth = videoMoreEl.offsetWidth || 304;
    const panelHeight = videoMoreEl.offsetHeight || 0;
    /* A short bar near the left edge would push a right-anchored panel off
       screen; align it to the bar's left edge when that side has room. */
    const rightAnchoredLeft = left + width - 6 - panelWidth;
    const leftAnchoredLeft = left + 6;
    const alignLeft = rightAnchoredLeft < margin &&
      leftAnchoredLeft + panelWidth <= innerWidth - margin;
    videoBarEl.classList.toggle('is-more-left', alignLeft);
    const panelLeft = alignLeft ? leftAnchoredLeft : rightAnchoredLeft;
    const aboveTop = top - 6 - panelHeight;
    const dock = videoToolbarDockRect();
    const overlapsDock = !!dock && panelLeft < dock.right &&
      panelLeft + panelWidth > dock.left && aboveTop < dock.bottom;
    const safeTop = overlapsDock ? Math.max(margin, dock.bottom + 12) : margin;
    const belowTop = top + barHeight + 6;
    const spaceAbove = Math.max(0, top - 6 - safeTop);
    const spaceBelow = Math.max(0, innerHeight - margin - belowTop);
    const fitsAbove = panelHeight <= spaceAbove;
    const fitsBelow = panelHeight <= spaceBelow;
    const below = !fitsAbove && (fitsBelow || spaceBelow > spaceAbove);
    videoBarEl.classList.toggle('is-more-below', below);
    /* On very short windows neither side fits; cap the panel so it can never
       cover the toolbar or leave the viewport. */
    const available = below ? spaceBelow : spaceAbove;
    if (panelHeight > available + 0.5) {
      videoMoreEl.style.maxHeight = Math.max(96, Math.floor(available)) + 'px';
    } else if (videoMoreEl.style.maxHeight) {
      videoMoreEl.style.maxHeight = '';
    }
  } else {
    videoBarEl.classList.remove('is-more-below', 'is-more-left');
    if (videoMoreEl && videoMoreEl.style.maxHeight) videoMoreEl.style.maxHeight = '';
  }
}

function videoStartTicker() {
  if (!videoState.active || videoState.raf) return;
  const tick = () => {
    videoState.raf = 0;
    const active = videoState.active;
    if (!active || videoState.sessions.get(active.itemId) !== active) return;
    const item = getItem(active.itemId);
    if (item) {
      if (!active.video || !active.video.paused) videoUpdateBar(item);
      videoPositionBar();
    }
    videoState.raf = requestAnimationFrame(tick);
  };
  videoState.raf = requestAnimationFrame(tick);
}

function videoStopTicker() {
  if (videoState.raf) {
    cancelAnimationFrame(videoState.raf);
    videoState.raf = 0;
  }
}

function videoPlayUrl(active, url, usingProxy) {
  if (!active || !url || videoState.sessions.get(active.itemId) !== active) return;
  const video = active.video;
  if (!video) return;
  active.url = url;
  active.usingProxy = !!usingProxy;
  if (video.getAttribute('src') !== url) {
    video.src = url;
    video.load();
  }
  const playAttempt = video.play();
  if (playAttempt && typeof playAttempt.catch === 'function') {
    playAttempt.catch(error => {
      if (videoState.sessions.get(active.itemId) !== active) return;
      if (!error || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') {
        if (videoIsFocused(active)) videoSetStatus(videoT('Play'), false);
        return;
      }
      if (!active.usingProxy) {
        active.forceProxy = true;
        videoRequestProxy(active);
      } else if (videoIsFocused(active)) {
        videoSetStatus(videoErrorText('video-error-transcode'), true);
      }
    });
  }
}

async function videoRequestProxy(active) {
  if (!active) return;
  const api = VIDEO_IPC();
  const item = getItem(active.itemId);
  if (!api || !item || !item.videoId) return;
  const assetId = item.videoId;
  active.proxyWaiting = true;
  active.proxySettled = false;
  videoSetTransient(item, 'prepare', { progress: 0 });
  if (videoIsFocused(active)) videoSetStatus(videoT('Preparing video…'), false);
  try {
    const result = await api.videoRequestProxy(assetId);
    active.proxyWaiting = false;
    if (videoState.sessions.get(active.itemId) !== active) {
      /* Close/reopen while invoke was in flight. Do not leave an unowned
         transcode running, but never cancel a job adopted by another live
         session for the same asset. */
      if (result && result.ok && result.jobId) {
        let adopted = false;
        for (const session of videoState.sessions.values()) {
          const live = getItem(session.itemId);
          if (live && live.videoId === assetId &&
              (session.proxyWaiting || session.jobId === result.jobId)) {
            adopted = true;
            break;
          }
        }
        if (!adopted) api.videoCancel(result.jobId).catch(() => { /* already gone */ });
      }
      return;
    }
    /* A terminal job event may have arrived before the invoke response. */
    if (active.proxySettled) return;
    if (result && result.ok && result.cached) {
      active.proxySettled = true;
      videoPlayUrl(active, `/__media/proxy/${assetId}`, true);
      videoSetTransient(item, null);
      if (videoIsFocused(active)) videoSetStatus('', false);
      if (videoIsFocused(active)) videoSetProgress(0);
      return;
    }
    if (result && result.ok && result.jobId) {
      active.jobId = result.jobId;
      const pending = active.pendingJobEvents && active.pendingJobEvents.get(result.jobId);
      if (active.pendingJobEvents) active.pendingJobEvents.clear();
      if (pending) {
        videoHandleJobEvent(pending);
        if (active.proxySettled) return;
      }
      if (videoIsFocused(active)) videoSetStatus(videoT('Preparing video…'), false);
      if (videoIsFocused(active)) videoUpdateBar(item);
      return;
    }
    active.proxySettled = true;
    const code = result && result.code || 'video-error-transcode';
    videoSetTransient(item, 'error', { code });
    if (videoIsFocused(active)) videoSetStatus(videoErrorText(code), true);
  } catch {
    active.proxyWaiting = false;
    if (videoState.sessions.get(active.itemId) !== active || active.proxySettled) return;
    active.proxySettled = true;
    videoSetTransient(item, 'error', { code: 'video-error-transcode' });
    if (videoIsFocused(active)) videoSetStatus(videoErrorText('video-error-transcode'), true);
  }
}

async function videoOpenPlayer(item) {
  if (!item || item.kind !== 'video') return;
  const existing = videoSessionFor(item);
  if (existing) {
    /* A second double-click on the focused tile closes it. A double-click on
       another playing tile moves the bar there without stopping either. */
    if (videoIsFocused(existing)) videoClosePlayer(item.id);
    else videoFocusSession(existing);
    return;
  }
  const api = VIDEO_IPC();
  if (!api) {
    toast(videoT('Video preparation is not available in this build.'), 4200);
    return;
  }
  const el = elMap.get(item.id);
  if (!el) return;
  const video = el.querySelector('.videoEl');
  if (!video) return;
  /* Decoder cap: stop the least recently controlled video first. */
  let evicted = false;
  while (videoState.sessions.size >= VIDEO_MAX_SESSIONS) {
    let oldest = null;
    for (const session of videoState.sessions.values()) {
      if (!oldest || (session.focusedAt || 0) < (oldest.focusedAt || 0)) oldest = session;
    }
    if (!oldest) break;
    videoClosePlayer(oldest.itemId);
    evicted = true;
  }
  if (evicted && Date.now() - videoLimitToastAt > 5000) {
    videoLimitToastAt = Date.now();
    toast(videoT('The oldest video was stopped to keep playback smooth.'), 3400);
  }

  const session = {
    itemId: item.id,
    video,
    el,
    url: '',
    jobId: '',
    usingProxy: false,
    proxyWaiting: false,
    proxySettled: false,
    forceProxy: false,
    token: 'vopen_' + Date.now(),
    focusedAt: ++videoState.focusSeq,
  };
  videoState.sessions.set(item.id, session);
  videoState.active = session;
  videoBarEl.hidden = false;
  videoPositionBar();
  videoStartTicker();

  if (!item.videoId) {
    videoSetTransient(item, 'error', { code: 'video-error-source-missing' });
    videoSetStatus(videoErrorText('video-error-source-missing'), true);
    videoUpdateBar(item);
    videoBarShow();
    return;
  }

  videoSetStatus(videoT('Preparing video…'), false);
  videoSetProgress(0);
  videoUpdateBar(item);
  videoBarShow();

  video.onplay = () => {
    session.el.classList.add('is-playing');
    videoStartTicker();
    if (!videoIsFocused(session)) return;
    const current = getItem(session.itemId);
    if (current) videoUpdateBar(current);
    videoBarWake();
  };
  video.onpause = () => {
    session.el.classList.remove('is-playing');
    /* Keep the positioning ticker alive; the bar must follow a paused item
       while the board is panned, zoomed or dragged. */
    if (!videoIsFocused(session)) return;
    const current = getItem(session.itemId);
    if (current) videoUpdateBar(current);
    videoBarShow();
  };
  video.onended = () => {
    if (!videoIsFocused(session)) return;
    const current = getItem(session.itemId);
    if (current) videoUpdateBar(current);
    videoBarShow();
  };
  video.ontimeupdate = () => {
    if (!videoIsFocused(session)) return;
    const current = getItem(session.itemId);
    if (current) videoUpdateBar(current);
  };
  video.ondurationchange = () => {
    const current = getItem(session.itemId);
    if (current && Number.isFinite(video.duration) && video.duration > 0) {
      current.videoDuration = video.duration;
      scheduleSave();
      if (videoIsFocused(session)) videoUpdateBar(current);
    }
  };
  video.onloadeddata = () => {
    const media = session.el.querySelector('.videoMedia');
    if (media) media.classList.add('has-frame');
    if (!videoIsFocused(session)) return;
    const current = getItem(session.itemId);
    if (current) videoUpdateBar(current);
  };
  video.onerror = () => {
    if (videoState.sessions.get(session.itemId) !== session) return;
    const current = getItem(session.itemId);
    if (!session.usingProxy && !session.forceProxy) {
      session.forceProxy = true;
      videoRequestProxy(session);
      return;
    }
    if (current) videoSetTransient(current, 'error', { code: 'video-error-transcode' });
    if (videoIsFocused(session)) videoSetStatus(videoErrorText('video-error-transcode'), true);
  };

  try {
    const videoId = item.videoId;
    const status = await api.videoStatus(videoId);
    if (videoState.sessions.get(session.itemId) !== session) return;
    if (status && status.ok) {
      videoCacheStatus(videoId, status);
      const asset = status.asset || null;
      const meta = asset && asset.meta ? asset.meta : {};
      if (!item.videoW && meta.width) item.videoW = meta.width;
      if (!item.videoH && meta.height) item.videoH = meta.height;
      if (!item.videoDuration && meta.duration) item.videoDuration = meta.duration;
      if (meta.fps) item.videoFps = meta.fps;
      const native = asset && asset.native;
      let canNative = false;
      if (native && native.candidate && native.mimeWithCodecs) {
        try { canNative = video.canPlayType(native.mimeWithCodecs) !== ''; } catch { canNative = false; }
      }
      if (status.proxy) {
        videoPlayUrl(session, status.asset.urls.proxy, true);
        videoSetTransient(item, null);
        if (videoIsFocused(session)) videoSetStatus('', false);
      } else if (canNative && status.source) {
        videoPlayUrl(session, status.asset.urls.source, false);
        videoSetTransient(item, null);
        if (videoIsFocused(session)) videoSetStatus('', false);
      } else if (status.source || status.proxy) {
        session.jobId = '';
        videoSetTransient(item, 'prepare', { progress: 0 });
        await videoRequestProxy(session);
      } else {
        videoSetTransient(item, 'error', { code: 'video-error-source-missing' });
        if (videoIsFocused(session)) videoSetStatus(videoErrorText('video-error-source-missing'), true);
      }
    } else {
      const code = status && status.code || 'video-error-source-missing';
      videoSetTransient(item, 'error', { code });
      if (videoIsFocused(session)) videoSetStatus(videoErrorText(code), true);
    }
  } catch {
    if (videoIsFocused(session)) videoSetStatus(videoErrorText('video-error-io'), true);
  }
}

function videoTogglePlay() {
  const active = videoState.active;
  if (!active) return;
  const video = active.video;
  if (!video || !video.getAttribute('src')) return;
  if (video.paused || video.ended) {
    if (video.ended) video.currentTime = 0;
    const attempt = video.play();
    if (attempt && attempt.catch) attempt.catch(() => { /* bar shows pause/play state */ });
  } else {
    video.pause();
  }
}

function videoSeekBy(seconds) {
  const active = videoState.active;
  if (!active || !active.video) return;
  const video = active.video;
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  if (!(duration > 0)) return;
  const next = Math.min(Math.max(0, video.currentTime + Number(seconds || 0)), Math.max(0, duration - 1e-3));
  video.currentTime = next;
  const item = getItem(active.itemId);
  if (item) videoUpdateBar(item);
}

function videoStepFrame(direction) {
  const active = videoState.active;
  if (!active || !active.video) return;
  const item = getItem(active.itemId);
  if (!item) return;
  const video = active.video;
  if (!video.paused) video.pause();
  const step = 1 / videoItemFps(item);
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  const next = Math.min(Math.max(0, video.currentTime + direction * step), Math.max(0, duration - 1e-3));
  video.currentTime = next;
  videoUpdateBar(item);
}

function videoSetZoom(item, zoom, anchor) {
  if (!item || item.kind !== 'video') return;
  const next = Math.min(VIDEO_PLAYER_MAX_ZOOM, Math.max(VIDEO_PLAYER_MIN_ZOOM, Number(zoom) || 1));
  item.videoZoom = Math.round(next * 1000) / 1000;
  if (item.videoZoom <= 1.001) {
    item.videoZoom = 1;
    item.videoPanX = 0;
    item.videoPanY = 0;
  } else if (item.videoPanX || item.videoPanY) {
    item.videoPanX = Math.min(1, Math.max(-1, Number(item.videoPanX) || 0));
    item.videoPanY = Math.min(1, Math.max(-1, Number(item.videoPanY) || 0));
  }
  const el = elMap.get(item.id);
  if (el) updateItemEl(item, el);
  if (videoState.active && videoState.active.itemId === item.id) videoUpdateBar(item);
  if (anchor !== false) scheduleSave();
}

let videoZoomUndoAt = 0;
let videoZoomUndoKey = '';

function videoZoomBy(item, factor, pushSnapshot) {
  if (!item) return;
  if (pushSnapshot) {
    /* Holding +/− is one gesture, but an unrelated undoable edit in between
       always starts a new snapshot. Stack depth is part of the identity. */
    const now = Date.now();
    const before = `${item.id}|${undoStack.length}|${redoStack.length}`;
    if (videoZoomUndoKey !== before || now - videoZoomUndoAt > 900) {
      pushUndo();
      videoZoomUndoAt = now;
      videoZoomUndoKey = `${item.id}|${undoStack.length}|${redoStack.length}`;
    }
  }
  videoSetZoom(item, (Number(item.videoZoom) || 1) * factor, false);
  scheduleSave();
}

function videoSetSourceMissing(item, code) {
  if (!item) return;
  videoSetTransient(item, 'error', { code });
  if (videoSessionFocused(item)) {
    videoSetStatus(videoErrorText(code), true);
  }
}

function videoClosePlayer(itemId = '') {
  const targetId = itemId || (videoState.active && videoState.active.itemId) || '';
  const session = targetId ? videoState.sessions.get(targetId) : null;
  if (!session) {
    if (videoState.active) return;
    if (videoBarEl) {
      videoBarEl.hidden = true;
      videoBarEl.classList.remove('is-idle');
    }
    if (videoMoreEl) videoMoreEl.hidden = true;
    if (videoMoreBtnEl) videoMoreBtnEl.setAttribute('aria-expanded', 'false');
    return;
  }
  const focused = videoIsFocused(session);
  /* Fully synchronous: opening/closing another video must not be followed by
     an awaited cancellation that later hides the surviving player's bar. */
  videoState.sessions.delete(targetId);
  if (focused) {
    videoState.active = null;
    if (videoState.hideTimer) {
      clearTimeout(videoState.hideTimer);
      videoState.hideTimer = 0;
    }
    videoState.moreOpen = false;
    if (videoBarEl) videoBarEl.classList.remove('is-idle', 'is-more-below');
    if (videoMoreEl) videoMoreEl.hidden = true;
    if (videoMoreBtnEl) videoMoreBtnEl.setAttribute('aria-expanded', 'false');
  }
  session.proxyWaiting = false;
  session.proxySettled = true;
  const item = getItem(targetId);
  if (session.jobId) {
    const jobId = session.jobId;
    session.jobId = '';
    /* Closing one duplicate must not cancel a transcode another live session
       is still waiting for. */
    let shared = false;
    for (const other of videoState.sessions.values()) {
      const live = getItem(other.itemId);
      if (other.jobId === jobId ||
          (item && live && live.videoId === item.videoId && other.proxyWaiting)) {
        shared = true;
        break;
      }
    }
    if (!shared) {
      const api = VIDEO_IPC();
      if (api) api.videoCancel(jobId).catch(() => { /* job may be gone */ });
    }
  }
  const video = session.video;
  if (video) {
    try { video.pause(); } catch { /* element may be gone */ }
    video.onplay = null;
    video.onpause = null;
    video.onended = null;
    video.ontimeupdate = null;
    video.ondurationchange = null;
    video.onloadeddata = null;
    video.onerror = null;
    try {
      video.removeAttribute('src');
      video.load();
    } catch { /* element may be gone */ }
  }
  if (session.el) {
    session.el.classList.remove('is-playing', 'is-video-idle');
    const media = session.el.querySelector('.videoMedia');
    if (media) media.classList.remove('has-frame');
  }
  if (item) {
    if (item.videoId) videoSetTransient(item, null);
    else videoRenderOverlay(item, elMap.get(item.id));
  }
  if (!focused) return;

  videoSetProgress(0);
  videoSeekPreviewHide();
  videoSetStatus('', false);
  /* The bar moves to the most recently controlled surviving video. */
  let next = null;
  for (const candidate of videoState.sessions.values()) {
    const live = getItem(candidate.itemId);
    if (!live || live.kind !== 'video' || live.hidden) continue;
    if (!next || (candidate.focusedAt || 0) > (next.focusedAt || 0)) next = candidate;
  }
  if (next) {
    videoFocusSession(next, { show: false });
    videoBarShow();
    videoBarScheduleHide();
    return;
  }
  videoStopTicker();
  if (videoBarEl) videoBarEl.hidden = true;
  try { stage.focus({ preventScroll: true }); } catch { /* stage may not be focusable */ }
}

/** Project switches and page teardown release every decoder, not just one. */
function videoCloseAllPlayers() {
  for (const id of [...videoState.sessions.keys()]) videoClosePlayer(id);
  /* Defensive: a partially constructed session must not keep the bar alive. */
  videoState.sessions.clear();
  videoState.active = null;
  videoStopTicker();
  if (videoBarEl) {
    videoBarEl.hidden = true;
    videoBarEl.classList.remove('is-idle', 'is-more-below');
  }
  if (videoMoreEl) videoMoreEl.hidden = true;
  if (videoMoreBtnEl) videoMoreBtnEl.setAttribute('aria-expanded', 'false');
  videoSetProgress(0);
  videoSetStatus('', false);
}

function videoCancelPreparation() {
  const active = videoState.active;
  if (!active || !active.jobId) return;
  const api = VIDEO_IPC();
  if (api) api.videoCancel(active.jobId).catch(() => { /* already gone */ });
  active.jobId = '';
  active.proxyWaiting = false;
  active.proxySettled = true;
  const item = getItem(active.itemId);
  if (item) videoSetTransient(item, 'error', { code: 'video-error-cancelled' });
  videoSetStatus(videoErrorText('video-error-cancelled'), true);
  videoSetProgress(0);
  if (item) videoUpdateBar(item);
}

function videoHandleJobEvent(payload) {
  if (!payload || payload.type !== 'video-job' || !payload.jobId) return;
  /* Proxy jobs are per asset; route the event to every live session that
     uses it. Unfocused sessions update their tile silently. */
  for (const active of [...videoState.sessions.values()]) {
    const item = getItem(active.itemId);
    if (!item || item.videoId !== payload.assetId) continue;
    videoHandleSessionJobEvent(active, item, payload);
  }
}

function videoHandleSessionJobEvent(active, item, payload) {
  const focused = videoIsFocused(active);
  if (!active.jobId) {
    /* The invoke response has not told us which job this session owns yet.
       Never adopt an unknown job: only remember terminal events so the exact
       job can be reconciled when its response arrives. */
    if (!active.proxyWaiting || active.proxySettled) return;
    if (['done', 'cancelled', 'error'].includes(payload.status)) {
      if (!active.pendingJobEvents) active.pendingJobEvents = new Map();
      active.pendingJobEvents.set(payload.jobId, payload);
    }
    return;
  }
  if (active.jobId !== payload.jobId || active.proxySettled) return;
  if (payload.status === 'queued' || payload.status === 'running') {
    const progress = Number(payload.progress) || 0;
    videoSetTransient(item, 'prepare', { progress });
    if (focused) {
      videoSetProgress(progress);
      videoSetStatus(videoT('Preparing video for playback… {n}%', { n: Math.round(progress) }), false);
      videoUpdateBar(item);
    }
    return;
  }
  /* Terminal events from an older job must not cancel, fail or start the
     newer session for the same asset. */
  active.proxySettled = true;
  if (payload.status === 'done') {
    active.jobId = '';
    videoSetTransient(item, null);
    if (focused) {
      videoSetProgress(0);
      videoSetStatus('', false);
    }
    videoPlayUrl(active, `/__media/proxy/${payload.assetId}`, true);
    return;
  }
  if (payload.status === 'cancelled') {
    active.jobId = '';
    videoSetTransient(item, 'error', { code: 'video-error-cancelled' });
    if (focused) {
      videoSetProgress(0);
      videoSetStatus(videoErrorText('video-error-cancelled'), true);
    }
    return;
  }
  active.jobId = '';
  videoSetTransient(item, 'error', { code: payload.code || 'video-error-transcode' });
  if (focused) {
    videoSetProgress(0);
    videoSetStatus(videoErrorText(payload.code || 'video-error-transcode'), true);
    videoUpdateBar(item);
  }
}

/* ---------------- video zoom/pan pointer + wheel ---------------- */

let videoPanDrag = null;

stage.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  const media = event.target.closest && event.target.closest('.videoMedia');
  const itemEl = media && media.closest('.item');
  /* Touching any playing video hands the single overlay bar to it while all
     other videos keep running. */
  if (itemEl) {
    const touched = videoState.sessions.get(itemEl.dataset.id);
    if (touched && !videoIsFocused(touched)) videoFocusSession(touched);
  }
  const active = videoState.active;
  if (!active || !itemEl || itemEl.dataset.id !== active.itemId) return;
  const item = getItem(active.itemId);
  if (!item || (Number(item.videoZoom) || 1) <= 1.001) return;
  event.preventDefault();
  event.stopPropagation();
  videoPanDrag = {
    pointerId: event.pointerId,
    itemId: item.id,
    sx: event.clientX,
    sy: event.clientY,
    panX: Number(item.videoPanX) || 0,
    panY: Number(item.videoPanY) || 0,
    undo: false,
  };
}, true);

window.addEventListener('pointermove', event => {
  if (!videoPanDrag || event.pointerId !== videoPanDrag.pointerId) return;
  const item = getItem(videoPanDrag.itemId);
  if (!item) { videoPanDrag = null; return; }
  const zoom = Math.max(1, Number(item.videoZoom) || 1);
  const spanX = Math.max(1, (Number(item.w) || 0) * (zoom - 1) / 2);
  const spanY = Math.max(1, (Number(item.h) || 0) * (zoom - 1) / 2);
  const dx = (event.clientX - videoPanDrag.sx) / Math.max(0.0001, state.view.scale);
  const dy = (event.clientY - videoPanDrag.sy) / Math.max(0.0001, state.view.scale);
  if (!dx && !dy) return;
  /* A click without movement (including a double-click) is not an undo step. */
  if (!videoPanDrag.undo) {
    pushUndo();
    videoPanDrag.undo = true;
  }
  item.videoPanX = Math.min(1, Math.max(-1, videoPanDrag.panX + dx / spanX));
  item.videoPanY = Math.min(1, Math.max(-1, videoPanDrag.panY + dy / spanY));
  const el = elMap.get(item.id);
  if (el) updateItemEl(item, el);
  scheduleSave();
});

function videoEndPan(event) {
  if (!videoPanDrag) return;
  if (event && event.pointerId !== undefined && event.pointerId !== videoPanDrag.pointerId) return;
  videoPanDrag = null;
  scheduleSave();
}
window.addEventListener('pointerup', videoEndPan);
window.addEventListener('pointercancel', videoEndPan);

let videoWheelUndoAt = 0;
let videoWheelUndoKey = '';
stage.addEventListener('wheel', event => {
  if (!event.ctrlKey) return;
  const media = event.target.closest && event.target.closest('.videoMedia');
  const itemEl = media && media.closest('.item');
  if (itemEl) {
    const touched = videoState.sessions.get(itemEl.dataset.id);
    if (touched && !videoIsFocused(touched)) videoFocusSession(touched);
  }
  const active = videoState.active;
  if (!active || !itemEl || itemEl.dataset.id !== active.itemId) return;
  event.preventDefault();
  event.stopPropagation();
  const item = getItem(active.itemId);
  if (!item) return;
  const now = Date.now();
  const before = `${item.id}|${undoStack.length}|${redoStack.length}`;
  if (videoWheelUndoKey !== before || now - videoWheelUndoAt > 900) {
    pushUndo();
    videoWheelUndoAt = now;
    videoWheelUndoKey = `${item.id}|${undoStack.length}|${redoStack.length}`;
  }
  const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0015) * 2);
  videoSetZoom(item, (Number(item.videoZoom) || 1) * factor, false);
  scheduleSave();
}, { capture: true, passive: false });

/* ---------------- keyboard: only the selected video ---------------- */

function videoKeyboardTarget(item) {
  if (!item || item.kind !== 'video') return false;
  if (selection.size !== 1 || !selection.has(item.id)) return false;
  const ae = document.activeElement;
  if (!ae) return true;
  if (ae.isContentEditable) return false;
  if (/^(INPUT|SELECT|TEXTAREA|BUTTON|A|SUMMARY)$/.test(ae.tagName)) return false;
  if (ae.closest && ae.closest('#videoBar')) return false;
  return true;
}

function videoKeyboardActive(item) {
  if (!videoState.active || !item) return false;
  if (videoState.active.itemId !== item.id) return false;
  return videoKeyboardTarget(item);
}

window.addEventListener('keydown', event => {
  const active = videoState.active;
  const key = String(event.key || '');
  if (!active) {
    /* Keyboard users can open the selected video without a mouse. */
    if (key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (selection.size !== 1) return;
    const only = getItem([...selection][0]);
    if (!videoKeyboardTarget(only)) return;
    event.preventDefault();
    event.stopPropagation();
    videoOpenPlayer(only);
    return;
  }
  /* Escape always closes the floating player, even after the item lost the
     selection while the video kept playing. */
  if (key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    videoClosePlayer();
    return;
  }
  const item = getItem(active.itemId);
  if (!videoKeyboardActive(item)) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.code === 'Space' || key === ' ') {
    event.preventDefault();
    event.stopPropagation();
    videoTogglePlay();
    return;
  }
  if (key === ',' || event.code === 'Comma') {
    event.preventDefault();
    event.stopPropagation();
    videoStepFrame(-1);
    return;
  }
  if (key === '.' || event.code === 'Period') {
    event.preventDefault();
    event.stopPropagation();
    videoStepFrame(1);
    return;
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    event.preventDefault();
    event.stopPropagation();
    const amount = (key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 5);
    videoSeekBy(amount);
    return;
  }
  if (key === '+' || key === '=' || key === '_' || key === '-') {
    event.preventDefault();
    event.stopPropagation();
    videoZoomBy(item, key === '+' || key === '=' ? 1.25 : 0.8, true);
  }
}, true);

/* ---------------- import, relink and poster controls ---------------- */

async function videoRelink(item, file) {
  if (!item || !file) return false;
  const api = VIDEO_IPC();
  if (!api) return false;
  const itemId = item.id;
  const token = videoBeginImport(itemId);
  const originPlayer = videoSessionFor(itemId);
  pushUndo();
  videoSetStatus(videoT('Importing video…'), false);
  let result = null;
  try {
    let filePath = '';
    try { if (api.pathForDroppedFile) filePath = api.pathForDroppedFile(file) || ''; } catch { filePath = ''; }
    if (filePath) result = await api.videoImportPath(filePath);
    else {
      const buffer = new Uint8Array(await file.arrayBuffer());
      result = await api.videoImportBytes(buffer, file.name || 'video');
    }
  } catch {
    result = { ok: false, code: 'video-error-io' };
  }
  const live = videoImportItem(itemId, token);
  if (!live) { videoEndImport(itemId, token); return false; }
  if (!result || !result.ok || !result.asset) {
    videoEndImport(itemId, token);
    videoSetStatus(videoErrorText(result && result.code), true);
    toast(videoErrorText(result && result.code), 5000);
    return false;
  }
  videoApplyAssetToItem(live, result.asset);
  videoCacheStatus(result.asset.id, null);
  videoSetTransient(live, null);
  videoSetStatus('', false);
  videoEndImport(itemId, token);
  syncAll();
  scheduleSave();
  /* Closing or selecting another player during relink is a user decision;
     completion applies the asset but must not reopen the old session. */
  if (originPlayer && videoSessionFor(itemId) === originPlayer && videoIsFocused(originPlayer) &&
      selection.size === 1 && selection.has(itemId)) {
    videoClosePlayer(itemId);
    videoOpenPlayer(live);
  }
  return true;
}

async function videoUseCurrentFrameAsPoster() {
  const active = videoState.active;
  if (!active) return;
  const item = getItem(active.itemId);
  const api = VIDEO_IPC();
  if (!item || !item.videoId || !api || !api.videoSetPoster) return;
  const seconds = Number(active.video.currentTime) || 0;
  try {
    const result = await api.videoSetPoster(item.videoId, seconds);
    if (result && result.ok) {
      videoState.posterBust.set(item.videoId, String(Date.now()));
      const el = elMap.get(item.id);
      if (el) updateItemEl(item, el);
      if (videoIsFocused(active)) {
        videoSetStatus(videoT('Poster updated'), false);
        setTimeout(() => {
          if (videoIsFocused(active)) videoSetStatus('', false);
        }, 2200);
      }
    } else if (videoIsFocused(active)) {
      videoSetStatus(videoErrorText(result && result.code || 'video-error-transcode'), true);
    }
  } catch {
    if (videoIsFocused(active)) videoSetStatus(videoErrorText('video-error-transcode'), true);
  }
}

/** Grabs the focused video's current frame as a PNG and adds it beside the
    source item. The poster action stays separate: it replaces the thumbnail,
    while this creates a normal board image. */
/* The captured frame lands to the right of its source. If that edge is off
   screen or under the floating selection panel, pan just enough to reveal the
   pair instead of zooming in on the whole board. */
function videoRevealFrameItem(added) {
  if (!added) return;
  const scale = Number(state.view.scale) || 1;
  const vw = stage.clientWidth;
  const vh = stage.clientHeight;
  const panel = document.getElementById('itemBar');
  let rightInset = 0;
  if (panel && !panel.hidden && panel.dataset.detached !== '1') {
    const rect = panel.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    /* Only reserve space when the floating panel really covers the right
       side; a user-dragged panel on the left must not push the frame away. */
    if (rect.width > 0 && rect.left > stageRect.left + stageRect.width / 2) {
      rightInset = Math.min(stageRect.width / 2, stageRect.right - rect.left + 16);
    }
  }
  const pad = 40;
  const left = added.x * scale + state.view.x;
  const right = (added.x + added.w) * scale + state.view.x;
  const top = added.y * scale + state.view.y;
  const bottom = (added.y + added.h) * scale + state.view.y;
  let dx = 0;
  let dy = 0;
  const maxRight = vw - rightInset - pad;
  if (right > maxRight) dx = maxRight - right;
  else if (left < pad) dx = pad - left;
  if (bottom > vh - pad) dy = vh - pad - bottom;
  else if (top < pad) dy = pad - top;
  if (!dx && !dy) return;
  state.view.x += dx;
  state.view.y += dy;
  applyView();
}

async function videoAddCurrentFrameToBoard() {
  const active = videoState.active;
  if (!active || videoState.sessions.get(active.itemId) !== active) return;
  const item = getItem(active.itemId);
  const video = active.video;
  if (!item || !video) return;
  if (!(video.readyState >= 2) || !(video.videoWidth > 0) || !(video.videoHeight > 0)) {
    videoSetStatus(videoT('Wait for the video frame, then try again.'), true);
    return;
  }
  let file = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('blob')), 'image/png');
    });
    const base = String(item.videoName || 'video').replace(/\.[^.]+$/, '') || 'video';
    const stamp = videoFormatTimecode(Number(video.currentTime) || 0, videoItemFps(item))
      .replace(/[:.]/g, '-');
    file = new File([blob], `${base}-frame-${stamp}.png`, { type: 'image/png' });
  } catch {
    videoSetStatus(videoT('The current frame could not be added.'), true);
    return;
  }
  const before = new Set(state.items.map(candidate => candidate && candidate.id));
  try {
    await addFiles([file], { x: item.x + item.w + 260, y: item.y + item.h / 2 });
  } catch {
    videoSetStatus(videoT('The current frame could not be added.'), true);
    return;
  }
  const added = state.items.find(candidate => candidate && !before.has(candidate.id));
  if (!added) {
    videoSetStatus(videoT('The current frame could not be added.'), true);
    return;
  }
  /* addFiles centered the image on an estimated point; snap it flush to the
     video's right edge so the pair reads as one reference block. */
  added.x = item.x + item.w + 28;
  added.y = item.y + (item.h - added.h) / 2;
  const el = elMap.get(added.id);
  if (el) updateItemEl(added, el);
  syncAll();
  fitItemsIfNeeded([item, added], 90);
  videoRevealFrameItem(added);
  scheduleSave();
  if (videoIsFocused(active)) {
    videoSetStatus(videoT('Current frame added to the board'), false);
    setTimeout(() => {
      if (videoIsFocused(active)) videoSetStatus('', false);
    }, 2200);
  }
}

/* ---------------- controls ---------------- */

function videoSeekPreviewHide() {
  if (videoSeekHintEl) videoSeekHintEl.hidden = true;
}

/* Seek üzerinde gezinirken/sürüklerken hedef zamanı göster; videoTime
   yalnız gerçek oynatma konumunu göstermeye devam eder. */
function videoSeekPreviewShow(ratio) {
  const active = videoState.active;
  if (!active || !active.video || !videoSeekEl || !videoSeekHintEl || videoSeekEl.disabled) {
    videoSeekPreviewHide();
    return;
  }
  const item = getItem(active.itemId);
  const video = active.video;
  const duration = Number.isFinite(video.duration) && video.duration > 0
    ? video.duration : videoItemDuration(item);
  if (!(duration > 0)) { videoSeekPreviewHide(); return; }
  const rect = videoSeekEl.getBoundingClientRect();
  if (!(rect.width > 0)) { videoSeekPreviewHide(); return; }
  const value = Math.min(1, Math.max(0, Number(ratio) || 0));
  const fps = videoItemFps(item);
  const text = videoFormatTimecode(value * duration, fps) + ' / ' + videoFormatTimecode(duration, fps);
  if (videoSeekHintEl.textContent !== text) videoSeekHintEl.textContent = text;
  const barRect = videoBarEl.getBoundingClientRect();
  const left = rect.left - barRect.left + value * rect.width;
  videoSeekHintEl.style.left = Math.max(8, Math.min(barRect.width - 8, left)) + 'px';
  videoSeekHintEl.hidden = false;
}

function videoBindControls() {
  if (!videoBarEl) return;
  videoPlayEl?.addEventListener('click', event => {
    event.preventDefault();
    videoTogglePlay();
  });
  videoCloseEl?.addEventListener('click', event => {
    event.preventDefault();
    videoClosePlayer();
  });
  videoMoreBtnEl?.addEventListener('click', event => {
    event.preventDefault();
    videoSetMoreOpen(!videoState.moreOpen);
  });
  /* Keep the overlay awake while the pointer or keyboard is on it. */
  videoBarEl.addEventListener('pointerenter', videoBarShow);
  videoBarEl.addEventListener('pointermove', () => {
    if (videoBarEl.classList.contains('is-idle')) videoBarWake();
  });
  videoBarEl.addEventListener('pointerleave', videoBarScheduleHide);
  videoBarEl.addEventListener('focusin', videoBarShow);
  videoBarEl.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!videoBarEl.contains(document.activeElement)) videoBarScheduleHide();
    }, 0);
  });
  /* Clicking anywhere else dismisses the settings popover, not the player. */
  stage.addEventListener('pointerdown', event => {
    if (!videoState.moreOpen) return;
    if (videoBarEl.contains(event.target)) return;
    videoSetMoreOpen(false);
  }, true);
  /* Moving over the playing video reveals the controls, YouTube style. */
  const wakeOverActiveVideo = event => {
    const active = videoState.active;
    if (!active) return;
    const el = elMap.get(active.itemId) || active.el;
    if (el && el.contains(event.target)) videoBarWake();
  };
  stage.addEventListener('pointermove', wakeOverActiveVideo, { passive: true });
  stage.addEventListener('pointerdown', wakeOverActiveVideo, true);
  videoSeekEl?.addEventListener('input', () => {
    const active = videoState.active;
    if (!active || !active.video) return;
    const video = active.video;
    const duration = Number(video.duration);
    if (!(duration > 0)) return;
    video.currentTime = (Number(videoSeekEl.value) / 1000) * duration;
    const item = getItem(active.itemId);
    if (item) videoUpdateBar(item);
  });
  videoPrevFrameEl?.addEventListener('click', () => videoStepFrame(-1));
  videoNextFrameEl?.addEventListener('click', () => videoStepFrame(1));
  videoBack5El?.addEventListener('click', () => videoSeekBy(-5));
  videoFwd5El?.addEventListener('click', () => videoSeekBy(5));
  videoSpeedEl?.addEventListener('change', () => {
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    const rate = Number(videoSpeedEl.value);
    if (!item || !VIDEO_SPEEDS.includes(rate)) return;
    item.playbackRate = rate;
    if (active.video) active.video.playbackRate = rate;
    scheduleSave();
    videoUpdateBar(item);
  });
  videoVolumeEl?.addEventListener('input', () => {
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (!item) return;
    const volume = Math.min(1, Math.max(0, Number(videoVolumeEl.value) / 100));
    item.volume = volume;
    if (volume > 0 && item.muted) item.muted = false;
    if (active.video) {
      active.video.volume = volume;
      active.video.muted = item.muted === true;
    }
    scheduleSave();
    videoUpdateBar(item);
  });
  videoMuteEl?.addEventListener('click', event => {
    event.preventDefault();
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (!item) return;
    pushUndo();
    item.muted = !item.muted;
    if (active.video) active.video.muted = item.muted;
    scheduleSave();
    videoUpdateBar(item);
  });
  videoLoopEl?.addEventListener('click', event => {
    event.preventDefault();
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (!item) return;
    pushUndo();
    item.loop = !item.loop;
    if (active.video) active.video.loop = item.loop;
    scheduleSave();
    videoUpdateBar(item);
  });
  videoZoomOutEl?.addEventListener('click', () => {
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (item) videoZoomBy(item, 0.8, true);
  });
  videoZoomInEl?.addEventListener('click', () => {
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (item) videoZoomBy(item, 1.25, true);
  });
  const resetZoom = event => {
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (!item) return;
    event.preventDefault();
    if ((Number(item.videoZoom) || 1) <= 1.001 &&
        !(Number(item.videoPanX) || 0) && !(Number(item.videoPanY) || 0)) return;
    pushUndo();
    videoSetZoom(item, 1, false);
    scheduleSave();
  };
  /* Both the button and a double-click on it mean "fit"; the guard above
     makes the second click of a double-click a no-op (one undo step). */
  videoZoomResetEl?.addEventListener('click', resetZoom);
  videoRelinkEl?.addEventListener('click', () => {
    const active = videoState.active;
    if (!active) return;
    videoState.relinkItemId = active.itemId;
    if (videoRelinkInput) {
      const config = videoState.config;
      if (config && Array.isArray(config.extensions)) {
        videoRelinkInput.accept = config.extensions.map(ext => '.' + ext).join(',');
      }
      videoRelinkInput.value = '';
      videoRelinkInput.click();
    }
  });
  videoAddFrameEl?.addEventListener('click', event => {
    event.preventDefault();
    videoSetMoreOpen(false);
    videoAddCurrentFrameToBoard();
  });
  videoPosterEl?.addEventListener('click', () => videoUseCurrentFrameAsPoster());
  videoCancelPrepEl?.addEventListener('click', () => videoCancelPreparation());
  videoRetryPrepEl?.addEventListener('click', event => {
    event.preventDefault();
    const active = videoState.active;
    const item = active && getItem(active.itemId);
    if (!item) return;
    videoClosePlayer();
    videoOpenPlayer(item);
  });

  if (videoSeekEl && !videoSeekHintEl) {
    videoSeekHintEl = document.createElement('span');
    videoSeekHintEl.className = 'videoSeekHint';
    videoSeekHintEl.setAttribute('aria-hidden', 'true');
    videoSeekHintEl.hidden = true;
    videoSeekEl.insertAdjacentElement('afterend', videoSeekHintEl);
  }
  videoSeekEl?.addEventListener('pointermove', event => {
    const rect = videoSeekEl.getBoundingClientRect();
    if (rect.width > 0) videoSeekPreviewShow((event.clientX - rect.left) / rect.width);
  });
  videoSeekEl?.addEventListener('input', () => {
    videoSeekPreviewShow(Number(videoSeekEl.value) / 1000);
  });
  for (const type of ['pointerleave', 'pointercancel', 'pointerup', 'blur']) {
    videoSeekEl?.addEventListener(type, videoSeekPreviewHide);
  }

  /* Persistent setting controls take one undo snapshot per pointer gesture. */
  videoBarEl.addEventListener('pointerdown', event => {
    const control = event.target.closest && event.target.closest('[data-video-undo]');
    if (!control) return;
    pushUndo();
    videoState.undoArmed = control;
  });
  videoBarEl.addEventListener('keydown', event => {
    const control = event.target.closest && event.target.closest('[data-video-undo]');
    if (!control) return;
    if (videoState.undoArmed === control) return;
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
    if (!keys.includes(event.key)) return;
    pushUndo();
    videoState.undoArmed = control;
  });
  videoBarEl.addEventListener('pointerup', () => {
    setTimeout(() => { videoState.undoArmed = null; }, 0);
  });
  videoBarEl.addEventListener('keyup', event => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
    if (keys.includes(event.key)) videoState.undoArmed = null;
  });
  videoBarEl.addEventListener('change', () => {
    videoState.undoArmed = null;
  });
  videoBarEl.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!videoBarEl.contains(document.activeElement)) videoState.undoArmed = null;
    }, 0);
  });

  videoRelinkInput?.addEventListener('change', async () => {
    const file = videoRelinkInput.files && videoRelinkInput.files[0];
    videoRelinkInput.value = '';
    const item = getItem(videoState.relinkItemId);
    videoState.relinkItemId = '';
    if (file && item) await videoRelink(item, file);
  });
}

function videoBindJobEvents() {
  const api = VIDEO_IPC();
  if (!api || !api.onVideoJob) return;
  api.onVideoJob(payload => {
    try { videoHandleJobEvent(payload); } catch (error) { console.warn('video job event', error); }
  });
}

function videoInit() {
  videoBindControls();
  videoBindPosterErrors();
  videoBindJobEvents();
  window.addEventListener('resize', () => videoPositionBar());
  if (window.L10N && window.L10N.onChange) {
    window.L10N.onChange(() => {
      try {
        const active = videoState.active;
        if (active) {
          const item = getItem(active.itemId);
          if (item) {
            videoUpdateBar(item);
            videoRefreshLocalizedStatus();
          }
        }
        document.querySelectorAll('.item.is-video').forEach(el => {
          const item = getItem(el.dataset.id);
          if (item) videoSyncItem(item, el);
        });
      } catch { /* silent */ }
    });
  }
  const releaseAll = () => {
    videoCloseAllPlayers();
    videoState.assets.clear();
    videoState.transient.clear();
    videoState.posterBust.clear();
    videoState.imports.clear();
    videoState.importResults.clear();
  };
  window.addEventListener('pagehide', releaseAll);
  window.addEventListener('beforeunload', releaseAll);
  window.addEventListener('tailref-project-changed', () => {
    videoState.imports.clear();
    videoState.importResults.clear();
  });
}

videoInit();
