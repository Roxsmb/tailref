/* TailRef · tek profesyonel icon system (vendored Lucide + local brand marks).
   24px grid, 16px rendered icons, currentColor, 1.5 stroke, no emoji/Unicode controls. */
'use strict';

/* Single icon source: `src/renderer/vendor/lucide/tailref-sprite.svg`. */
const TAILREF_ICON_SPRITE = 'vendor/lucide/tailref-sprite.svg';
const TAILREF_ICON_NAMES = Object.freeze([
  'close', 'undo', 'redo', 'reset', 'reset-joint', 'presentation',
  'fullscreen', 'maximize', 'restore', 'move', 'rotate', 'scale', 'focus',
  'capture', 'save', 'export', 'import', 'rig', 'controls', 'mirror-left',
  'mirror-right', 'swap', 'weight', 'local', 'world', 'snap', 'normalize',
  'fine', 'coarse', 'help'
]);

const TAILREF_ICON_SVG_NS = 'http://www.w3.org/2000/svg';

function normalizeIconName(name) {
  return String(name || '').replace(/^icon-/, '');
}

function createIcon(name, { className = 'toolIcon tailrefIcon' } = {}) {
  const svg = document.createElementNS(TAILREF_ICON_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add(...String(className).split(/\s+/).filter(Boolean));
  const use = document.createElementNS(TAILREF_ICON_SVG_NS, 'use');
  const normalized = normalizeIconName(name).replace(/^pose/, '');
  use.setAttribute('href', `${TAILREF_ICON_SPRITE}#icon-${normalized}`);
  svg.append(use);
  return svg;
}

function setButtonText(button, label) {
  if (!button) return;
  let icon = button.querySelector('svg.toolIcon, svg.tailrefIcon');
  if (!icon && button.dataset?.icon) icon = createIcon(button.dataset.icon);
  const text = String(label ?? '');
  button.replaceChildren(...(icon ? [icon] : []), document.createTextNode(text));
  if (button.hasAttribute('aria-label')) button.setAttribute('aria-label', text);
}

function ensureIconButton(button, name) {
  if (!button || !name || button.querySelector('svg.toolIcon, svg.tailrefIcon')) return;
  button.prepend(createIcon(name));
  if (!button.getAttribute('aria-label') && !button.textContent.trim()) {
    button.setAttribute('aria-label', name);
  }
}

function normalizeIcons(root = document) {
  root.querySelectorAll?.('[data-icon]').forEach(element => {
    if (element.matches('button') || element.matches('a')) ensureIconButton(element, element.dataset.icon);
    else if (!element.querySelector('svg')) element.prepend(createIcon(element.dataset.icon, { className: 'tailrefIcon' }));
  });
  root.querySelectorAll?.('svg:has(> use[href*="tailref-sprite.svg"]), svg:has(> use[href^="#icon-"])').forEach(svg => {
    if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 24 24');
    if (!svg.hasAttribute('aria-hidden')) svg.setAttribute('aria-hidden', 'true');
    if (!svg.hasAttribute('focusable')) svg.setAttribute('focusable', 'false');
  });
}

window.TailRefIcons = Object.freeze({
  createIcon,
  setButtonText,
  ensureIconButton,
  normalizeIcons,
  names: TAILREF_ICON_NAMES,
});

/* Mevcut toolbar API korunur; yeni iconlar inline HTML istemez. */
function enhanceIconButton(button, icon) { ensureIconButton(button, icon); }

document.addEventListener('DOMContentLoaded', () => normalizeIcons(document));
