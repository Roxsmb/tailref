'use strict';

/* TailRef — video format registry and detection gate (pure Node).
   Verifies the ten supported containers are detected from magic bytes,
   never from extensions; verifies native/transcode selection, codec
   strings, ffprobe normalization and safe item defaults. */

const {
  LIMITS,
  VIDEO_FORMATS,
  CONTAINER_IDS,
  VIDEO_EXTENSIONS,
  ERROR_CODES,
  detectContainer,
  defaultExtension,
  mimeFor,
  isVideoExtension,
  formatNameMatches,
  parseFrameRate,
  parseRotation,
  normalizeProbe,
  nativePlayback,
  sanitizeVideoItem,
} = require('../src/main/video-formats');

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) pass += 1; else fail += 1;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${detail ? '  → ' + detail : ''}`);
};

function ftyp(major, brands) {
  const body = [major, ...brands].join('');
  const buffer = Buffer.alloc(16 + body.length);
  buffer.writeUInt32BE(buffer.length, 0);
  buffer.write('ftyp', 4, 'ascii');
  buffer.write(body, 8, 'ascii');
  return buffer;
}

const fixtures = {
  mp4: ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']),
  m4v: ftyp('M4V ', ['M4V ', 'M4VH', 'mp42']),
  mov: ftyp('qt  ', ['qt  ']),
  webm: Buffer.concat([
    Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81]),
    Buffer.from('webm', 'ascii'),
  ]),
  mkv: Buffer.concat([
    Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81]),
    Buffer.from('matroska', 'ascii'),
  ]),
  avi: Buffer.from('RIFF\x24\x00\x00\x00AVI LIST', 'latin1'),
  wmv: Buffer.from([
    0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11,
    0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C,
  ]),
  flv: Buffer.from('FLV\x01\x05\x00\x00\x00\x09', 'latin1'),
  mpg: Buffer.from([0x00, 0x00, 0x01, 0xBA, 0x44, 0x00]),
  '3gp': ftyp('3gp4', ['3gp4', 'isom']),
};

ok('on konteyner kayıtlı', CONTAINER_IDS.length === 10, CONTAINER_IDS.join(','));
for (const [id, fixture] of Object.entries(fixtures)) {
  ok(`${id}: sihirli baytlardan algılanır`, detectContainer(fixture) === id, String(detectContainer(fixture)));
  ok(`${id}: kayıt var`, !!VIDEO_FORMATS[id]);
  ok(`${id}: MIME var`, /^video\//.test(mimeFor(id)), mimeFor(id));
  ok(`${id}: uzantı var`, VIDEO_FORMATS[id].extensions.every(ext => VIDEO_EXTENSIONS.includes(ext)));
}

ok('uzantı listesi tam', ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', '3gp']
  .every(ext => isVideoExtension('clip.' + ext)));
ok('bilinmeyen uzantı reddedilir', isVideoExtension('clip.txt') === false);
ok('uzantısız reddedilir', isVideoExtension('clip') === false);
ok('rastgele içerik video sayılmaz', detectContainer(Buffer.from('bu bir metin dosyası')) === null);
ok('boş içerik reddedilir', detectContainer(Buffer.alloc(0)) === null);
ok('kısa içerik reddedilir', detectContainer(Buffer.from('FLV')) === null);
ok('uzantı algılamayı etkilemez', detectContainer(fixtures.mp4) === 'mp4');

ok('MP4 varsayılan uzantı', defaultExtension('mp4') === 'mp4');
ok('MPEG varsayılan uzantı', defaultExtension('mpg') === 'mpg');
ok('bilinmeyen konteyner uzantısı güvenli', defaultExtension('nope') === 'bin');

ok('ffprobe format adı eşleşir', formatNameMatches('mp4', 'mov,mp4,m4a,3gp,3g2,mj2') === true);
ok('webm ffprobe adı eşleşir', formatNameMatches('webm', 'matroska,webm') === true);
ok('yanlış ffprobe ailesi reddedilir', formatNameMatches('mp4', 'avi') === false);
ok('bilinmeyen konteyner ffprobe eşleşmez', formatNameMatches('nope', 'mp4') === false);

ok('kare hızı 30000/1001', Math.abs(parseFrameRate('30000/1001') - 29.97) < 0.01, String(parseFrameRate('30000/1001')));
ok('kare hızı tam sayı', parseFrameRate('24') === 24);
ok('kare hızı sıfır bölen güvenli', parseFrameRate('30/0') === 0);
ok('anlamsız kare hızı sıfır', parseFrameRate('1000') === 0);

ok('döndürme side_data', parseRotation({ side_data_list: [{ rotation: -90 }] }) === 270);
ok('döndürme tags', parseRotation({ tags: { rotate: '90' } }) === 90);
ok('döndürme yok', parseRotation({}) === 0);

function probe(container, videoCodec, audioCodec, extras = {}) {
  return {
    streams: [
      { codec_type: 'video', codec_name: videoCodec, width: 1920, height: 1080, avg_frame_rate: '24/1', profile: 'High', level: 40, duration: '12.5', ...extras },
      ...(audioCodec ? [{ codec_type: 'audio', codec_name: audioCodec }] : []),
    ],
    format: { format_name: container === 'webm' ? 'matroska,webm' : 'mov,mp4,m4a,3gp,3g2,mj2', duration: '12.5' },
  };
}

const h264 = normalizeProbe(probe('mp4', 'h264', 'aac'), 'mp4');
ok('ffprobe H.264/AAC normalize', h264.ok === true && h264.meta.videoCodec === 'h264' && h264.meta.audioCodec === 'aac');
ok('normalize süre/çözünürlük', h264.meta.width === 1920 && h264.meta.height === 1080 && h264.meta.duration === 12.5);
ok('normalize kare hızı', h264.meta.fps === 24);
ok('video akışı yok', normalizeProbe({ streams: [{ codec_type: 'audio' }], format: { format_name: 'mp4' } }, 'mp4').code === ERROR_CODES.NO_VIDEO);
ok('bozuk probe JSON', normalizeProbe(null, 'mp4').code === ERROR_CODES.CORRUPT);
ok('yanlış format ailesi', normalizeProbe(probe('mp4', 'h264', 'aac'), 'mkv').code === ERROR_CODES.UNSUPPORTED);
ok('bilinmeyen konteyner', normalizeProbe(probe('mp4', 'h264', 'aac'), 'nope').code === ERROR_CODES.UNSUPPORTED);
ok('sıfır boyut bozuk', normalizeProbe({
  streams: [{ codec_type: 'video', codec_name: 'h264', width: 0, height: 0 }],
  format: { format_name: 'mp4' },
}, 'mp4').code === ERROR_CODES.CORRUPT);

const checks = [
  ['mp4', 'h264', 'aac', true, 'MP4 H.264 + AAC native'],
  ['mp4', 'av1', 'aac', true, 'MP4 AV1 + AAC native'],
  ['mp4', 'h264', '', true, 'MP4 H.264 sessiz native'],
  ['m4v', 'h264', 'aac', true, 'M4V H.264 + AAC native'],
  ['mov', 'h264', 'aac', true, 'MOV H.264 + AAC native'],
  ['mov', 'hevc', 'aac', false, 'MOV HEVC transcode'],
  ['webm', 'vp9', 'opus', true, 'WebM VP9 + Opus native'],
  ['webm', 'vp8', 'vorbis', true, 'WebM VP8 + Vorbis native'],
  ['webm', 'av1', 'opus', true, 'WebM AV1 + Opus native'],
  ['mkv', 'h264', 'aac', false, 'MKV transcode'],
  ['avi', 'mpeg4', 'mp3', false, 'AVI transcode'],
  ['wmv', 'wmv3', 'wmav2', false, 'WMV transcode'],
  ['flv', 'flv1', 'mp3', false, 'FLV transcode'],
  ['mpg', 'mpeg2video', 'mp2', false, 'MPEG transcode'],
  ['3gp', 'h264', 'aac', false, '3GP transcode'],
];
for (const [container, videoCodec, audioCodec, expected, label] of checks) {
  const meta = { videoCodec, audioCodec, profile: 'High', level: 40 };
  const result = nativePlayback(container, meta);
  ok(label, result.candidate === expected, `${result.reason} · ${result.mimeWithCodecs}`);
}

const native = nativePlayback('mp4', { videoCodec: 'h264', audioCodec: 'aac', profile: 'High', level: 40 });
ok('MP4 codec dizesi avc1 + mp4a', /avc1\.640028/.test(native.codecs) && /mp4a\.40\.2/.test(native.codecs), native.codecs);
ok('canPlayType MIME codecs taşır', /^video\/mp4; codecs="/.test(native.mimeWithCodecs), native.mimeWithCodecs);
const webm = nativePlayback('webm', { videoCodec: 'vp9', audioCodec: 'opus' });
ok('WebM codec dizesi vp09 + opus', webm.codecs === 'vp09.00.10.08, opus', webm.codecs);

const item = sanitizeVideoItem({ videoZoom: 99, videoPanX: -5, videoPanY: 4, playbackRate: 3, volume: 9, muted: 1, loop: 'yes' });
ok('video zoom 1..8 aralığına sıkışır', item.videoZoom === 8);
ok('video pan -1..1 aralığına sıkışır', item.videoPanX === -1 && item.videoPanY === 1);
ok('desteklenmeyen hız 1x olur', item.playbackRate === 1);
ok('ses 0..1 aralığına sıkışır', item.volume === 1);
ok('boolean alanlar güvenli', item.muted === false && item.loop === false);
const defaults = sanitizeVideoItem({});
ok('eski öğe alanları varsayılan alır',
  defaults.videoZoom === 1 && defaults.videoPanX === 0 && defaults.videoPanY === 0 &&
  defaults.playbackRate === 1 && defaults.volume === 1 && defaults.muted === false && defaults.loop === false);

ok('kaynak sınırı 4 GB', LIMITS.MAX_SOURCE_BYTES === 4 * 1024 * 1024 * 1024);
ok('uyarı eşiği kaynak sınırından küçük', LIMITS.WARN_SOURCE_BYTES < LIMITS.MAX_SOURCE_BYTES);
ok('IPC sınırı tanımlı', LIMITS.MAX_IPC_BYTES > 0);
ok('transcode süre sınırı tanımlı', LIMITS.MAX_TRANSCODE_DURATION_SEC === 21600);
ok('proxy çıktı boyutunun ayrı hata kodu var', ERROR_CODES.OUTPUT_TOO_LARGE === 'video-error-output-too-large');
ok('proxy uzun kenarı 1920', LIMITS.PROXY_LONG_EDGE === 1920);
ok('eşzamanlılık 1-2', LIMITS.TRANSCODE_CONCURRENCY >= 1 && LIMITS.TRANSCODE_CONCURRENCY <= 2);

console.log(fail === 0
  ? `\nTÜM TESTLER GEÇTİ (${pass}/${pass})`
  : `\n${fail} TEST BAŞARISIZ (${pass}/${pass + fail})`);
process.exit(fail === 0 ? 0 : 1);
