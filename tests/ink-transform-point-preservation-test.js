'use strict';

/* P0-R2 regression: board transforms move x/y only; source point channels
   (pressure, speed, tilt, breaks, taper and unknown metadata) survive. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/renderer/core/30-ink-tools.js'), 'utf8');

const noop = () => {};
const originalPoint = Object.freeze({
  x: 0.1,
  y: 0.2,
  p: 0.42,
  s: 0.25,
  t: 0.4,
  a: 0.3,
  br: 1,
  k: 0.55,
  shiftLock: { axis: 'x' },
  custom: 'preserve-me',
});
const stroke = { id: 'sk_p0_r2', kind: 'stroke', tool: 'brush', points: [{ ...originalPoint }] };
const layer = { id: 'ly_p0_r2', kind: 'global', plane: 'above', strokes: [stroke] };
const ink = { selection: [stroke.id] };
const bounds = { x: 0, y: 0, w: 10, h: 10 };

const sandbox = {
  console,
  clamp: (value, min, max) => Math.max(min, Math.min(max, value)),
  inkState: () => ink,
  inkActiveLayer: () => layer,
  inkSelectionBounds: () => bounds,
  inkLocalToWorld: (_layer, p) => ({ x: p.x, y: p.y }),
  inkWorldToLocal: (_layer, p) => ({ x: p.x, y: p.y }),
  inkTransformPoint: p => ({ x: p.x + 1, y: p.y }),
  inkUnionRect: noop,
  inkMarkLayerDirty: noop,
  inkFlushDirtyLayers: noop,
  inkRerenderLayer: noop,
  inkUpdateGizmo: noop,
  inkBumpPaintEpoch: noop,
  pushUndo: noop,
  scheduleSave: noop,
  requestAnimationFrame: noop,
  window: { addEventListener: noop },
  document: {},
  stage: null,
  inkCancelStroke: noop,
  inkOnTransformUp: noop,
  inkPenEraserRestore: noop,
  inkOnPointerMove: noop,
  inkOnPointerUp: noop,
  inkOnPointerDown: noop,
  inkOnTransformMove: noop,
  inkStartGizmoDrag: noop,
  inkSizeLiveCanvas: noop,
  inkCullTiles: noop,
  screenToWorld: p => p,
};

vm.createContext(sandbox);
vm.runInContext(`${source}
globalThis.inkApplyTransformFrame = inkApplyTransformFrame;
globalThis.inkApplyNumericTransform = inkApplyNumericTransform;`, sandbox);

function assertPointPreserved(point, label) {
  assert.equal(point.p, originalPoint.p, `${label}: pressure`);
  assert.equal(point.s, originalPoint.s, `${label}: speed`);
  assert.equal(point.t, originalPoint.t, `${label}: tilt`);
  assert.equal(point.a, originalPoint.a, `${label}: angle`);
  assert.equal(point.br, originalPoint.br, `${label}: break`);
  assert.equal(point.k, originalPoint.k, `${label}: taper metadata`);
  assert.deepEqual(point.shiftLock, originalPoint.shiftLock, `${label}: shift lock metadata`);
  assert.equal(point.custom, originalPoint.custom, `${label}: unknown metadata`);
}

/* Board gizmo path. */
stroke.points = [{ ...originalPoint }];
vm.runInContext(`inkTransform = {
  layer: ${JSON.stringify({ id: layer.id, kind: layer.kind, plane: layer.plane })},
  handle: 'move',
  bounds: { x: 0, y: 0, w: 10, h: 10 },
  startWorld: { x: 0, y: 0 },
  curWorld: { x: 1, y: 0 },
  center: { x: 5, y: 5 },
  snapshots: [{ stroke: null, points: [] }],
  pending: false
};`, sandbox);
vm.runInContext(`inkTransform.layer = inkActiveLayer(); inkTransform.snapshots = [{ stroke: inkActiveLayer().strokes[0], points: [{ ...inkActiveLayer().strokes[0].points[0] }] }];`, sandbox);
sandbox.inkApplyTransformFrame();
assertPointPreserved(stroke.points[0], 'gizmo');

/* Numeric board transform path. */
stroke.points = [{ ...originalPoint }];
vm.runInContext('inkTransform = null;', sandbox);
assert.equal(sandbox.inkApplyNumericTransform({ x: 1 }), true);
assertPointPreserved(stroke.points[0], 'numeric');

console.log('OK ink board transform preserves point pressure/speed/tilt/break/taper metadata');
