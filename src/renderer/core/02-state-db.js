/* TailRef app · state, IndexedDB, snapshots */
'use strict';

let idbOpenPromise = null;

function idbReportMigrationFailure(error) {
  console.warn('[TailRef] Legacy project migration did not complete; source data was preserved.', error);
  try {
    window.__tailrefMigrationError = {
      name: String(error && error.name || 'Error'),
      message: String(error && error.message || error || 'Unknown migration error'),
      at: Date.now(),
    };
    if (typeof showProjectNotice === 'function') {
      showProjectNotice(window.__t('Some older project data could not be migrated. The original data was kept, and no existing projects were overwritten.'), 6500);
    }
  } catch { /* teşhis/UI hatası ana açılışı bozmasın */ }
}

function openDB() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connection = null;
    let invalidated = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      if (error) {
        if (connection) { try { connection.close(); } catch { /* zaten kapalı */ } }
        reject(error);
      } else {
        db = connection;
        resolve();
      }
    };

    const req = indexedDB.open('tailref', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('images')) d.createObjectStore('images');
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
    };
    req.onerror = () => finish(req.error);
    req.onblocked = () => finish(new Error('Opening the project database was blocked by another connection'));
    req.onsuccess = async () => {
      if (settled) { try { req.result.close(); } catch { /* zaten kapalı */ } return; }
      connection = req.result;
      connection.onversionchange = () => {
        invalidated = true;
        try { connection.close(); } catch { /* zaten kapalı */ }
        if (db === connection) db = null;
      };
      connection.onclose = () => {
        invalidated = true;
        if (db === connection) db = null;
      };
      try {
        await migrateLegacyDb(connection);
      } catch (error) {
        /* Kaynak ve mevcut hedef kayıtlar korunur; uygulama mevcut DB ile
           açılabilir. Hata hem konsolda hem kullanıcı bildiriminde görünür. */
        idbReportMigrationFailure(error);
      }
      if (invalidated) finish(new Error('The project database connection closed during startup'));
      else finish(null);
    };
  });
}

function idbReady() {
  if (idbOpenPromise) return idbOpenPromise;
  if (db) return Promise.resolve();
  const opening = openDB();
  idbOpenPromise = opening;
  opening.then(
    () => { if (idbOpenPromise === opening) idbOpenPromise = null; },
    () => { if (idbOpenPromise === opening) idbOpenPromise = null; },
  );
  return opening;
}

/* Tek seferlik veri göçü: önceki sürümlerin veritabanları → mevcut ad.
   Eski adlar koda çıplak yazılmaz; base64 tutulur (sırayla göç edilir). */
const LEGACY_DBS = [
  atob('cmVmYm9hcmQ='), /* eski marka-b dönemi DB adı */
  atob('cmVmZXZlcnI='), /* önceki marka dönemi DB adı */
];

function legacyStoreCount(oldDb, store) {
  return new Promise((resolve, reject) => {
    let tx;
    let request;
    try {
      tx = oldDb.transaction(store, 'readonly');
      request = tx.objectStore(store).count();
    } catch (error) { reject(error); return; }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Legacy record count was aborted'));
  });
}

function legacyKeyList(oldDb, store) {
  return new Promise((resolve, reject) => {
    let tx;
    let request;
    try {
      tx = oldDb.transaction(store, 'readonly');
      request = tx.objectStore(store).getAllKeys();
    } catch (error) { reject(error); return; }
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Legacy key listing was aborted'));
  });
}

/* Okuma hatası "kayıt yok" değildir. Reddetmek, kaynak DB'nin eksik
   kopyalanıp sonra silinmesini önler. Her kayıt ayrı transaction'da okunur;
   await edilen cursor transaction'ının auto-commit olması engellenir. */
function legacyGetValue(oldDb, store, key) {
  return new Promise((resolve, reject) => {
    let tx;
    let request;
    try {
      tx = oldDb.transaction(store, 'readonly');
      request = tx.objectStore(store).get(key);
    } catch (error) { reject(error); return; }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Legacy value read was aborted'));
  });
}

async function migrateLegacyDb(destinationDb) {
  for (const LEGACY_DB of LEGACY_DBS) {
    await migrateOneLegacyDb(LEGACY_DB, destinationDb);
  }
}

