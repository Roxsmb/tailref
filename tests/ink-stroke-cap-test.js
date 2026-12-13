'use strict';

/* Regression: reaching the layer stroke budget must never discard canonical
 * source strokes. The guard runs before a new stroke; mask editing is exempt. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const core = read('src/renderer/core/27-ink-core.js');
const board = read('src/renderer/core/30-ink-tools.js');
const editor = read('src/renderer/core/36-ink-editor.js');

const start = core.indexOf('const INK_LAYER_STROKE_LIMIT');
const end = core.indexOf('\nfunction inkNormalizeLayer', start);
assert.ok(start >= 0 && end > start, 'stroke-cap helper section exists');

const context = {
  ink: { maskEditId: null },
  inkState: () => context.ink,
  window: { __t: value => value },
  notices: [],
  showProjectNotice: (message, duration) => context.notices.push({ message, duration }),
};
vm.createContext(context);
vm.runInContext(core.slice(start, end), context, { filename: 'ink-stroke-cap-section.js' });

const layerWith = count => ({
  id: 'full', kind: 'global', mask: null,
  strokes: Array.from({ length: count }, (_, index) => ({ id: `stroke-${index}` })),
});
const capacity = context.inkLayerStrokeCapacityAvailable;
assert.equal(context.INK_LAYER_STROKE_LIMIT, undefined, 'const stays scoped to the evaluated script');
assert.equal(capacity(layerWith(4999)), true, '4,999 strokes can accept one more');
assert.equal(capacity(layerWith(5000)), false, '5,000 strokes blocks a new source stroke');
assert.equal(capacity(layerWith(5001)), false, 'legacy overflow is preserved and blocked');
assert.equal(capacity(null), true, 'layer-resolution errors keep their existing path');

const maskLayer = { ...layerWith(5000), kind: 'attached', mask: { src: 'data:image/png;base64,AA==' } };
context.ink.maskEditId = maskLayer.id;
assert.equal(capacity(maskLayer), true, 'mask raster editing is exempt');
context.ink.maskEditId = 'different-layer';
assert.equal(capacity(maskLayer), false, 'ordinary layer painting remains blocked');
context.inkShowLayerStrokeLimitNotice();
assert.equal(context.notices.length, 1);
assert.match(context.notices[0].message, /5,000-stroke limit/);
assert.ok(context.notices[0].duration >= 4000, 'the warning is readable');

/* Both commit paths keep every canonical record; neither may silently trim. */
assert.doesNotMatch(board, /layer\.strokes\.splice\(/);
assert.doesNotMatch(editor, /layer\.strokes\.splice\(/);
assert.match(board, /function inkBeginFreehand[\s\S]*?if \(!inkLayerStrokeCapacityAvailable\(layer\)\) return false;/);
assert.match(editor, /if \(!inkLayerStrokeCapacityAvailable\(layer\)\) \{\s+inkShowLayerStrokeLimitNotice\(\);\s+return false;/);
assert.match(board, /const rejectedLayer = inkResolveDrawLayer\(world\);/);
assert.match(board, /if \(!inkLayerStrokeCapacityAvailable\(rejectedLayer\)\) inkShowLayerStrokeLimitNotice\(\);/);

const key = 'This layer has reached the 5,000-stroke limit. Create a new layer to continue. No existing strokes were removed.';
const localeDir = path.join(root, 'locales');
for (const file of fs.readdirSync(localeDir).filter(name => name.endsWith('.json') && name !== 'en.json')) {
  const dict = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
  assert.equal(typeof dict[key], 'string', `${file} contains the warning`);
  assert.ok(dict[key].trim(), `${file} warning is not empty`);
}

console.log('OK ink stroke cap: no source loss · board + editor guards · mask exception · 9 locales');
