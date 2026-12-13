'use strict';

/* TailRef — video media + renderer contract gate (pure Node).
   ------------------------------------------------------------------
   MediaLibrary runs against real temporary files and real HTTP response
   streams. Only the two external tools are replaced by deterministic
   child-process doubles, so this gate needs neither ffmpeg nor Electron.

   Covered: magic-byte/probe rejection, hash reuse, posters, proxy cache
   reuse/regeneration, cancellation cleanup, failure isolation, the 2-job
   queue, missing sources, byte ranges, and the renderer's single-decoder,
   shortcut, undo, persistence and localization invariants. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const childProcess = require('child_process');

const ROOT = path.join(__dirname, '..');
const FFMPEG = 'fake-ffmpeg-for-gate';
const FFPROBE = 'fake-ffprobe-for-gate';

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) pass += 1; else fail += 1;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
};

const behavior = {
  probe: 'good',
  probeDuration: 2,
  transcode: 'success',
  proxyCalls: 0,
  posterSeeks: [],
  posterDelay: 0,
};
let activeProxy = 0;
let maxActiveProxy = 0;
const heldProxy = new Set();

function endChild(child, code, signal) {
  if (child._ended) return;
  child._ended = true;
  child.stdout.end();
  child.stderr.end();
  setImmediate(() => child.emit('close', code, signal || null));
}

function fakeProbe(child) {
  if (behavior.probe === 'enoent') {
    const error = new Error('spawn ffprobe ENOENT');
    error.code = 'ENOENT';
    setImmediate(() => child.emit('error', error));
    return;
  }
  if (behavior.probe === 'bad-json') {
    child.stdout.write('{this is not json');
    endChild(child, 0);
    return;
  }
  if (behavior.probe === 'exit') {
    child.stderr.write('invalid data found when processing input');
    endChild(child, 1);
    return;
  }
  const video = behavior.probe === 'no-video' ? [] : [{
    codec_type: 'video', codec_name: 'vp9', width: 640, height: 360,
    avg_frame_rate: '30/1', duration: String(behavior.probeDuration),
  }];
  const payload = {
    streams: [...video, { codec_type: 'audio', codec_name: 'opus' }],
    format: { format_name: 'matroska,webm', duration: String(behavior.probeDuration) },
  };
  child.stdout.write(JSON.stringify(payload));
  endChild(child, 0);
}

function fakePoster(child, args) {
  const seekIndex = args.indexOf('-ss');
  behavior.posterSeeks.push(seekIndex >= 0 ? args[seekIndex + 1] : '');
  const output = args[args.length - 1];
  const finish = () => {
    fs.writeFileSync(output, Buffer.from('poster-' + (behavior.posterSeeks.at(-1) || 'first')));
    endChild(child, 0);
  };
  if (behavior.posterDelay > 0) setTimeout(finish, behavior.posterDelay);
  else finish();
}

function fakeProxy(child, args) {
  behavior.proxyCalls += 1;
  activeProxy += 1;
  maxActiveProxy = Math.max(maxActiveProxy, activeProxy);
  child.once('close', () => {
    activeProxy = Math.max(0, activeProxy - 1);
    heldProxy.delete(child);
  });
  const output = args[args.length - 1];
  fs.writeFileSync(output, Buffer.from('fake-h264-aac-proxy'));
  child.stdout.write('out_time_us=1000000\ntotal_size=128\n');
  const mode = behavior.transcode;
  if (mode === 'hold') {
    heldProxy.add(child);
    return;
  }
  if (mode === 'fail') {
    child.stderr.write('synthetic encoder failure');
    endChild(child, 1);
    return;
  }
  if (mode === 'spawn-error') {
    const error = new Error('spawn ffmpeg ENOENT');
    error.code = 'ENOENT';
    child.emit('error', error);
    endChild(child, -2);
    return;
  }
  if (mode === 'oversize') {
    child.stdout.write(`total_size=${LIMITS.MAX_PROXY_BYTES + 1}\n`);
    /* If the library does not kill on the progress limit, finish normally so
       the assertion fails instead of hanging this gate. */
    setTimeout(() => endChild(child, 0), 60);
    return;
  }
  const finish = () => {
    child.stdout.write('progress=end\n');
    endChild(child, 0);
  };
  if (mode === 'slow') setTimeout(finish, 30);
  else setImmediate(finish);
}

/* video-tools destructures spawn at module load; MediaLibrary resolves it
   dynamically for transcodes. Install the double before requiring either. */
childProcess.spawn = (file, args) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 41000 + behavior.proxyCalls;
  child.kill = signal => {
    if (child._ended) return false;
    endChild(child, null, signal || 'SIGTERM');
    return true;
  };
  process.nextTick(() => {
    if (file === FFPROBE) fakeProbe(child);
    else if (file === FFMPEG && args.includes('-frames:v')) fakePoster(child, args);
    else if (file === FFMPEG) fakeProxy(child, args);
    else endChild(child, 1);
  });
  return child;
};