function idbDeleteDatabase(name) {
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDB.deleteDatabase(name); }
    catch (error) { reject(error); return; }
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`Deleting the migrated ${name} database was blocked`));
  });
}

function migrateOneLegacyDb(LEGACY_DB, destinationDb) {
  return new Promise((resolve, reject) => {
    let upgraded = false;
    let req;
    try { req = indexedDB.open(LEGACY_DB, 1); }
    catch (error) { reject(error); return; }
    req.onupgradeneeded = () => { upgraded = true; };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error(`Opening the legacy ${LEGACY_DB} database was blocked`));
    req.onsuccess = async () => {
      const oldDb = req.result;
      try {
        /* Yoklamak için bu istek tarafından yaratılan boş DB'yi kaldır;
           kullanıcının mevcut bir veritabanına ait değildir. */
        if (upgraded) {
          oldDb.close();
          await idbDeleteDatabase(LEGACY_DB);
          resolve();
          return;
        }
        const stores = ['images', 'meta'].filter(s => oldDb.objectStoreNames.contains(s));
        if (!stores.length) { oldDb.close(); resolve(); return; }
        let total = 0;
        for (const s of stores) total += await legacyStoreCount(oldDb, s);
        if (!total) { oldDb.close(); resolve(); return; }
        for (const s of stores) {
          const keys = await legacyKeyList(oldDb, s);
          for (const key of keys) {
            const val = await legacyGetValue(oldDb, s, key);
            /* Mevcut uygulama kaydı (boş array dahil) eski veriyle ezilmez.
               Okuma + koşullu yazma aynı destination transaction'ındadır. */
            if (val !== undefined) {
              await idbPutWithConnection(destinationDb, s, key, val, { onlyIfMissing: true });
            }
          }
        }
        oldDb.close();
        /* Silme ancak TÜM okuma/yazma işlemleri başarılıysa denenir; hata
           veya blocked kaynağı korur ve migration'ın tamamlanmadığını bildirir. */
        await idbDeleteDatabase(LEGACY_DB);
        resolve();
      } catch (error) {
        try { oldDb.close(); } catch { /* zaten kapalı */ }
        reject(error);
      }
    };
  });
}

/* Migration açılış promise'ine DEĞİL, açık hedef bağlantıya yazılır; böylece
   idbReady tek akışı kendi kendini bekleyerek deadlock üretmez. */
function idbPutWithConnection(connection, store, key, val, options = {}) {
  return new Promise((resolve, reject) => {
    let tx;
    let settled = false;
    const succeed = () => { if (!settled) { settled = true; resolve(); } };
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    try {
      tx = connection.transaction(store, 'readwrite');
      const objectStore = tx.objectStore(store);
      if (options.onlyIfMissing) {
        const existing = objectStore.get(key);
        existing.onsuccess = () => {
          if (existing.result === undefined) objectStore.put(val, key);
        };
        existing.onerror = () => fail(existing.error);
      } else {
        objectStore.put(val, key);
      }
    } catch (error) { fail(error); return; }
    tx.oncomplete = succeed;
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new Error(`Writing ${store}/${String(key)} was aborted`));
  });
}

async function idbPut(store, key, val) {
  await idbReady();
  return idbPutWithConnection(db, store, key, val);
}

async function idbGet(store, key) {
  await idbReady();
  return new Promise((resolve, reject) => {
    let tx;
    let request;
    try {
      tx = db.transaction(store, 'readonly');
      request = tx.objectStore(store).get(key);
    } catch (error) { reject(error); return; }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error || new Error(`Reading ${store}/${String(key)} was aborted`));
  });
}

async function idbDel(store, key) {
  await idbReady();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
    } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error(`Deleting ${store}/${String(key)} was aborted`));
  });
}

async function idbEntries(store) {
  await idbReady();
  return new Promise((resolve, reject) => {
    let tx;
    let request;
    const out = [];
    try {
      tx = db.transaction(store, 'readonly');
      request = tx.objectStore(store).openCursor();
    } catch (error) { reject(error); return; }
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) { out.push([cursor.key, cursor.value]); cursor.continue(); }
      else resolve(out);
    };
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error || new Error(`Listing ${store} was aborted`));
  });
}

