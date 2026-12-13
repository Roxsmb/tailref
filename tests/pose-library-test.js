'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const KEY = 'pose-presets';
const STORE = 'meta';
const nextTurn = fn => setImmediate(fn);

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function loadPoseLibrary() {
  const source = fs.readFileSync(path.join(ROOT, 'src/renderer/pose3d/posing/PoseLibrary.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

class FakeTransaction {
  constructor(db, mode, env) {
    this.db = db;
    this.mode = mode;
    this.env = env;
    this.pending = 0;
    this.aborted = false;
    this.completed = false;
    this.completeScheduled = false;
    this.error = null;
  }

  objectStore(name) {
    return {
      get: key => this.request({ key, op: 'get' }, () => this.db.data.get(name).get(key)),
      put: (value, key) => this.request({ key, op: 'put' }, () => {
        this.db.data.get(name).set(key, value);
        return undefined;
      }),
      delete: key => this.request({ key, op: 'delete' }, () => {
        this.db.data.get(name).delete(key);
        return undefined;
      }),
      count: () => this.request({ op: 'count' }, () => this.db.data.get(name).size),
      getAllKeys: () => this.request({ op: 'getAllKeys' }, () => Array.from(this.db.data.get(name).keys())),
    };
  }

  request(req, work) {
    this.pending += 1;
    const execute = () => {
      if (this.aborted || this.completed) return;
      try {
        if (this.env.failReads.has(`${this.db.name}:${req.op}`)) {
          throw new Error(`Injected ${req.op} failure: ${this.db.name}`);
        }
        req.result = work();
        if (req.onsuccess) req.onsuccess();
      } catch (error) {
        req.error = error;
        if (req.onerror) req.onerror();
        this.abort(error);
        return;
      }
      this.pending -= 1;
      this.scheduleComplete();
    };
    const hold = this.env.readHolds.get(`${this.db.name}:${req.key}`);
    if (hold) {
      hold.started.resolve();
      hold.gate.promise.then(execute);
    } else nextTurn(execute);
    return req;
  }

  scheduleComplete() {
    if (this.pending || this.aborted || this.completed || this.completeScheduled) return;
    this.completeScheduled = true;
    nextTurn(() => {
      if (this.pending || this.aborted || this.completed) return;
      this.completed = true;
      if (this.oncomplete) this.oncomplete();
    });
  }

  abort(error) {
    if (this.aborted || this.completed) return;
    this.aborted = true;
    this.error = error || Object.assign(new Error('Transaction aborted'), { name: 'AbortError' });
    nextTurn(() => { if (this.onabort) this.onabort(); });
  }
}

class FakeDB {
  constructor(name, env) {
    this.name = name;
    this.env = env;
    this.data = new Map();
    this.closed = false;
    this.closeCount = 0;
    this.objectStoreNames = { contains: store => this.data.has(store) };
  }

  createObjectStore(name) { this.data.set(name, new Map()); }
  close() { this.closed = true; this.closeCount += 1; }

  transaction(name, mode) {
    if (this.closed) throw Object.assign(new Error('Database connection is closing'), { name: 'InvalidStateError' });
    if (!this.data.has(name)) throw Object.assign(new Error(`Missing store: ${name}`), { name: 'NotFoundError' });
    const tx = new FakeTransaction(this, mode, this.env);
    if (mode === 'readwrite' && this.env.abortNextWrite) {
      this.env.abortNextWrite = false;
      nextTurn(() => tx.abort());
    }
    return tx;
  }
}

class FakeIndexedDB {
  constructor() {
    this.dbs = new Map();
    this.failOpens = new Map();
    this.openHolds = new Map();
    this.readHolds = new Map();
    this.failReads = new Set();
    this.abortNextWrite = false;
  }

  database(name) {
    if (!this.dbs.has(name)) this.dbs.set(name, new FakeDB(name, this));
    return this.dbs.get(name);
  }

  seed(name, value) {
    const db = this.database(name);
    if (!db.data.has(STORE)) db.createObjectStore(STORE);
    db.data.get(STORE).set(KEY, value);
  }

  open(name) {
    const req = {};
    nextTurn(async () => {
      if (this.failOpens.get(name) > 0) {
        this.failOpens.set(name, this.failOpens.get(name) - 1);
        req.error = new Error(`Injected open failure: ${name}`);
        if (req.onerror) req.onerror();
        return;
      }
      const isNew = !this.dbs.has(name);
      const db = this.database(name);
      db.closed = false; // a new connection to the same logical database
      req.result = db;
      if (isNew && req.onupgradeneeded) req.onupgradeneeded();
      const hold = this.openHolds.get(name);
      if (hold) {
        hold.started.resolve();
        await hold.gate.promise;
      }
      if (req.onsuccess) req.onsuccess();
    });
    return req;
  }

  deleteDatabase(name) {
    const req = {};
    nextTurn(() => {
      this.dbs.delete(name);
      if (req.onsuccess) req.onsuccess();
    });
    return req;
  }

  holdOpen(name) {
    const hold = { gate: deferred(), started: deferred() };
    this.openHolds.set(name, hold);
    return hold;
  }

  holdRead(name, key = KEY) {
    const hold = { gate: deferred(), started: deferred() };
    this.readHolds.set(`${name}:${key}`, hold);
    return hold;
  }
}

function withTimeout(promise, ms = 1000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runPoseLibraryTests(check) {
  const { PoseLibrary } = await loadPoseLibrary();
  const legacyPose = [{ id: 'legacy', name: 'Legacy pose', bones: [{ id: 'root', q: [0, 0, 0, 1] }] }];
  const currentPose = [{ id: 'current', name: 'Current pose', bones: [{ id: 'root', q: [0, 0, 0, 1] }] }];

  async function test(name, fn) {
    try {
      await withTimeout((async () => {
        global.indexedDB = new FakeIndexedDB();
        await fn(global.indexedDB);
      })());
      check(name, true);
    } catch (error) {
      check(name, false, error.message);
    } finally {
      delete global.indexedDB;
    }
  }

  await test('pose aktarımı request yerine transaction tamamlanınca biter', async env => {
    env.seed('tailref', legacyPose);
    const library = new PoseLibrary();
    await library.open();
    assert.deepEqual(env.database('tailref-poses-v2').data.get(STORE).get(KEY), legacyPose);
    assert.deepEqual(env.database('tailref').data.get(STORE).get(KEY), legacyPose, 'source is preserved');
    library.dispose();
  });

  await test('pose aktarımı daha yeni hedef kaydını ezmez', async env => {
    env.seed('tailref', legacyPose);
    env.seed('tailref-poses-v2', currentPose);
    const library = new PoseLibrary();
    await library.open();
    assert.deepEqual(env.database('tailref-poses-v2').data.get(STORE).get(KEY), currentPose);
    library.dispose();
  });

  await test('pose aktarımı kullanıcının boş listesini korur', async env => {
    env.seed('tailref', legacyPose);
    env.seed('tailref-poses-v2', []);
    const library = new PoseLibrary();
    await library.open();
    assert.deepEqual(env.database('tailref-poses-v2').data.get(STORE).get(KEY), []);
    library.dispose();
  });

  await test('pose aktarımı eksik depoda takılmaz ve boş probe DByi siler', async env => {
    const library = new PoseLibrary();
    await library.open();
    assert.equal(env.dbs.has('tailref'), false, 'empty probe was removed');
    assert.ok(library._db, 'destination opens');
    library.dispose();
  });

  await test('pose açılışı migration bitmeden ikinci callerı geçirmez', async env => {
    env.seed('tailref', legacyPose);
    const hold = env.holdRead('tailref');
    const library = new PoseLibrary();
    const first = library.open();
    await hold.started.promise;
    assert.equal(library._db, null, 'connection is not published during migration');
    const second = library.open();
    assert.equal(second, first, 'single-flight promise is shared');
    hold.gate.resolve();
    await Promise.all([first, second]);
    assert.ok(library._db);
    library.dispose();
  });

  await test('pose açılış hatası kalıcı cachelenmez ve retry çalışır', async env => {
    env.failOpens.set('tailref-poses-v2', 1);
    const library = new PoseLibrary();
    await assert.rejects(library.open(), /Injected open failure/);
    assert.equal(library._opening, null);
    await library.open();
    assert.ok(library._db);
    library.dispose();
  });

  await test('pose yazımı abort-only yolunda reject olur', async env => {
    const library = new PoseLibrary();
    await library.open();
    env.abortNextWrite = true;
    await assert.rejects(library._write(currentPose), /aborted|Abort/);
    assert.equal(env.database('tailref-poses-v2').data.get(STORE).get(KEY), undefined);
    library.dispose();
  });

  await test('pose açılış sırasında dispose geç bağlantıyı reddeder ve kapatır', async env => {
    const hold = env.holdOpen('tailref-poses-v2');
    const library = new PoseLibrary();
    const pending = library.open();
    await hold.started.promise;
    library.dispose();
    hold.gate.resolve();
    await assert.rejects(pending, error => error && error.name === 'AbortError');
    assert.equal(env.database('tailref-poses-v2').closeCount, 1);
    assert.equal(library._db, null);
  });
}

module.exports = runPoseLibraryTests;
module.exports.FakeIndexedDB = FakeIndexedDB;
module.exports.deferred = deferred;
module.exports.withTimeout = withTimeout;

if (require.main === module) {
  let failed = 0;
  runPoseLibraryTests((name, ok, detail = '') => {
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` → ${detail}` : ''}`);
    if (!ok) failed += 1;
  }).then(() => {
    if (failed) process.exitCode = 1;
    else console.log('OK pose library migration/lifecycle contract');
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
