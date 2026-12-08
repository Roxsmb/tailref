'use strict';

/* P0-R1 regression: UI tolerance must reach the actual stroke, not remain a
   hard-coded fillTolerance:24 at construction time. No rendering behavior is
   weakened; existing pixel tests remain authoritative for visual output. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const core = read('src/renderer/core/27-ink-core.js');
const board = read('src/renderer/core/30-ink-tools.js');
const editor = read('src/renderer/core/36-ink-editor.js');
const brush = read('src/renderer/core/28-ink-brush.js');
const manifest = read('src/renderer/core/58-ink-tool-manifest.js');

/* Existing default remains 24; persisted values are clamped 0..255. */
assert.match(core, /fillTolerance:\s*Number\.isFinite\(seed\.fillTolerance\)\s*\?\s*seed\.fillTolerance\s*:\s*24/);
assert.match(core, /out\.fillTolerance\s*=\s*clamp\(Number\.isFinite\(Number\(out\.fillTolerance\)\)\s*\?\s*Number\(out\.fillTolerance\)\s*:\s*base\.fillTolerance,\s*0,\s*255\)/);
assert.match(core, /fillTolerance:\s*Number\.isFinite\(raw\.fillTolerance\)\s*\?\s*clamp\(raw\.fillTolerance,\s*0,\s*255\)\s*:\s*24/);

/* Board path. */
assert.doesNotMatch(board, /fillTolerance:\s*24,/);
assert.match(board, /const fillTolerance\s*=\s*clamp\(Number\.isFinite\(Number\(ink\.fillTolerance\)\)\s*\?\s*Number\(ink\.fillTolerance\)\s*:\s*24,\s*0,\s*255\)/);
assert.match(board, /\n\s*fillTolerance,\n/);

/* Drawing editor path. */
assert.doesNotMatch(editor, /fillTolerance:\s*24,/);
assert.match(editor, /fillTolerance:\s*clamp\(Number\.isFinite\(Number\(ink\.fillTolerance\)\)\s*\?\s*Number\(ink\.fillTolerance\)\s*:\s*24,\s*0,\s*255\)/);

/* Renderer still reads the stroke field. */
assert.match(brush, /inkFloodFillContext\(ctx,\s*point,\s*stroke\.color,\s*stroke\.opacity,\s*stroke\.fillTolerance,/);

/* User-facing control remains wired to the same key. */
assert.match(manifest, /key:\s*'fillTolerance',\s*label:\s*'Tolerance',\s*min:\s*0,\s*max:\s*255/);

console.log('OK ink fillTolerance UI → stroke → render wiring');
