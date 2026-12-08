# TailRef · Icon System

Primary icon family: **Lucide** (static icons, version **1.88.0**, ISC).

All application controls use one generated local sprite:
`src/renderer/vendor/lucide/tailref-sprite.svg`.

Brand glyphs for **Pinterest** and **ArtStation** remain separate brand artwork.

## Why this exists

TailRef previously mixed several ad-hoc inline SVG sets, Unicode glyphs,
emoji-like characters and per-region icon sizes. Those are migration debt, not
brand identity. This document defines the single rule the interface follows.

## Rules

- One icon source: `<use href="vendor/lucide/tailref-sprite.svg#icon-...">`.
- One grid: `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `focusable="false"`, `aria-hidden="true"`.
- One stroke weight: `--ui-icon-stroke: 1.5`.
- One icon size: `--ui-icon-size: 16px`; hit-target size is independent.
- No emoji, no Unicode symbols, no second inline path family for UI controls.
- Interactive icons keep a **24 px minimum** pointer target; primary actions use **32 px**.
- Focus is one tokenized ring: `--ui-focus-ring`.
- Pressed/active states change color or background; icons are not decoratively scaled or rotated.
- Ayrı pencere (`panel.html`) aynı `design-system.css` icon katmanını yükler.

## Sprite generation

The sprite is generated from `lucide-static` icons. TailRef maps old TailRef
icon names to Lucide names, keeps `icon-*` ids, and includes only the icons the
app uses. The generated sprite is committed so the renderer has no runtime npm
dependency.

Do not hand-edit `src/renderer/app.js`; rebuild it with `node scripts/build-app.js`.

## Adding a new icon

1. Pick the official Lucide icon; do not invent a new control icon.
2. Add its Lucide name to the TailRef sprite alias map.
3. Regenerate the sprite using the TailRef icon mapping.
4. Reference it with `<use href="vendor/lucide/tailref-sprite.svg#icon-<name>">`.
5. Keep the button’s accessible name; icon-only buttons require `aria-label`.
6. Use `window.TailRefIcons.createIcon('<name>')` for dynamically created
   interfaces.

## Semantic consistency examples

| Meaning | Icon id |
|---|---|
| Close | `icon-close` |
| Add | `icon-plus` |
| Remove | `icon-trash` |
| Reset | `icon-reset` |
| Settings | `icon-settings` |
| Panels | `icon-panels` |
| Search/zoom | `icon-zoom` |
| Save | `icon-save` |
| Export | `icon-export` |
| Import | `icon-import` |
| Undo | `icon-undo` |
| Redo | `icon-redo` |
| Visibility on | `icon-ink-eye` |
| Visibility off | `icon-ink-eye-off` |
| Flip horizontal | `icon-flip-horizontal` |
| Flip vertical | `icon-flip-vertical` |
| Smudge | `icon-hand` (conventional hand; no exact Lucide smudge glyph, never `spray-can`) |
| Pan | `icon-move` (canvas move, never the same icon as smudge) |
| Gradient | `icon-blend` (blend ramp, distinct from smudge) |

The old Pinterest/ArtStation brand marks stay separated as service identity.