const { MediaLibrary } = require('../src/main/media-library');
const { LIMITS } = require('../src/main/video-formats');
const { buildProxyArgs, buildPosterArgs, parseProgressLine, resolveTool, unpackedPath } = require('../src/main/video-tools');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-video-gate-'));
const library = new MediaLibrary({
  root: tempRoot,
  ffmpegPath: FFMPEG,
  ffprobePath: FFPROBE,
  logger: { warn() {}, log() {}, error() {} },
});
const events = [];
library.onEvent = payload => events.push(payload);

const webmHead = Buffer.concat([
  Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81]),
  Buffer.from('webm', 'ascii'),
]);
let clipCounter = 0;
function clip(label) {
  clipCounter += 1;
  return Buffer.concat([webmHead, Buffer.from(`|${label}|${clipCounter}|${'x'.repeat(48)}`, 'ascii')]);
}

function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('condition timed out')); return; }
      setTimeout(poll, 8);
    };
    poll();
  });
}

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.chunks = [];
  }
  get headersSent() { return this.statusCode !== 0; }
  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers || {};
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
}

async function request(url, options = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = options.method || 'GET';
  req.headers = options.headers || {};
  const res = new MockResponse();
  const handled = await library.handleRequest(req, res);
  if (!handled) return { handled: false };
  if (!res.writableFinished) {
    await new Promise(resolve => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
  }
  return {
    handled: true,
    status: res.statusCode,
    headers: res.headers,
    body: Buffer.concat(res.chunks),
  };
}

async function importGood(label) {
  const result = await library.importFromBytes(clip(label), label + '.webm');
  ok(`${label}: geçerli video içe aktarılır`, result.ok === true && !!result.asset,
    result.code || (result.asset && result.asset.id.slice(0, 12)));
  return result.asset;
}

async function testMediaLibrary() {
  await library.init();
  ok('medya dizinleri oluşturulur', ['sources', 'proxies', 'posters', 'tmp']
    .every(name => fs.statSync(path.join(tempRoot, name)).isDirectory()));

  const notVideo = await library.importFromBytes(Buffer.from('this is plain text'), 'note.txt');
  ok('sihirli bayt reddi: metin video değildir', notVideo.code === 'video-error-not-video', notVideo.code);
  ok('reddedilen metin diske saklanmaz', fs.readdirSync(path.join(tempRoot, 'sources')).length === 0);
  const relative = await library.importFromPath('relative.webm');
  ok('göreli yol reddedilir', relative.code === 'video-error-path', relative.code);
  const absent = await library.importFromPath(path.join(tempRoot, 'absent.webm'));
  ok('olmayan kaynak ayrı raporlanır', absent.code === 'video-error-source-missing', absent.code);

  const first = await importGood('ilk');
  ok('içerik hash kimliği 64 hex', /^[a-f0-9]{64}$/.test(first.id));
  ok('renderer yalnız same-origin medya URLsi alır',
    first.urls.source === `/__media/source/${first.id}` && !JSON.stringify(first).includes(tempRoot));
  ok('WebM VP9/Opus native adayı', first.native && first.native.candidate === true,
    first.native && first.native.mimeWithCodecs);
  await waitFor(() => fs.existsSync(path.join(tempRoot, 'posters', first.id + '.jpg')));
  ok('poster arka planda bir kez üretilir', behavior.posterSeeks.length === 1);
  /* clip() is intentionally unique; reuse the managed source bytes for the
     same-content/same-hash assertion. */
  const firstBytes = fs.readFileSync(path.join(tempRoot, 'sources', first.id + '.webm'));
  const duplicate = await library.importFromBytes(firstBytes, 'kopya.webm');
  ok('aynı içerik aynı hash varlığını kullanır', duplicate.ok && duplicate.asset.id === first.id);
  ok('yinelenen içe aktarma ikinci kaynak kopyası oluşturmaz',
    fs.readdirSync(path.join(tempRoot, 'sources')).length === 1);
  behavior.probe = 'enoent';
  const reimportWithoutTools = await library.importFromBytes(firstBytes, 'yeniden.webm');
  ok('başarısız yeniden içe aktarma mevcut varlığı bozmaz',
    reimportWithoutTools.code === 'video-error-tools-missing' &&
    fs.existsSync(path.join(tempRoot, 'sources', first.id + '.webm')) && !!library.getAsset(first.id));
  behavior.probe = 'good';

  behavior.probe = 'no-video';
  const noVideo = await library.importFromBytes(clip('ses-only'), 'audio.webm');
  ok('video akışı olmayan dosya reddedilir', noVideo.code === 'video-error-no-video', noVideo.code);
  behavior.probe = 'bad-json';
  const badJson = await library.importFromBytes(clip('bad-json'), 'broken.webm');
  ok('bozuk ffprobe çıktısı reddedilir', badJson.code === 'video-error-corrupt', badJson.code);
  behavior.probe = 'exit';
  const probeExit = await library.importFromBytes(clip('probe-exit'), 'unreadable.webm');
  ok('okunamayan video ayrı reddedilir', probeExit.code === 'video-error-corrupt', probeExit.code);
  behavior.probe = 'enoent';
  const noTools = await library.importFromBytes(clip('no-tools'), 'tools.webm');
  ok('eksik ffprobe ayrı raporlanır', noTools.code === 'video-error-tools-missing', noTools.code);
  behavior.probe = 'good';
  ok('başarısız probe kopyaları temizlenir', fs.readdirSync(path.join(tempRoot, 'sources')).length === 1);
  const arrayLike = await library.importFromBytes({ 0: 65, length: 1 }, 'fake.webm');
  ok('array-like nesne bellek ayırmadan reddedilir', arrayLike.code === 'video-error-corrupt');

  const saveManifest = library._saveManifest;
  library._saveManifest = async () => { throw new Error('read-only manifest'); };
  const failedManifestAsset = clip('manifest-yazilamaz');
  const failedManifestId = require('crypto').createHash('sha256').update(failedManifestAsset).digest('hex');
  const failedManifest = await library.importFromBytes(failedManifestAsset, 'readonly.webm');
  ok('manifest yazılamayan import başarılı sayılmaz', failedManifest.code === 'video-error-io');
  ok('manifest hatasında yeni kaynak geri alınır',
    !fs.existsSync(path.join(tempRoot, 'sources', failedManifestId + '.webm')) && !library.getAsset(failedManifestId));
  const previousManifestResult = await library.importFromBytes(firstBytes, 'yeniden-manifest.webm');
  ok('mevcut varlığın manifest hatası kaynak silmez',
    previousManifestResult.code === 'video-error-io' && !!library.getAsset(first.id) &&
    fs.existsSync(path.join(tempRoot, 'sources', first.id + '.webm')));
  library._saveManifest = saveManifest;

  const concurrentBytes = clip('aynı-hash-yarışı');
  const concurrentId = require('crypto').createHash('sha256').update(concurrentBytes).digest('hex');
  let concurrentSaves = 0;
  library._saveManifest = async () => {
    concurrentSaves += 1;
    if (concurrentSaves === 2) throw new Error('second manifest write fails');
    return saveManifest.call(library);
  };
  const concurrentResults = await Promise.all([
    library.importFromBytes(concurrentBytes, 'concurrent-a.webm'),
    library.importFromBytes(concurrentBytes, 'concurrent-b.webm'),
  ]);
  library._saveManifest = saveManifest;
  ok('aynı hash eşzamanlı importta rollback başka importu silmez',
    concurrentResults.filter(result => result.ok).length === 1 &&
    concurrentResults.filter(result => result.code === 'video-error-io').length === 1 &&
    !!library.getAsset(concurrentId) && fs.existsSync(path.join(tempRoot, 'sources', concurrentId + '.webm')),
    JSON.stringify(concurrentResults));

  const status = await library.assetStatus(first.id);
  ok('varlık durumu kaynak/poster/proxy ayrımı', status.ok && status.source && status.poster && !status.proxy);
  const unknown = await library.assetStatus('0'.repeat(64));
  ok('bilinmeyen kimlik kaynak eksik döner', unknown.code === 'video-error-source-missing');

  const queued = await library.requestProxy(first.id);
  ok('ilk proxy isteği kuyruğa alınır', queued.ok && !!queued.jobId, queued.code || queued.jobId);
  const done = await library.waitForJob(queued.jobId);
  ok('proxy işi tamamlanır', done && done.status === 'done', done && done.status);
  ok('proxy dosyası atomik olarak kurulur', fs.existsSync(path.join(tempRoot, 'proxies', first.id + '.mp4')));
  ok('ilerleme olayları running/done içerir',
    events.some(event => event.status === 'running') && events.some(event => event.status === 'done'));
  const callsAfterFirst = behavior.proxyCalls;
  const cached = await library.requestProxy(first.id);
  ok('hash proxy önbelleği yeniden kodlamaz', cached.ok && cached.cached === true);
  ok('önbellek isabetinde ffmpeg çağrısı yok', behavior.proxyCalls === callsAfterFirst);
  fs.rmSync(path.join(tempRoot, 'proxies', first.id + '.mp4'));
  const regenerated = await library.requestProxy(first.id);
  ok('eksik proxy yeniden üretilir', regenerated.ok && !regenerated.cached && !!regenerated.jobId);
  await library.waitForJob(regenerated.jobId);
  ok('yeniden üretilen proxy diskte', fs.existsSync(path.join(tempRoot, 'proxies', first.id + '.mp4')));

  behavior.probeDuration = LIMITS.MAX_TRANSCODE_DURATION_SEC + 1;
  const longAsset = await importGood('too-long');
  const tooLong = await library.requestProxy(longAsset.id);
  ok('transcode süre sınırı açık nedenle reddeder', tooLong.code === 'video-error-duration' &&
    tooLong.max === LIMITS.MAX_TRANSCODE_DURATION_SEC, tooLong.code);
  behavior.probeDuration = 2;

  const failure = await importGood('encoder-fails');
  behavior.transcode = 'fail';
  const failedJob = await library.requestProxy(failure.id);
  const failed = await library.waitForJob(failedJob.jobId);
  ok('ffmpeg hatası işi error yapar', failed && failed.status === 'error', failed && failed.status);
  ok('başarısız transcode proxy bırakmaz', !fs.existsSync(path.join(tempRoot, 'proxies', failure.id + '.mp4')));
  ok('başarısız transcode kısmi dosya bırakmaz',
    fs.readdirSync(path.join(tempRoot, 'tmp')).every(name => !name.startsWith('proxy-')));
  const oversizedAsset = await importGood('oversized-output');
  behavior.transcode = 'oversize';
  const oversizedJob = await library.requestProxy(oversizedAsset.id);
  const oversized = await library.waitForJob(oversizedJob.jobId);
  ok('proxy çıktı sınırı işi erken durdurur', oversized && oversized.status === 'error' &&
    oversized.code === 'video-error-output-too-large', oversized && oversized.code);
  ok('boyut aşımında kısmi dosya silinir',
    !fs.existsSync(path.join(tempRoot, 'tmp', `proxy-${oversizedJob.jobId}.mp4`)));
  behavior.transcode = 'success';
  const survivor = await importGood('after-failure');
  const survivorJob = await library.requestProxy(survivor.id);
  const survived = await library.waitForJob(survivorJob.jobId);
  ok('bir işin hatası sonraki işi bozmaz', survived && survived.status === 'done', survived && survived.status);

  const doubleAsset = await importGood('double-finalize');
  behavior.transcode = 'spawn-error';
  const doubleJob = await library.requestProxy(doubleAsset.id);
  const doubleResult = await library.waitForJob(doubleJob.jobId);
  await new Promise(resolve => setTimeout(resolve, 30));
  const terminalEvents = events.filter(event => event.jobId === doubleJob.jobId &&
    ['done', 'error', 'cancelled'].includes(event.status));
  ok('error + close işi yalnız bir kez finalize eder', doubleResult.status === 'error' && terminalEvents.length === 1,
    `${terminalEvents.length} terminal`);
  behavior.transcode = 'success';

  const startAsset = await importGood('cancel-starting');
  const startSource = path.join(tempRoot, 'sources', startAsset.id + '.webm');
  const originalExists = library._exists.bind(library);
  let sourceChecks = 0;
  let releaseStart;
  const startGate = new Promise(resolve => { releaseStart = resolve; });
  library._exists = async file => {
    if (file === startSource) {
      sourceChecks += 1;
      if (sourceChecks === 2) await startGate;
    }
    return originalExists(file);
  };
  const proxyCallsBeforeStart = behavior.proxyCalls;
  const startingJob = await library.requestProxy(startAsset.id);
  await waitFor(() => library.jobs.get(startingJob.jobId).status === 'starting');
  const startingCancel = await library.cancel(startingJob.jobId);
  releaseStart();
  const startingResult = await library.waitForJob(startingJob.jobId);
  library._exists = originalExists;
  ok('dequeued/starting iş iptalde ffmpeg doğurmaz', startingCancel === true && startingResult.status === 'cancelled' &&
    behavior.proxyCalls === proxyCallsBeforeStart, startingResult.status);

  const cancelledAsset = await importGood('cancel-me');
  behavior.transcode = 'hold';
  const cancelQueued = await library.requestProxy(cancelledAsset.id);
  await waitFor(() => heldProxy.size === 1);
  const partial = path.join(tempRoot, 'tmp', `proxy-${cancelQueued.jobId}.mp4`);
  ok('çalışan iş kısmi dosya üretir', fs.existsSync(partial));
  const cancelAccepted = await library.cancel(cancelQueued.jobId);
  const cancelled = await library.waitForJob(cancelQueued.jobId);
  ok('iptal süreci sonlandırır', cancelAccepted === true && cancelled && cancelled.status === 'cancelled',
    cancelled && cancelled.status);
  await waitFor(() => !fs.existsSync(partial));
  ok('iptal kısmi proxy dosyasını siler', !fs.existsSync(partial));
  behavior.transcode = 'success';
  const staleCancelled = library._newJob(cancelledAsset.id);
  staleCancelled.cancelled = true;
  staleCancelled.status = 'running';
  const immediateRetry = await library.requestProxy(cancelledAsset.id);
  ok('iptal edilmiş iş yeni oturum tarafından sahiplenilmez', immediateRetry.ok &&
    immediateRetry.jobId !== staleCancelled.id);
  await library.waitForJob(immediateRetry.jobId);

  const queuedAssets = [];
  for (let index = 0; index < 4; index += 1) queuedAssets.push(await importGood('queue-' + index));
  behavior.transcode = 'slow';
  const jobs = [];
  for (const asset of queuedAssets) jobs.push(await library.requestProxy(asset.id));
  const queueResults = await Promise.all(jobs.map(job => library.waitForJob(job.jobId, 5000)));
  ok('eşzamanlı dört işin tamamı biter', queueResults.every(result => result && result.status === 'done'));
  ok('transcode kuyruğu en fazla iki iş çalıştırır', maxActiveProxy <= 2, `max=${maxActiveProxy}`);
  behavior.transcode = 'success';

  const sourcePath = path.join(tempRoot, 'sources', first.id + '.webm');
  const sourceBytes = fs.readFileSync(sourcePath);
  const full = await request(`/__media/source/${first.id}`);
  ok('medya GET 200 ve Range başlığı', full.status === 200 && full.headers['Accept-Ranges'] === 'bytes');
  ok('tam medya gövdesi doğru', full.body.equals(sourceBytes));
  const range = await request(`/__media/source/${first.id}`, { headers: { range: 'bytes=2-5' } });
  ok('Range 206 ve Content-Range', range.status === 206 && range.headers['Content-Range'] === `bytes 2-5/${sourceBytes.length}`);
  ok('Range yalnız istenen baytları döner', range.body.equals(sourceBytes.subarray(2, 6)));
  const suffix = await request(`/__media/source/${first.id}`, { headers: { range: 'bytes=-4' } });
  ok('suffix Range desteklenir', suffix.status === 206 && suffix.body.equals(sourceBytes.subarray(-4)));
  const head = await request(`/__media/source/${first.id}`, { method: 'HEAD', headers: { range: 'bytes=0-3' } });
  ok('HEAD gövdesiz ve doğru uzunluk', head.status === 206 && head.body.length === 0 && head.headers['Content-Length'] === '4');
  const unsatisfiable = await request(`/__media/source/${first.id}`, { headers: { range: 'bytes=999999-' } });
  ok('karşılanamayan Range 416', unsatisfiable.status === 416 && unsatisfiable.headers['Content-Range'] === `bytes */${sourceBytes.length}`);
  const posterResponse = await request(`/__media/poster/${first.id}`);
  ok('poster route JPEG servis eder', posterResponse.status === 200 && posterResponse.headers['Content-Type'] === 'image/jpeg');
  ok('değişebilir poster immutable cachelenmez', posterResponse.headers['Cache-Control'] === 'no-store');
  const unknownRoute = await request(`/__media/source/${'f'.repeat(64)}`);
  ok('manifest dışı kimlik 404', unknownRoute.status === 404);
  const invalidRoute = await request('/__media/source/not-a-hash');
  ok('geçersiz medya yolu statik sunucuya bırakılır', invalidRoute.handled === false);
  const nosniff = full.headers['X-Content-Type-Options'] === 'nosniff' &&
    full.headers['Cross-Origin-Resource-Policy'] === 'same-origin';
  ok('medya yanıtları güvenli başlıklar taşır', nosniff);

  behavior.posterDelay = 60;
  const posterRace = await importGood('poster-race');
  const raceSet = await library.setPoster(posterRace.id, 1.25);
  behavior.posterDelay = 0;
  ok('ilk kare ile seçilen kare sıralı yazılır', raceSet.ok === true &&
    fs.readFileSync(path.join(tempRoot, 'posters', posterRace.id + '.jpg'), 'utf8') === 'poster-1.250');

  behavior.posterSeeks.length = 0;
  const posterSet = await library.setPoster(first.id, 1.25);
  ok('seçilen kare poster olur', posterSet.ok === true && behavior.posterSeeks[0] === '1.250',
    behavior.posterSeeks.join(','));
  const posterClamp = await library.setPoster(first.id, 99);
  ok('poster konumu süre içinde kalır', posterClamp.ok && posterClamp.seconds <= 2 && behavior.posterSeeks[1] === '1.950',
    behavior.posterSeeks.join(','));
  const posterInvalid = await library.setPoster(first.id, -2);
  ok('negatif poster konumu reddedilir', posterInvalid.code === 'video-error-corrupt');

  fs.rmSync(sourcePath);
  const missingStatus = await library.assetStatus(first.id);
  ok('silinen kaynak durumda görünür', missingStatus.ok && missingStatus.source === false);
  const missingProxy = await library.requestProxy(first.id);
  ok('kaynak yoksa yeni transcode başlamaz', missingProxy.code === 'video-error-source-missing');
  const missingResponse = await request(`/__media/source/${first.id}`);
  ok('kaynak route eksik dosyada 404', missingResponse.status === 404);
  const missingPoster = await library.setPoster(first.id, 0);
  ok('kaynak yoksa poster değiştirilemez', missingPoster.code === 'video-error-source-missing');

  const corruptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tailref-video-corrupt-'));
  fs.mkdirSync(corruptRoot, { recursive: true });
  fs.writeFileSync(path.join(corruptRoot, 'index.json'), '{not json');
  const corruptLibrary = new MediaLibrary({ root: corruptRoot, ffmpegPath: FFMPEG, ffprobePath: FFPROBE,
    logger: { warn() {} } });
  let corruptError = null;
  try { await corruptLibrary.init(); } catch (error) { corruptError = error; }
  ok('bozuk manifest boş kütüphane olarak ezilmez', !!corruptError &&
    fs.readFileSync(path.join(corruptRoot, 'index.json'), 'utf8') === '{not json');
  fs.rmSync(corruptRoot, { recursive: true, force: true });
}

function testRendererContract() {
  const source = fs.readFileSync(path.join(ROOT, 'src/renderer/core/06b-video.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const stateDb = fs.readFileSync(path.join(ROOT, 'src/renderer/core/02-state-db.js'), 'utf8');
  const tools = fs.readFileSync(path.join(ROOT, 'src/main/video-tools.js'), 'utf8');
  const mediaSource = fs.readFileSync(path.join(ROOT, 'src/main/media-library.js'), 'utf8');
  const mainSource = fs.readFileSync(path.join(ROOT, 'src/main/main.js'), 'utf8');
  const projectsSource = fs.readFileSync(path.join(ROOT, 'src/renderer/core/26-projects.js'), 'utf8');
  const exportSource = fs.readFileSync(path.join(ROOT, 'src/renderer/core/15-menu-export.js'), 'utf8');

  ok('renderer tek video elementi üretir', (source.match(/document\.createElement\('video'\)/g) || []).length === 1);
  ok('liste videosu önyükleme yapmaz', /video\.preload\s*=\s*'none'/.test(source));
  ok('oynatıcı açılmadan src atanmaz', source.indexOf('function videoCreateMedia') < source.indexOf('function videoOpenPlayer'));
  ok('oynatıcı aynı anda birden çok videoyu açar',
    source.includes('videoState.sessions.set(item.id, session)') &&
    source.includes('const existing = videoSessionFor(item);') &&
    !/videoClosePlayer\(\);\s*const el = elMap\.get\(item\.id\)/.test(source));
  ok('oynatıcı LRU decoder sınırı uygular',
    source.includes('VIDEO_MAX_SESSIONS = 6') && source.includes('focusedAt'));
  const closeStart = source.indexOf('function videoClosePlayer(');
  const closeEnd = source.indexOf('function videoCancelPreparation', closeStart);
  const closeBody = source.slice(closeStart, closeEnd);
  ok('kapatma eşzamanlı (geç IPC yarışı yok)', closeStart >= 0 && !/async\s+function\s+videoClosePlayer/.test(source));
  ok('kapatma decoder kaynağını serbest bırakır',
    closeBody.includes('video.pause()') && closeBody.includes("video.removeAttribute('src')") && closeBody.includes('video.load()'));
  ok('kapatma aktif durumu IPC iptalinden önce temizler',
    closeBody.indexOf('videoState.active = null') >= 0 && closeBody.indexOf('videoState.active = null') < closeBody.indexOf('videoCancel'));
  ok('kapatma poster görünümünü geri getirir', closeBody.includes("classList.remove('has-frame')"));
  ok('ikinci çift tıklama odaklanan oynatıcıyı kapatır',
    source.includes('A second double-click on the focused tile closes it') &&
    source.includes('if (videoIsFocused(existing)) videoClosePlayer(item.id);') &&
    source.includes('else videoFocusSession(existing);'));
  ok('relink aynı öğede yeni kaynağı yeniden açar',
    source.includes('videoClosePlayer(itemId);\n    videoOpenPlayer(live);'));
  ok('kaynak durumu varlık başına bir kez sorulur', source.includes('videoState.assets.set(item.videoId, { ok: true, pending: true })'));
  ok('başarılı import eksik-kaynak cacheini geçersiz kılar', source.includes('if (status === null) videoState.assets.delete(id)'));
  ok('async import canlı öğeyi id ile yeniden çözer', source.includes('function videoImportItem(itemId, token)') &&
    source.includes('state.items.filter(candidate => candidate && candidate.id !== item.id)'));
  ok('proxy IPC yanıtı oturum kimliğiyle korunur', source.includes('if (videoState.sessions.get(active.itemId) !== active) {') &&
    source.includes('active.proxyWaiting') && source.includes('active.proxySettled'));
  ok('terminal job olayları jobId gelene kadar kuyruklanır',
    source.includes('active.pendingJobEvents') && source.includes('active.jobId !== payload.jobId'));
  ok('başarısız reimport eski kaynağı silmez',
    mediaSource.includes('if (!sourceExisted && !this.manifest.assets[staged.id])'));
  ok('manifest yazım hatası başarı olarak dönmez', mediaSource.includes("return this._error('video-error-io'"));
  ok('streamed kaynak sınırı kopyalama sırasında uygulanır',
    mediaSource.includes('bytes > LIMITS.MAX_SOURCE_BYTES'));
  ok('byte import tip/sınır denetimi Buffer öncesi', /importFromBytes[\s\S]*?byteLength[\s\S]*?MAX_IPC_BYTES[\s\S]*?Buffer\.from/.test(mediaSource));
  ok('poster yazımları varlık başına seri', mediaSource.includes('_posterExclusive(id, worker)'));
  ok('ham araç/yol hatası IPC detail olarak sızmaz', !mediaSource.includes('payload.detail') &&
    !mainSource.includes("code: 'video-error-transcode', detail"));
  ok('pano değişiminde tüm decoderlar eski öğeler uygulanmadan kapanır',
    projectsSource.indexOf('videoCloseAllPlayers()') >= 0 &&
    projectsSource.indexOf('videoCloseAllPlayers()') < projectsSource.indexOf('project.apply();'));
  ok('export video poster/aktif kare çizer', exportSource.includes('function drawVideoItemForExport') &&
    exportSource.includes("it.kind === 'video'"));
  ok('export poster decode bekler ve contain uygular', exportSource.includes('ensureVideoExportPoster(it)') &&
    exportSource.includes('const contain = Math.min(it.w / sourceW, it.h / sourceH)'));
  ok('aynı hash importları seri ve rollback güvenli', mediaSource.includes('_importExclusive(id, worker)'));
  ok('iptalli transcode deduplication dışı', mediaSource.includes('!existingJob.cancelled && !existingJob.finished'));
  ok('history pending importu canlı bırakır', stateDb.includes('dropPending: options.history !== true'));
  ok('undo sonrası biten import redo için saklanır', source.includes('function videoRestoreImportResults') &&
    stateDb.includes('videoRestoreImportResults(state.items)'));
  ok('relink kapanan oturumu yeniden açmaz',
    source.includes('videoSessionFor(itemId) === originPlayer && videoIsFocused(originPlayer)'));
  ok('geçerli kare panoya ayrı bir görsel olarak eklenir',
    source.includes('async function videoAddCurrentFrameToBoard') &&
    source.includes('canvas.toBlob') && source.includes('await addFiles([file]') &&
    source.includes('videoRevealFrameItem(added)'));
  ok('kare eylemi açılır paneli kapatır',
    /videoAddFrameEl\?\.addEventListener\('click', event => \{[\s\S]*?videoSetMoreOpen\(false\);[\s\S]*?videoAddCurrentFrameToBoard\(\);/.test(source));
  ok('kare ekleme düğmesi poster düğmesinden ayrıdır',
    /id="videoAddFrame"[^>]*data-l10n-title="Add current frame to board"/.test(html) &&
    /id="videoSetPoster"[^>]*data-l10n-title="Set poster from current frame"/.test(html) &&
    source.includes('api.videoSetPoster(item.videoId, seconds)'));
  const moreBlock = html.slice(html.indexOf('<div id="videoMore"'), html.indexOf('<div class="videoBarFoot">'));
  ok('video ayarları oynatma/görünüm/kare bölümlerine ayrılır',
    ['Playback', 'View', 'Frame'].every(label => moreBlock.includes(`data-l10n="${label}"`)) &&
    (moreBlock.match(/class="videoMoreSection"/g) || []).length === 3);
  ok('ayarlar paneli üst kenarda çubuğun altına açılır',
    source.includes("classList.toggle('is-more-below'"));
  ok('dar panel sol kenara hizalanır',
    source.includes("classList.toggle('is-more-left'") &&
    source.includes('rightAnchoredLeft < margin'));
  ok('ayarlar paneli ana araç çubuğunun altında kalır',
    /function videoToolbarDockRect\(\)[\s\S]*?getElementById\('barDock'\)/.test(source) &&
    source.includes('overlapsDock') &&
    source.includes('dock.bottom + 12'));

  ok('kısayollar tek seçili videoyla sınırlı', /function videoKeyboardTarget[\s\S]*?selection\.size !== 1/.test(source));
  ok('form düğmelerinde video kısayolları devre dışı', source.includes('INPUT|SELECT|TEXTAREA|BUTTON|A|SUMMARY'));
  ok('tekerlek tek başına video zoom yapmaz', /stage\.addEventListener\('wheel'[\s\S]*?!event\.ctrlKey\) return/.test(source));
  ok('video zoom 100–800 aralığında', source.includes('VIDEO_PLAYER_MIN_ZOOM = 1') && source.includes('VIDEO_PLAYER_MAX_ZOOM = 8'));
  ok('zoom sıfırlamada pan da sıfırlanır', /item\.videoZoom = 1;[\s\S]*?item\.videoPanX = 0;[\s\S]*?item\.videoPanY = 0;/.test(source));
  ok('pan yalnız gerçek harekette undo üretir', source.includes('if (!videoPanDrag.undo)'));

  const serializeStart = source.indexOf('function videoSerializePlayerSettings');
  const serializeBody = source.slice(serializeStart, source.indexOf('function videoSetStatus', serializeStart));
  for (const field of ['videoZoom', 'videoPanX', 'videoPanY', 'playbackRate', 'volume', 'muted', 'loop']) {
    ok(`oynatıcı ayarı kalıcı: ${field}`, serializeBody.includes(field));
  }
  ok('oynatma konumu kalıcı değil', !serializeBody.includes('currentTime') && !source.includes('item.currentTime ='));
  ok('eski pano video alanlarını güvenli varsayılanlara çeker', stateDb.includes('videoSanitizeBoardItems(state.items, { dropPending:'));
  ok('yarım kalan import placeholderı açılışta silinir', source.includes('if (dropPending && !item.videoId && item.videoPending)'));
  ok('mute/loop tek undo snapshotı alır',
    !/id="videoMute"[^>]*data-video-undo/.test(html) && !/id="videoLoop"[^>]*data-video-undo/.test(html));
  ok('hız ve ses hareketleri undo kapsamında',
    /id="videoSpeed"[^>]*data-video-undo/.test(html) && /id="videoVolume"[^>]*data-video-undo/.test(html));

  ok('native karar tam codec dizesiyle verilir', source.includes('video.canPlayType(native.mimeWithCodecs)'));
  ok('native hata proxy fallback tetikler', source.includes('active.forceProxy = true') && source.includes('videoRequestProxy(active)'));
  ok('büyük kaynak kullanıcı onayı ister', source.includes('appConfirm(') && source.includes('config.limits.WARN_SOURCE_BYTES'));
  ok('seçilen kare ana süreçte poster olur', source.includes('api.videoSetPoster(item.videoId, seconds)'));
  ok('renderer dosya sistemi/process erişmez', !/\brequire\s*\(|\bprocess\.|file:\/\//.test(source));
  ok('oynatıcı ayrı pencere/modal açmaz', !/window\.open|showModal|BrowserWindow/.test(source));
  ok('sayfa kapanışı medya cachelerini temizler', source.includes('videoState.assets.clear()') && source.includes('videoState.transient.clear()'));

  const csp = /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/.exec(html);
  ok('CSP media-src same-origin ve dar', !!csp && /media-src 'self'/.test(csp[1]) && !/media-src[^;]*blob:/.test(csp[1]));
  ok('ffmpeg shell kullanmaz', !/shell\s*:\s*true/.test(tools) && tools.includes("stdio: ['ignore', 'pipe', 'pipe']"));
  const bundledFfmpeg = resolveTool('ffmpeg');
  const bundledFfprobe = resolveTool('ffprobe');
  ok('ffmpeg/ffprobe paket bağımlılıkları çözülür',
    fs.existsSync(bundledFfmpeg) && fs.existsSync(bundledFfprobe), `${bundledFfmpeg} · ${bundledFfprobe}`);
  ok('asar içindeki araç yolu unpacked eşlenir',
    unpackedPath('/x/app.asar/node_modules/ffmpeg-static/ffmpeg') === '/x/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg');
  const proxyArgs = buildProxyArgs('/safe/input.webm', '/safe/output.mp4');
  ok('proxy H.264 yuv420p CRF AAC faststart',
    proxyArgs.includes('libx264') && proxyArgs.includes('yuv420p') && proxyArgs.includes('-crf') &&
    proxyArgs.includes('aac') && proxyArgs.includes('+faststart'));
  ok('sessiz kaynak için ses akışı isteğe bağlı', proxyArgs.includes('0:a:0?'));
  /* ffmpeg autorotates by default. The bundled 6.1.1 rejects an explicit
     -autorotate ("input option ... output file"), so the flags must stay
     absent; adding -noautorotate would disable rotation. */
  ok('proxy ve poster döndürme meta verisini varsayılan autorotate ile korur',
    !proxyArgs.includes('-autorotate') && !proxyArgs.includes('-noautorotate') &&
    !buildPosterArgs('/safe/input.mov', '/safe/poster.jpg').includes('-autorotate') &&
    !buildPosterArgs('/safe/input.mov', '/safe/poster.jpg').includes('-noautorotate'));
  ok('proxy çözünürlüğü büyütmez ve uzun kenarı sınırlar',
    buildPosterArgs('/safe/input.webm', '/safe/poster.jpg').join(' ').includes('min(iw,640)'));
  ok('poster JPEG tam aralıklı YUV kullanır',
    buildPosterArgs('/safe/input.flv', '/safe/poster.jpg').includes('yuvj420p'));
  ok('ilk kare posteri gereksiz seek yapmaz',
    !buildPosterArgs('/safe/input.flv', '/safe/poster.jpg').includes('-ss') &&
    buildPosterArgs('/safe/input.flv', '/safe/poster.jpg', 1.25).join(' ').includes('-ss 1.250'));
  const progress = parseProgressLine('out_time_us=1000000', 2);
  ok('ffmpeg ilerlemesi yüzdeye çevrilir', progress && progress.percent === 50, JSON.stringify(progress));

  /* Every user-visible video key must be present in the source dictionary
     and all eight translated dictionaries (EN is the identity source). */
  const keys = new Set();
  for (const match of source.matchAll(/videoT\('((?:[^'\\]|\\.)*)'/g)) keys.add(match[1]);
  for (const match of source.matchAll(/'video-error-[^']+':\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(match[1]);
  const barBlock = html.slice(html.indexOf('<div id="videoBar"'), html.indexOf('<input type="file" id="videoRelinkInput"'));
  const helpBlock = html.slice(html.indexOf('<tr><td data-l10n="Video (player open)"'), html.indexOf('<tr><td>Ctrl + Z'));
  for (const block of [barBlock, helpBlock]) {
    for (const match of block.matchAll(/data-l10n(?:-aria|-title)?="([^"]+)"/g)) keys.add(match[1]);
  }
  keys.add('Video');
  keys.add('Only images and videos can be added to the board');
  ok('video metin anahtarları toplandı', keys.size >= 50, `${keys.size} anahtar`);
  const dictionaries = {};
  for (const code of ['tr', 'de', 'fr', 'es', 'ja', 'ko', 'pt-BR', 'ru', 'zh-CN']) {
    dictionaries[code] = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', code + '.json'), 'utf8'));
  }
  for (const [code, dictionary] of Object.entries(dictionaries)) {
    const missing = [...keys].filter(key => !Object.prototype.hasOwnProperty.call(dictionary, key));
    ok(`${code}: video metinleri eksiksiz`, missing.length === 0, missing.slice(0, 2).join(' | '));
  }
}

(async () => {
  try {
    await testMediaLibrary();
    testRendererContract();
  } catch (error) {
    ok('video entegrasyon testi beklenmeyen hata', false, error && error.stack || String(error));
  } finally {
    try { library.dispose(); } catch { /* best effort */ }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  console.log(fail === 0
    ? `\nTÜM TESTLER GEÇTİ (${pass}/${pass})`
    : `\n${fail} TEST BAŞARISIZ (${pass}/${pass + fail})`);
  process.exit(fail === 0 ? 0 : 1);
})();