/* =========================================================
   yardımcılar
   ========================================================= */
const newId = (() => {
  let seq = 0;
  const ts = Date.now().toString(36);
  return () => {
    seq = (seq + 1) & 0xffffff;
    return ts + '-' + seq.toString(36).padStart(4, '0') + '-' + Math.random().toString(36).slice(2, 6);
  };
})();
const clamp = (v, a, b) => v < a ? a : (v > b ? b : v);
const getItem = id => state.items.find(i => i.id === id) || null;
const nextZ = () => state.items.reduce((m, i) => Math.max(m, i.z || 0), 0) + 1;
const byZ = (a, b) => (a.z || 0) - (b.z || 0);

function hasFiniteView(view) {
  return !!(view &&
    Number.isFinite(view.x) &&
    Number.isFinite(view.y) &&
    Number.isFinite(view.scale));
}

function createStateSnapshot() {
  // Çizim modundaki mini tahta, referans görünümünü geçici olarak değiştirir.
  // Kayda her zaman referans modundaki görünüm yazılır; böylece uygulama
  // çizim sırasında kapanıp açılsa bile tahta eski yerine döner.
  let view = state.view;
  try {
    if (document.body.classList.contains('ps-ref-live') &&
        typeof dpProto !== 'undefined' && dpProto && dpProto.refView) {
      view = dpProto.refView;
    }
  } catch { /* sessiz */ }
  /* A3 (maske idle-encode): ertelenmiş maske Kodlaması varsa snapshot'a
     girmeden önce senkron tamamla. Maske vuruşu mask.src'te yaşadığından
     kayıt/undo doğruluğu bu flush'e bağlıdır; pending yoksa maliyetsiz. */
  if (typeof inkMaskFlushPending === 'function') inkMaskFlushPending();
  return {
    items: state.items,
    view,
    bg: state.bg,
    groupTitles: state.groupTitles,
    groupImportant: state.groupImportant,
    groupParents: state.groupParents,
    links: state.links,
    trash: state.trash,
    // Çizim katmanları/vuruşları da panonun parçasıdır. Tuvaller türetilmiş
    // önbellek olduğu için yalnızca vektör veri saklanır.
    ink: state.ink,
  };
}

function restoreSnapshot(snapshot, options = {}) {
  /* A3 devamı (undo mask-src dedupe): yığından gelen snapshot'ta maske
     src'si token'a (srcRef) sıkıştırılır; uygulanmadan önce yan-tablodan
     gerçek string'e döner ve yığın referansı bırakılır. Diskten gelen
     snapshot'ta srcRef yoktur → no-op. */
  if (snapshot && snapshot.ink && Array.isArray(snapshot.ink.layers)) {
    maskSnapRehydrateParsed(snapshot); /* iade: yığın silme referansı */
  }
  state.items = Array.isArray(snapshot && snapshot.items) ? snapshot.items : [];
  /* Video alanları isteğe bağlıdır: eski .tail dosyalarında yoktur, yeni
     dosyalarda eksik/bozuk değer olabilir. Geçici oynatma durumu burada
     yaşamaz; yalnız kalıcı geometri/ayarlar güvenli aralığa çekilir. */
  if (typeof videoSanitizeBoardItems === 'function') {
    videoSanitizeBoardItems(state.items, { dropPending: options.history !== true });
  }
  if (options.history === true && typeof videoRestoreImportResults === 'function') {
    videoRestoreImportResults(state.items);
  }
  state.view = hasFiniteView(snapshot && snapshot.view)
    ? snapshot.view
    : { x: 0, y: 0, scale: 1 };
  state.bg = snapshot && typeof snapshot.bg === 'number' ? snapshot.bg : 1;
  state.groupTitles = snapshot && snapshot.groupTitles && typeof snapshot.groupTitles === 'object' ? snapshot.groupTitles : {};
  state.groupImportant = snapshot && snapshot.groupImportant && typeof snapshot.groupImportant === 'object' ? snapshot.groupImportant : {};
  state.groupParents = snapshot && snapshot.groupParents && typeof snapshot.groupParents === 'object' ? snapshot.groupParents : {};
  state.links = Array.isArray(snapshot && snapshot.links) ? snapshot.links : [];
  state.trash = normalizeTrash(snapshot && snapshot.trash);
  state.ink = typeof inkNormalizeState === 'function'
    ? inkNormalizeState(snapshot && snapshot.ink)
    : (snapshot && snapshot.ink) || null;
}

