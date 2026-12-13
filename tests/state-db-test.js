'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { FakeIndexedDB, withTimeout } = require('./pose-library-test.js');

const ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'src/renderer/core/02-state-db.js'), 'utf8');
const SECTION_END = SOURCE.indexOf('\nconst newId');
assert.ok(SECTION_END > 0, 'state DB section boundary exists');
const SECTION = SOURCE.slice(0, SECTION_END);
const LEGACY_NAME = Buffer.from('cmVmYm9hcmQ=', 'base64').toString();

function createContext(env) {
  const notices = [];
  const warnings = [];
  const context = {
    db: null,
    indexedDB: env,
    atob: value => Buffer.from(value, 'base64').toString(),
    window: { __t: value => value },
    showProjectNotice: (message, duration) => notices.push({ message, duration }),
    console: { warn: (...args) => warnings.push(args) },
  };
  vm.createContext(context);
  vm.runInContext(SECTION, context, { filename: '02-state-db-section.js' });
  return { context, notices, warnings };
}

function destination(env) {
  const db = env.database('tailref');
  if (!db.data.has('images')) db.createObjectStore('images');
  if (!db.data.has('meta')) db.createObjectStore('meta');
  return db;
}

async function runStateDbTests(check) {
  async function test(name, fn) {
    const env = new FakeIndexedDB();
    const { context, notices, warnings } = createContext(env);
    try {
      await withTimeout(fn(env, context, notices, warnings));
      check(name, true);
    } catch (error) {
      check(name, false, error.message);
    }
  }

  await test('ana migration başarılı kopyadan sonra kaynağı siler', async (env, context) => {
    const target = destination(env);
    env.seed(LEGACY_NAME, [{ id: 'legacy-project' }]);
    await context.migrateOneLegacyDb(LEGACY_NAME, target);
    assert.equal(target.data.get('meta').get('pose-presets')[0].id, 'legacy-project');
    assert.equal(env.dbs.has(LEGACY_NAME), false);
  });

  await test('ana migration mevcut hedef kaydını ezmez', async (env, context) => {
    const target = destination(env);
    const current = [{ id: 'current-project' }];
    target.data.get('meta').set('pose-presets', current);
    env.seed(LEGACY_NAME, [{ id: 'stale-legacy' }]);
    await context.migrateOneLegacyDb(LEGACY_NAME, target);
    assert.equal(target.data.get('meta').get('pose-presets'), current);
    assert.equal(env.dbs.has(LEGACY_NAME), false);
  });

  await test('ana migration okuma hatasında kaynağı silmez', async (env, context) => {
    const target = destination(env);
    env.seed(LEGACY_NAME, [{ id: 'must-survive' }]);
    env.failReads.add(`${LEGACY_NAME}:getAllKeys`);
    await assert.rejects(
      context.migrateOneLegacyDb(LEGACY_NAME, target),
      /Injected getAllKeys failure/,
    );
    assert.equal(env.dbs.has(LEGACY_NAME), true);
    assert.equal(env.database(LEGACY_NAME).data.get('meta').get('pose-presets')[0].id, 'must-survive');
  });

  await test('ana migration hatası kullanıcıya bildirilir ve uygulama açılır', async (env, context, notices, warnings) => {
    env.seed(LEGACY_NAME, [{ id: 'must-survive' }]);
    env.failReads.add(`${LEGACY_NAME}:getAllKeys`);
    await context.idbReady();
    assert.ok(context.db, 'existing destination remains usable');
    assert.equal(env.dbs.has(LEGACY_NAME), true);
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /original data was kept/);
    assert.equal(warnings.length, 1);
    assert.ok(context.window.__tailrefMigrationError);
  });

  await test('ana IDB açılışı tek akıştır ve kapalı bağlantı tazelenir', async (env, context) => {
    const first = context.idbReady();
    const second = context.idbReady();
    assert.equal(second, first);
    await first;
    const connection = context.db;
    connection.close();
    connection.onclose();
    assert.equal(context.db, null);
    await context.idbReady();
    assert.ok(context.db);
    assert.equal(context.db.closed, false);
  });

  await test('ana IDB açılış hatası cachelenmez ve retry çalışır', async (env, context) => {
    env.failOpens.set('tailref', 1);
    await assert.rejects(context.idbReady(), /Injected open failure/);
    await context.idbReady();
    assert.ok(context.db);
  });

  await test('ana IDB yazımı abort-only yolunda reject olur', async (env, context) => {
    await context.idbReady();
    env.abortNextWrite = true;
    await assert.rejects(context.idbPut('meta', 'abort-probe', { value: 1 }), /aborted|Abort/);
    assert.equal(env.database('tailref').data.get('meta').get('abort-probe'), undefined);
  });

  const init = fs.readFileSync(path.join(ROOT, 'src/renderer/core/22-init.js'), 'utf8');
  check('ana init doğrudan ikinci bağlantı yerine idbReady kullanır',
    /await idbReady\(\);/.test(init) && !/await openDB\(\);/.test(init));

  const key = 'Some older project data could not be migrated. The original data was kept, and no existing projects were overwritten.';
  const localeDir = path.join(ROOT, 'locales');
  let locales = 0;
  for (const file of fs.readdirSync(localeDir).filter(name => name.endsWith('.json') && name !== 'en.json')) {
    const dict = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
    assert.equal(typeof dict[key], 'string', `${file} migration warning exists`);
    assert.ok(dict[key].trim(), `${file} migration warning is translated`);
    locales += 1;
  }
  check('ana migration uyarısı dokuz dilde mevcut', locales === 9, String(locales));
}

module.exports = runStateDbTests;

if (require.main === module) {
  let failed = 0;
  runStateDbTests((name, ok, detail = '') => {
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` → ${detail}` : ''}`);
    if (!ok) failed += 1;
  }).then(() => {
    if (failed) process.exitCode = 1;
    else console.log('OK core IndexedDB migration/lifecycle contract');
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
