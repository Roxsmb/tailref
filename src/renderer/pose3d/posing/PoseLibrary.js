/* Poz kütüphanesi: kaydet/yükle, JSON içe-dışa aktarma.
   Kalıcılık: mevcut uygulama veritabanı ('tailref' → 'meta'), anahtar 'pose-presets'.
   Tarayıcı bağımlılığı yalnızca IndexedDB katmanında; serileştirme saf fonksiyon. */

const DB_NAME = 'tailref-poses-v2';
const DB_VERSION = 1;
const STORE = 'meta';
const KEY = 'pose-presets';
const LEGACY_DB = 'tailref';
const MAX_PRESETS = 20;
const IDENTITY = [0, 0, 0, 1];

function newId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `pose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function vector(value, size, fallback) {
  return Array.from({ length: size }, (_, index) => {
    const number = Number(Array.isArray(value) ? value[index] : NaN);
    return Number.isFinite(number) ? number : fallback[index];
  });
}

/* Gelen kaydı güvenli, sabit biçime çevirir. Geçersizse null. */
export function normalizePose(pose) {
  if (!pose || typeof pose !== 'object' || !Array.isArray(pose.bones)) return null;
  const bones = pose.bones
    .filter(bone => bone && (Array.isArray(bone.p) || Array.isArray(bone.q)))
    .map(bone => {
      const q = vector(bone.q, 4, IDENTITY);
      const length = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
      return {
        id: typeof bone.id === 'string' ? bone.id : '',
        name: typeof bone.name === 'string' ? bone.name : '',
        p: vector(bone.p, 3, [0, 0, 0]),
        q: q.map(value => value / length),
      };
    });
  if (!bones.length) return null;
  /* Çoklu karakter kaydı (9 Kasım): her karakterin kendi kemik dizisi
     karakter kimliğiyle saklanır. Eski tek-karakter kayıtları olduğu
     gibi okunmaya devam eder (characters alanı yoksa uygulanır). */
  let characters = null;
  if (pose.characters && typeof pose.characters === 'object') {
    characters = {};
    for (const [charId, sub] of Object.entries(pose.characters)) {
      if (!sub || !Array.isArray(sub.bones) || !sub.bones.length) continue;
      characters[charId] = {
        label: typeof sub.label === 'string' ? sub.label : '',
        rigSignature: typeof sub.rigSignature === 'string' ? sub.rigSignature : '',
        bones: sub.bones
          .filter(bone => bone && (Array.isArray(bone.p) || Array.isArray(bone.q)))
          .map(bone => {
            const q = vector(bone.q, 4, IDENTITY);
            const length = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
            return {
              id: typeof bone.id === 'string' ? bone.id : '',
              name: typeof bone.name === 'string' ? bone.name : '',
              p: vector(bone.p, 3, [0, 0, 0]),
              q: q.map(value => value / length),
            };
          }),
      };
      if (!characters[charId].bones.length) delete characters[charId];
    }
    if (!Object.keys(characters).length) characters = null;
  }
  return {
    id: typeof pose.id === 'string' && pose.id ? pose.id : newId(),
    name: String(pose.name || 'Pose').trim().slice(0, 60) || 'Pose',
    createdAt: Number.isFinite(pose.createdAt) ? pose.createdAt : Date.now(),
    rigSignature: typeof pose.rigSignature === 'string' ? pose.rigSignature : '',
    thumbnail: typeof pose.thumbnail === 'string' && pose.thumbnail.startsWith('data:image/') ? pose.thumbnail : '',
    bones,
    ...(characters ? { characters } : {}),
  };
}

export class PoseLibrary {
  constructor({ limit = MAX_PRESETS } = {}) {
    this.limit = limit;
    this.items = [];
    this._db = null;
    this._opening = null;
    this._openGeneration = 0;
    this._legacyChecked = false;
    this._lastMigrationError = null;
  }

  /* --- IndexedDB --- */

  open() {
    /* Migration bitmeden ikinci caller bağlantıyı kullanamaz. */
    if (this._opening) return this._opening;
    if (this._db) return Promise.resolve(this._db);

    const generation = ++this._openGeneration;
    let resolveOpen;
    let rejectOpen;
    const opening = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });
    this._opening = opening;
    let settled = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      if (this._opening === opening) this._opening = null;
      if (error) rejectOpen(error);
      else resolveOpen(value);
    };
    const abortError = () => {
      const error = new Error('Pose library open was cancelled');
      error.name = 'AbortError';
      return error;
    };

    let request;
    try { request = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (error) { settle(error); return opening; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onerror = () => settle(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (generation !== this._openGeneration) {
        try { db.close(); } catch { /* zaten kapalı */ }
        settle(abortError());
        return;
      }
      db.onversionchange = () => {
        try { db.close(); } catch { /* zaten kapalı */ }
        if (this._db === db) this._db = null;
      };
      db.onclose = () => {
        if (this._db === db) this._db = null;
      };
      if (this._legacyChecked) {
        this._db = db;
        settle(null, db);
        return;
      }
      this._migrateLegacy(db)
        .catch(error => {
          /* Yeni DB kullanılabilir; kaynak korunur ve sonraki yeni instance
             aktarımı yeniden deneyebilir. Hata teşhis için kaybolmaz. */
          this._lastMigrationError = error;
        })
        .then(() => {
          if (generation !== this._openGeneration) {
            try { db.close(); } catch { /* zaten kapalı */ }
            settle(abortError());
            return;
          }
          this._legacyChecked = true;
          this._db = db;
          settle(null, db);
        });
    };
    return opening;
  }

  /* Eski 'tailref' DB'sindeki pozu (varsa) ayrı DB'ye taşır. Kaynak asla
     silinmez; hedefte kayıt (kasıtlı boş liste dahil) varsa eski veri onu
     ezemez. */
  _migrateLegacy(db) {
    if (typeof indexedDB === 'undefined') return Promise.resolve();
    return new Promise((resolve, reject) => {
      let legacy;
      let created = false;
      let settled = false;
      const finish = (error, old) => {
        if (settled) return;
        settled = true;
        if (old) { try { old.close(); } catch { /* zaten kapalı */ } }
        if (!created) {
          if (error) reject(error); else resolve();
          return;
        }
        /* Yok sayılan kaynağı yoklamak boş, store'suz bir `tailref` DB'si
           bırakmasın. Bu yalnızca BU İSTEK tarafından yaratılan boş DB'dir. */
        let deletion;
        try { deletion = indexedDB.deleteDatabase(LEGACY_DB); }
        catch (deleteError) { reject(deleteError); return; }
        deletion.onsuccess = () => resolve();
        deletion.onerror = () => reject(deletion.error);
        deletion.onblocked = () => reject(new Error('Could not remove the empty legacy probe database'));
      };

      try { legacy = indexedDB.open(LEGACY_DB, 1); }
      catch (error) { created = false; finish(error, null); return; }
      legacy.onupgradeneeded = () => { created = true; };
      legacy.onerror = () => { created = false; finish(legacy.error, null); };
      legacy.onsuccess = () => {
        const old = legacy.result;
        if (created) { finish(null, old); return; }
        if (!old.objectStoreNames.contains(STORE)) { finish(null, old); return; }

        let readTx;
        let request;
        let raw;
        try {
          readTx = old.transaction(STORE, 'readonly');
          request = readTx.objectStore(STORE).get(KEY);
        } catch (error) { finish(error, old); return; }
        request.onsuccess = () => { raw = request.result; };
        request.onerror = () => finish(request.error, old);
        readTx.onerror = () => finish(readTx.error, old);
        readTx.onabort = () => finish(readTx.error || new Error('Legacy pose read was aborted'), old);
        readTx.oncomplete = () => {
          if (settled) return;
          if (!Array.isArray(raw) || !raw.length) { finish(null, old); return; }

          let writeTx;
          let existing;
          try {
            writeTx = db.transaction(STORE, 'readwrite');
            const store = writeTx.objectStore(STORE);
            existing = store.get(KEY);
            existing.onsuccess = () => {
              /* `[]` de bilinçli kullanıcı verisidir; yalnız gerçek yokluğu
                 doldur. Okuma + koşullu yazma aynı transaction'dadır. */
              if (existing.result === undefined) store.put(raw, KEY);
            };
            existing.onerror = () => finish(existing.error, old);
          } catch (error) { finish(error, old); return; }
          writeTx.oncomplete = () => finish(null, old);
          writeTx.onerror = () => finish(writeTx.error, old);
          writeTx.onabort = () => finish(writeTx.error || new Error('Legacy pose migration was aborted'), old);
        };
      };
    });
  }

  /* Kapatılmış/çökmüş bağlantı bir kez tazelenip işlem yeniden denenir. */
  static _retryable(error) {
    return !!error && (error.name === 'InvalidStateError' || error.name === 'TransactionInactiveError');
  }

  async _read() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = await this.open();
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readonly');
          const request = tx.objectStore(STORE).get(KEY);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
          tx.onabort = () => reject(tx.error || new Error('Pose read was aborted'));
        });
      } catch (error) {
        if (attempt === 0 && PoseLibrary._retryable(error)) { this._db = null; this._opening = null; continue; }
        throw error;
      }
    }
  }

  async _write(items) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = await this.open();
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(items, KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Pose write was aborted'));
        });
      } catch (error) {
        if (attempt === 0 && PoseLibrary._retryable(error)) { this._db = null; this._opening = null; continue; }
        throw error;
      }
    }
  }

  /* --- CRUD --- */

  async load() {
    const raw = await this._read();
    const list = Array.isArray(raw) ? raw : [];
    this.items = list
      .map(normalizePose)
      .filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt);
    return this.items;
  }

  find(id) {
    return this.items.find(pose => pose.id === id) || null;
  }

  async save(pose) {
    const normalized = normalizePose(pose);
    if (!normalized) throw new Error('Invalid pose record');
    await this.load();
    this.items = [normalized, ...this.items.filter(item => item.id !== normalized.id)]
      .sort((a, b) => b.createdAt - a.createdAt);
    await this._write(this.items);
    return normalized;
  }

  async remove(id) {
    await this.load();
    this.items = this.items.filter(pose => pose.id !== id);
    await this._write(this.items);
    return this.items.length;
  }

  async clear() {
    this.items = [];
    await this._write([]);
  }

  /* --- JSON --- */

  async exportJSON() {
    const presets = await this.load();
    return JSON.stringify({
      app: 'tailref-studio',
      kind: 'pose-presets',
      version: 1,
      exportedAt: new Date().toISOString(),
      presets,
    }, null, 2);
  }

  /* Metni ayrıştırır, aynı isim+imza kayıtlarını günceller. Kütüphanedeki toplam sayıyı döner. */
  async importJSON(text) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { return (await this.load()).length; }
    const incoming = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.presets) ? parsed.presets : []);
    const merged = await this.load();
    incoming.forEach(raw => {
      const pose = normalizePose(raw);
      if (!pose) return;
      const index = merged.findIndex(item =>
        item.id === pose.id || (item.name === pose.name && item.rigSignature === pose.rigSignature));
      if (index >= 0) merged[index] = { ...pose, id: merged[index].id };
      else merged.push(pose);
    });
    this.items = merged.sort((a, b) => b.createdAt - a.createdAt);
    await this._write(this.items);
    return this.items.length;
  }

  dispose() {
    /* Geç açılan request yeni bir bağlantı kuramasın/migration başlatmasın. */
    this._openGeneration += 1;
    if (this._db) this._db.close();
    this._db = null;
    this._opening = null;
  }
}
