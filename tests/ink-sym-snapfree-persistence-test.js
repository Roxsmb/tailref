'use strict';

/* P0-R3 regression: rendering-critical source fields survive normalization,
   `.tail`-style ink restore, hashing and restore-diff. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const coreSource = fs.readFileSync(path.join(root, 'src/renderer/core/27-ink-core.js'), 'utf8');

const sandbox = {
  console,
  clamp: (value, min, max) => Math.max(min, Math.min(max, value)),
  newId: (() => { let id = 0; return () => `test_${++id}`; })(),
  getItem: () => null,
};
vm.createContext(sandbox);
vm.runInContext(`${coreSource}
globalThis.inkCreateState = inkCreateState;
globalThis.inkNormalizeStroke = inkNormalizeStroke;
globalThis.inkNormalizeState = inkNormalizeState;
globalThis.inkHashStroke = inkHashStroke;
globalThis.inkLayerStrokeDiff = inkLayerStrokeDiff;
globalThis.inkNormalizeStrokeSym = inkNormalizeStrokeSym;`, sandbox);

const base = {
  id: 'sk_p0_r3',
  kind: 'shape',
  tool: 'brush',
  shape: 'rect',
  color: '#ffffff',
  size: 12,
  opacity: 1,
  hardness: 0.6,
  spacing: 0.1,
  speedSize: 0.2,
  flow: 1,
  flowJitter: 0,
  fillTolerance: 24,
  taperStart: 0,
  taperEnd: 0,
  brushId: 'native-studio-pen',
  scatter: 0,
  closed: true,
  snapFree: 1,
  sym: 'mirrorXY',
  lockAlpha: false,
  points: [{ x: 0.25, y: 0.5, p: 0.5, s: 0.25, t: 0.4, a: 0.1, br: 1 }],
};

const normalized = sandbox.inkNormalizeStroke(base);

/* `snapFree=1`, `sym`, point speed/tilt and break data are source truth. */
assert.equal(normalized.snapFree, 1);
assert.equal(normalized.sym, 'mirrorXY');
assert.equal(normalized.points[0].s, 0.25);
assert.equal(normalized.points[0].t, 0.4);
assert.equal(normalized.points[0].a, 0.1);
assert.equal(normalized.points[0].br, 1);

/* Existing defaults are not changed; dirty values fail safe. */
const off = sandbox.inkNormalizeStroke({ ...base, sym: 'bogus9', snapFree: 0 });
assert.equal(off.sym, 'off');
assert.equal(off.snapFree, 0);
assert.equal(sandbox.inkCreateState().symMode, 'off');
assert.equal(sandbox.inkNormalizeStrokeSym('bogus9'), 'off');

/* `.tail` / undo-style `inkNormalizeState` restore keeps source fields. */
const state = sandbox.inkNormalizeState({
  symMode: 'mirrorX',
  layers: [{
    id: 'ly_p0_r3',
    kind: 'global',
    name: 'P0-R3',
    visible: true,
    locked: false,
    opacity: 1,
    strokes: [base],
  }],
});
const restored = state.layers[0].strokes[0];
assert.equal(state.symMode, 'mirrorX');
assert.equal(restored.snapFree, 1);
assert.equal(restored.sym, 'mirrorXY');
assert.equal(restored.points[0].s, 0.25);
assert.equal(restored.points[0].t, 0.4);

/* `inkHashStroke` distinguishes rendering-affecting fields. */
const hash = sandbox.inkHashStroke(normalized);
assert.notEqual(hash, sandbox.inkHashStroke({ ...normalized, sym: 'off' }));
assert.notEqual(hash, sandbox.inkHashStroke({ ...normalized, snapFree: 0 }));
assert.notEqual(hash, sandbox.inkHashStroke({ ...normalized, sym: 'mirrorX' }));

/* restore-diff uses the same hash, so sym/snapFree changes dirty raster. */
const before = { id: 'ly_p0_r3', kind: 'global', plane: 'above', strokes: [normalized] };
const afterSym = { ...before, strokes: [{ ...normalized, sym: 'mirrorX' }] };
const afterSnapFree = { ...before, strokes: [{ ...normalized, snapFree: 0 }] };
assert.notEqual(sandbox.inkLayerStrokeDiff(before, afterSym), null);
assert.notEqual(sandbox.inkLayerStrokeDiff(before, afterSnapFree), null);
assert.equal(sandbox.inkLayerStrokeDiff(before, { ...before, strokes: [normalized] }), null);

console.log('OK ink sym + snapFree normalize → `.tail` restore → hash → restore-diff');
