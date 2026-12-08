'use strict';

/* P0-R6 regression: WebGL2 context loss must not leave stale GPU objects.
   A restored context rebuilds shader/program/buffer/caches and invalidates
   preview; source strokes and Canvas2D commit remain authoritative. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/renderer/core/40-ink-dab-gl.js'), 'utf8');

let lost = false;
const createdCanvases = [];

function makeGl(canvas) {
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    MAX_TEXTURE_SIZE: 0x0d33,
    canvas,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    getAttribLocation: (_prog, name) => name === 'aPos' ? 0 : 1,
    getUniformLocation: () => ({}),
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    getParameter: which => which === gl.MAX_TEXTURE_SIZE ? 4096 : 0,
    createTexture: () => ({}),
    deleteTexture: () => {},
    createFramebuffer: () => ({}),
    deleteFramebuffer: () => {},
    isContextLost: () => lost,
  };
  return gl;
}

function makeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    listeners: {},
    addEventListener(type, callback) { this.listeners[type] = callback; },
    getContext(_type, _attrs) { return this.gl; },
  };
  canvas.gl = makeGl(canvas);
  createdCanvases.push(canvas);
  return canvas;
}

let invalidateCount = 0;
const sandbox = {
  console,
  document: { createElement: () => makeCanvas() },
  window: {},
  performance: { now: () => 0 },
  requestAnimationFrame: () => 1,
  WebGL2RenderingContext: function () {},
  clamp: (value, min, max) => Math.max(min, Math.min(max, value)),
  inkEditorInvalidate: () => { invalidateCount++; },
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

const api = sandbox.window.__inkGl;
assert.equal(api.supported(), true, 'fake WebGL2 setup succeeds');
assert.equal(createdCanvases.length, 1);
const firstCanvas = createdCanvases[0];
assert.equal(typeof firstCanvas.listeners.webglcontextlost, 'function');
assert.equal(typeof firstCanvas.listeners.webglcontextrestored, 'function', 'webglcontextrestored listener registered');

/* Context loss: CPU/fallback state; no stale GPU objects claimed. */
let prevented = false;
lost = true;
firstCanvas.listeners.webglcontextlost({ preventDefault: () => { prevented = true; } });
assert.equal(prevented, true, 'preventDefault retained so restoration can occur');
assert.equal(api.stats().supported, false);
const lossState = vm.runInContext(`JSON.stringify({
  ok: inkDabGl.ok,
  accTex: inkDabGl.accTex,
  fbo: inkDabGl.fbo,
  baseTex: inkDabGl.baseTex,
  textures: inkDabGl.textures.size,
  texCount: inkDabGl.texCount
})`, sandbox);
assert.deepEqual(JSON.parse(lossState), { ok: false, accTex: null, fbo: null, baseTex: null, textures: 0, texCount: 0 });

/* Restoration: rebuild on a fresh canvas/context, not retain lost handles. */
lost = false;
firstCanvas.listeners.webglcontextrestored();
assert.equal(createdCanvases.length, 2, 'fresh canvas/context rebuild');
assert.equal(api.stats().supported, true);
const restoredState = JSON.parse(vm.runInContext(`JSON.stringify({
  ok: inkDabGl.ok,
  tried: inkDabGl.tried,
  disabled: inkDabGl.disabled,
  hasProgram: !!inkDabGl.prog,
  hasBuffer: !!inkDabGl.buf,
  accTex: inkDabGl.accTex,
  fbo: inkDabGl.fbo,
  baseTex: inkDabGl.baseTex,
  textures: inkDabGl.textures.size,
  texCount: inkDabGl.texCount,
  blend: inkDabGl.blend,
  drawn: inkDabGl.drawn,
  maxTex: inkDabGl.maxTex
})`, sandbox));
assert.equal(restoredState.ok, true);
assert.equal(restoredState.tried, true);
assert.equal(restoredState.disabled, false);
assert.equal(restoredState.hasProgram, true);
assert.equal(restoredState.hasBuffer, true);
assert.equal(restoredState.accTex, null, 'accTex rebuilt on next begin');
assert.equal(restoredState.fbo, null, 'FBO rebuilt on next begin');
assert.equal(restoredState.baseTex, null, 'base texture reloaded from source on next begin');
assert.equal(restoredState.textures, 0);
assert.equal(restoredState.texCount, 0);
assert.equal(restoredState.blend, 0);
assert.equal(restoredState.drawn, 0);
assert.equal(restoredState.maxTex, 4096);
assert.equal(invalidateCount, 1, 'preview invalidated after restoration');
assert.equal(typeof createdCanvases[1].listeners.webglcontextlost, 'function');
assert.equal(typeof createdCanvases[1].listeners.webglcontextrestored, 'function');
assert.equal(vm.runInContext('inkDabGl.canvas', sandbox), createdCanvases[1]);
assert.equal(vm.runInContext('inkDabGl.gl', sandbox), createdCanvases[1].gl);

console.log('OK ink WebGL2 context restored: rebuild shaders/buffers/caches; CPU/source fallback preserved');
