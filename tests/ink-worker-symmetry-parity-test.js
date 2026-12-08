'use strict';

/* P0-R4 regression: symmetric strokes must not enter a worker that does not
   implement canonical `inkSymmetryStrokeClones`. They use synchronous
   `inkDrawStrokeOnContext`, preserving symmetry and ordering. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/renderer/core/35-ink-worker.js'), 'utf8');

const noop = () => {};
const sandbox = {
  console,
  performance: { now: () => 0 },
  setTimeout,
  clearTimeout,
  requestAnimationFrame: noop,
  Worker: function () {},
  OffscreenCanvas: function () {},
  createImageBitmap: async () => ({}),
  inkLayerById: id => ({ id }),
  inkLayerDispose: noop,
  inkRepaintStrokeRegion: noop,
};
vm.createContext(sandbox);
vm.runInContext(`${source}
globalThis.inkPaintCommittedStroke = inkPaintCommittedStroke;
globalThis.inkWorkerRegionRebuildJob = inkWorkerRegionRebuildJob;`, sandbox);

const stroke = {
  id: 'sk_p0_r4_sym',
  kind: 'stroke',
  tool: 'brush',
  sym: 'mirrorX',
  snapFree: 1,
  // >= INK_WORKER_MIN_DABS source points; `offload` simulates worker eligibility.
  points: Array.from({ length: 2401 }, (_, i) => ({ x: i / 2400, y: 0.5, p: 1 })),
};
const layer = { id: 'ly_p0_r4', kind: 'attached', strokes: [stroke] };
const plan = {
  mode: 'attached',
  workerCapable: true,
  offload: true,
  region: { x: 0, y: 0, w: 800, h: 600 },
  brush: null,
};

let workerJobs = 0;
let syncCalls = [];
vm.runInContext(`
inkWorkerSupported = () => true;
inkBuildRasterPlan = () => (${JSON.stringify(plan)});
inkWorkerEnsure = () => true;
inkSplitRasterPlans = plan => [plan];
inkWorkerJob = async () => { throw new Error('symmetric stroke reached worker'); };
inkPaintStrokeSync = (layer, stroke) => { globalThis.__syncCalls.push({ layer, stroke }); };
`, sandbox);
sandbox.__syncCalls = syncCalls;

const result = sandbox.inkPaintCommittedStroke(layer, stroke);
assert.equal(result, null, 'symmetric commit should use synchronous path when no prior chain is busy');
assert.equal(syncCalls.length, 1, 'canonical synchronous renderer called once');
assert.equal(syncCalls[0].stroke, stroke, 'stroke object preserved');
assert.equal(syncCalls[0].stroke.sym, 'mirrorX', 'sym preserved');
assert.equal(syncCalls[0].stroke.snapFree, 1, 'snapFree preserved');
assert.equal(syncCalls[0].stroke.points.length, 2401, 'heavy-stroke source preserved');
assert.equal(vm.runInContext('INK_WORKER_MIN_DABS', sandbox), 2400, 'worker threshold remains 2400');

/* Region rebuild has an independent symmetric-stroke rejection. */
const canvas = { width: 800, height: 600 };
const regionResult = sandbox.inkWorkerRegionRebuildJob(layer, { x: 0, y: 0, w: 800, h: 600 }, canvas);
assert.equal(regionResult, null, 'symmetric region rebuild rejected to canonical main-thread path');

console.log('OK ink worker symmetry parity: symmetric + >2400-dab strokes use canonical sync; worker job not called');