async function mapInBatches(items, limit, worker) {
  const out = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      out[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return out;
}

/* =========================================================
   A3 devamı — undo/redo Snapshot maske src dedupe
   ---------------------------------------------------------
   pushUndo tam doküman JSON'ı üretir; maske src (PNG dataURL, 4K'da
   ~1.4 MB) HER snapshot'a birebir gömülür → 60 derinlik undoStack'te
   ~80 MB kopya + 33-45 ms stringify. Burada src'yi yalnız YANI
   TABLODA bir kez tutup snapshot'a kısa token (srcRef) yazarız.
   - referans sayacı yığın üyeliği başına +1 (JSON.replacer anında),
   - snapshot uygulaması (restoreSnapshot) token'ı gerçek string'e
     geri çözer ve sayaçyı ısıtır (yığın üyeliği bitti),
   - diskten gelen kayıtlar tokenize edilmez (save hattı bypass);
     JSON'da srcRef gören hiçbir fizyoloji (normalize) mask kaybetmez:
     rehydrate uygulanmadan önce çalışır.
   ========================================================= */
const maskSnap = { of: new Map(), to: new Map(), refs: new Map(), seq: 0 };
/* Bu eşiğin altındaki src'leri tokenleştirmemeye değer (kışa uğraş). */
const MASK_SNAP_MIN_LEN = 8192;

function maskSnapReplacer(key, value) {
  if (key !== 'mask' || !value || typeof value !== 'object' ||
      typeof value.src !== 'string' || value.src.length < MASK_SNAP_MIN_LEN) {
    return value;
  }
  let tok = maskSnap.of.get(value.src);
  if (!tok) {
    tok = 'M' + (++maskSnap.seq);
    maskSnap.of.set(value.src, tok);
    maskSnap.to.set(tok, value.src);
  }
  maskSnap.refs.set(tok, (maskSnap.refs.get(tok) || 0) + 1);
  return { srcRef: tok, w: value.w, h: value.h };
}

function maskSnapStringify(snap) {
  return JSON.stringify(snap, maskSnapReplacer);
}

function maskSnapReleaseRef(tok) {
  const n = (maskSnap.refs.get(tok) || 0) - 1;
  if (n <= 0) {
    const src = maskSnap.to.get(tok);
    maskSnap.to.delete(tok);
    if (src) maskSnap.of.delete(src);
    maskSnap.refs.delete(tok);
  } else {
    maskSnap.refs.set(tok, n);
  }
}

/** Snapshot uygulamasından ÖNCE srcRef'leri gerçek string'e döndürür ve
 *  yığın referansını bırakır (mutasyon yalnızca parse edilmiş kopyada). */
function maskSnapRehydrateParsed(parsed) {
  const layers = parsed && parsed.ink && parsed.ink.layers;
  if (!Array.isArray(layers)) return;
  for (const l of layers) {
    const m = l && l.mask;
    if (!m || !m.srcRef) continue;
    const src = maskSnap.to.get(m.srcRef);
    if (src) {
      l.mask = { src, w: m.w, h: m.h };
      maskSnapReleaseRef(m.srcRef);
    } else {
      /* yan-tablo için çoktan kırıldı (sayfalama endişesi) — maskenin
         katkısı yok olmasın diye sessiz mask kaldır. */
      l.mask = null;
    }
  }
}

/** Yığından DÜŞEN ham snapshot string'indeki token referanslarını release eder. */
function maskSnapReleaseRaw(raw) {
  if (typeof raw !== 'string' || raw.indexOf('"srcRef"') < 0) return;
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!parsed || !parsed.ink || !Array.isArray(parsed.ink.layers)) return;
  for (const l of parsed.ink.layers) {
    const m = l && l.mask;
    if (m && m.srcRef) maskSnapReleaseRef(m.srcRef);
  }
}

/** Yığın komple boşalırken (redo temizleme) tüm referansları bırak. */
function maskSnapReleaseStack(stack) {
  if (!Array.isArray(stack)) return;
  for (const raw of stack) maskSnapReleaseRaw(raw);
}
