# TailRef Çizim / Krita Kıyaslaması ve Profesyonelleştirme Taraması

> Tarih: 2026-12-06  
> Kaynak: `src/renderer`, `src/main`, `native/inkcore`, `docs`, `tests`, `package.json`, repo raporları  
> Durum: **Kod taraması**; bu dosya özellik sözü veya kapı başarısı iddiası değildir.

## Kapsam ve dürüstlük

Bu tarama çizim motoru, kabuk, fırçalar, katmanlar, seçim, dönüşüm, undo, performans, format, panel ve klavye kısayollarını kodda arar. **Görsel test, piksel-uyumlu Krita benchmark’ı, Electron/Windows runtime testi, GPU ölçümü veya performans re-benchmark yapılmadı.**

- Bulgular **implementasyon kanıtı**, “kodda görünür” veya **risk** olarak sunulur; her şeyin bozuk olduğu iddia edilmez.
- `docs`, `docs/INK_STATUS.md`, `docs/BUGS.md` ve yerel iç denetim notlarındaki ölçümler **projenin kendi kayıtlarıdır**; burada tekrar ölçülmedi.
- `src/renderer/app.js` üretilmiş bundle’dır; kaynak `src/renderer/core/`, `src/renderer/canvas/draw-v5.js`, build `node scripts/build-app.js`.
- Known-red testleri, visual gap’leri, native limitleri ve doc drift’i gizleme. **`hiçbir şey bozulmadı` iddiası yok.**

## Kısa hüküm

TailRef çizim kısmı **olgun, özgün, vektör + raster hibrit bir çizim çekirdeğidir**. Basit inking, referans üstüne çizim, global katman, mask/blend, `.abr` kullanımı ve `.tail` proje entegrasyonu için iyi durumdadır.

**Krita replacement’ı değildir.** Krita ile tek sayıyla “ne kadar iyi” kıyası yapmak yanıltıcıdır. Kalitatif tablo:

| Alan | TailRef | Krita kıyası |
|---|---|---|
| Raster çizim | iyi; karolu Canvas2D + cache | Krita daha olgun |
| Vektör vuruş kaynağı | çok güçlü; vuruş + cache | Krita vector + raster ayrımı daha olgun |
| Fırça | 103 native + custom + `.abr` + dynamics | Krita `.kpp` ekosistemi ve geniş parametre uyumu daha derin |
| `.abr` | v1/v2 + v6/v7/v9/v10 okuma; v6.2 yazma | unknown field reporting eksik |
| Stabilizer | One-Euro + Catmull-Rom + pressure | Krita da güçlü |
| Pressure/tilt | pressure + tilt + speed + curve | `twist`, `altitudeAzimuth`, barrel rotation eksik |
| Simetri | 6 mod + mirror/radial; kalıcı riskler | daha esnek kapsamlı simetri |
| Katman | attached/global/group + mask + blend | per-layer transform + nested groups eksik |
| Seçim | vector + marquee + lasso | magic wand + pixel selection + selection mask eksik |
| Dönüşüm | stroke-level + numeric | per-layer + flip + skew/perspective eksik |
| Text | board text element | vector text ink layer eksik |
| Renk | sRGB + OKLab/OKLCH + wide-gamut prep | ICC/HDR daha derin |
| Format | `.tail`, `.abr`, PNG/JPEG/WebP/AVIF/BMP/ICO/PDF | `.kra`, `.ora`, `.psd`, `.clip`, SVG vektör ithalatı eksik |
| Native performans | JS/worker/WebGL2 + optional C++ N-API | native raster daha olgun |
| Erişilebilirlik | kısmi ARIA + klavye + reduced motion | canvas erişilebilir değil; kapsamlı karşılaştırma yok |
| Uygulama | referans board + çizim + panel + `.tail` | Krita tam raster istasyonu |

**Ana eksik, “fırça yok” veya “katman yok” değil:** Krita’nın olgun piksel seçimi, magic wand/selection mask, per-layer/non-destructive dönüşüm, nested groups, daha geniş format uyumu, daha güçlü renk/native pipeline ve kapsamlı accessibility seviyesi.

## Mimari

### Çizim modu

- `src/renderer/core/39-mode.js`: `mode-reference` ↔ `mode-draw`.
- `modeEnterDraw(itemId)` / `modeExitDraw`.
- Çizim modu seçili tek görsel üzerinde modal editör; seçim yoksa `newCanvasOpen` → `newCanvasCreate`.
- Yeni canvas 16–8192 px, ≤50 MP.
- Tahta legacy path kodda duruyor; test hook `window.__TailRef_INK_LEGACY_TEST__`.
- Kapanışta önceki araç geri yüklenir; Esc kademeli kapatır.

### draw-v5 kabuğu

`src/renderer/canvas/draw-v5.js` açıkça **arayüz katmanıdır**; çizim motorunu düzenlemez.  
Paneller: `v5ReferencePanel`, `v5ColorPanel`, `v5LayersPanel`, `v5BrushPanel`.  
Kalıcı panel state, sıralama, katlama, dock/floating, responsive, detached panel, `window.tailrefV5Panels`, `window.tailrefV5RefRect`, `window.tailrefV5Settings`.

### Ink core

`src/renderer/core/27-ink-core.js`, `INK_VERSION=1`.  
**Kaynak-gerçeklik `stroke`; tuval/karo yalnız önbellek.** Defensive normalize + legacy migration.

#### Katman türleri

- `attached`: görsel-bağlı, normalize 0..1, görselle taşınır; `ownerId`, `parentId`.
- `global`: dünya koordinatı, `plane below/above`, 512 birim karo; infinite board.
- `group/folder`: pikselsiz grup; no nested groups.

#### Ortak katman alanları

`id`, `name`, `kind`, `ownerId`, `parentId`, `visible`, `locked`, `alphaLock`, `clip`, `opacity`, `blend`, `baked`, `mask`, `plane`, `pxW`, `pxH`, `strokes`.  
**16 blend mode**. Mask = alpha mask; `clip` Porter-Duff; `alphaLock`; `locked`.

#### Stroke şeması

`id`, `kind`: `stroke|shape|fill|smudge|liquify|gradient`, `tool`, `shape`, `color`, `size`, `opacity`, `hardness`, `spacing`, `speedSize`, `flow`, `flowJitter`, `fillTolerance`, `taperStart/End`, `brushId`, `scatter`, `closed`, `lockAlpha`, `sym`, `snapFree`, `stops`, `points`.  
Nokta: `x`, `y`, `p`, `s`, `t`, `a`, `br`, `k`, `shiftLock`.  
Boyut **1–400**; nokta/vuruş sınırları §R9; `.tail` koruma sınırları ayrı.

### Render hattı

- Canvas2D sRGB; OKLab/OKLCH; lineer premultiplied karışım; wide-gamut koruma; sRGB çıktı.
- Kirli bölge + rAF; regional rebuild; dirty rect; rebuild/dirty.
- Tek kompozisyon planı: **ekran == editör == dışa aktarım == worker**.
- Karo: 512/256, culling, canon 256 + LUT + Float32 premultiplied, LRU, budgeted convergence.
- Stamp cache; tinted tip; path fast path.
- CPU artımlı preview; **WebGL2 canlı önizleme**; CPU fallback; `webglcontextlost`.
- FX zinciri yalnız attached; deterministik render; ekran==export.
- `sceneChip`, `frameChip`, `tvBakeLeft`, frame dropping, render/edit budgets.

## Güçlü yönler

1. Kaynak vuruş + yeniden üretilebilir raster.
2. 13 araç.
3. 103 prosedürel native fırça.
4. Custom tip + PNG tip + `.abr`.
5. One-Euro stabilizer; speed/pressure/tilt; palm rejection; coalesced events; pen eraser.
6. Real eraser; alpha lock; clip; masks; 16 blend.
7. attached/global/group katmanlar; previews; lock/hide; merge/flatten; store events.
8. Multi-layer marquee/lasso; `new/add/sub/intersect`; stroke-level transform; numeric HUD.
9. Hybrid undo/redo + region pixel + full snapshot + restore-diff; memory caps; history.
10. Worker raster; WebGL2; optional C++ N-API inkcore; CPU fallback.
11. FX; symmetry; hold-to-shape; 45° lock; 15° rotate; snap systems.
12. `.tail`, `.abr`, atomic write, backups, recovery, project persistence; format protection.
13. PNG/JPEG/WebP/AVIF/BMP/ICO/PDF; `.tail`; `.abr`.
14. Detached panels; stable IDs; safe IPC bridge.
15. Central keymap; known-red preserved; wide test suite; perf diagnostics.

---

# P0 — Doğruluk / kalıcılık / render parite riskleri

## P0-R1 · Fill Tolerance UI → stroke → render (düzeltildi)

**Durum:** **P0-R1 dikey dilimi uygulandı; full visual/known-red durumu korunur.**

- Manifest `fillTolerance` yazar.
- `inkNormalizeStroke` ve render `stroke.fillTolerance` okur.
- `inkCreateState` varsayılan **`fillTolerance:24`**; `inkNormalizeState` değeri `0..255` clamp eder; **varsayılan değişmedi**.
- `draw-v5` UI aynı `ink.fillTolerance` anahtarını yazar.
- **Board path** `src/renderer/core/30-ink-tools.js` artık sabit `24` kullanmaz; `ink.fillTolerance` stroke’a geçer.
- **Drawing editor path** `src/renderer/core/36-ink-editor.js` artık sabit `24` kullanmaz; `ink.fillTolerance` stroke’a geçer.
- Render `inkFloodFillContext(... stroke.fillTolerance ...)`.
- Regresyon testi: `tests/ink-fill-tolerance-test.js`.
- `node scripts/build-app.js`; `node scripts/build-app.js --check`.
- `node tests/ink-fill-tolerance-test.js`: **geçti**.
- `node tests/ink-smoke.js`: fill testleri geçti; **korunan known-red `PNG dışa aktarımı global çizimi birleştirdi → 620×78 · 0px`, 234/235**.
- `npm test`: geçti. Security/UI/pose matrix ayrı kontroller korunur. **Görsel test ayrıca gerekir.**

**Kaynak:** `src/renderer/core/58-ink-tool-manifest.js`, `src/renderer/canvas/draw-v5.js`, `src/renderer/core/36-ink-editor.js`, `src/renderer/core/30-ink-tools.js`, `src/renderer/core/28-ink-brush.js`, `src/renderer/core/27-ink-core.js`, `tests/ink-fill-tolerance-test.js`, `tests/ink-smoke.js`.

## P0-R2 · Board transform nokta alan kaybı (düzeltildi)

**Durum:** **P0-R2 dikey dilimi uygulandı; full visual/known-red korunur.**

- `inkApplyTransformFrame` artık `{x,y,p}` ile yeniden kurmaz.
- `inkApplyNumericTransform` aynı.
- `{ ...p, x: local.x, y: local.y }`; yalnız x/y değişir.
- `p`, `s`, `t`, `a`, `br`, `k`, `shiftLock`, bilinmeyen metadata korunur.
- `if (!world)` fallback `{...p}` korunur.
- Editör in-place koruması korunur.
- **P0-R3 `sym`/`snapFree`** korunur.
- Regresyon testi: `tests/ink-transform-point-preservation-test.js`.
- `node scripts/build-app.js`; `node scripts/build-app.js --check`.
- Pure test **geçti**; `npm test`, security **41/41**, UI **9/9**, Pose3D **58/58**.
- **`node tests/ink-smoke.js` known-red 234/235** `PNG dışa aktarımı global çizimi birleştirdi → 620×78 · 0px`; gizlenmedi.
- **Görsel/piksel parite testi ayrıca gerekir.**

**Kaynak:** `src/renderer/core/30-ink-tools.js`, `src/renderer/core/36-ink-editor.js`, `tests/ink-transform-point-preservation-test.js`.

## P0-R3 · `sym` + `snapFree` kalıcılık (düzeltildi)

**Durum:** **P0-R3 dikey dilimi uygulandı; known-red/full visual korunur.**

- `inkNormalizeStroke` artık `sym` ve `snapFree` düşürmez.
- `sym` whitelist: `off`, `mirrorX`, `mirrorY`, `mirrorXY`, `radial4`, `radial8`; **kirli değer `off`**.
- `snapFree` kaynak `1`/`0` olarak korunur.
- `.tail`, `inkNormalizeState`, undo/redo restore, rebuild, restore-diff için aynı normalize.
- `inkHashStroke` artık `sym` + `snapFree` içerir.
- `inkLayerStrokeDiff` bu alanlarda değişiklikte raster kirleme.
- `inkSymmetryStrokeClones` render-time klonlarda `sym` temizliği korunur.
- **P0-R4 worker simetri paritesi düzeltildi; simetrili vuruş senkron kanonik yola.**
- Regresyon testi: `tests/ink-sym-snapfree-persistence-test.js`.
- `node scripts/build-app.js`; `node scripts/build-app.js --check`.
- `node tests/ink-sym-snapfree-persistence-test.js`: **geçti**.
- Pure `node tests/shape-snap-check.js`: **95/95**.
- Linux geçici kopya ile `tests/symmetry-test.js`: **16/16**; orijinal test **Windows `electron.exe` sabit**, Linux spawn için temp kopya kullanıldı; test dosyası değiştirilmedi.
- `npm test`: geçti. **`node tests/ink-smoke.js` known-red `PNG dışa aktarımı global çizimi birleştirdi → 0px`, 234/235; örnek boyut kararlı değil, gizlenmedi.**
- **Görsel `.tail` reload + worker full pixel test ayrıca gerekir.**

**Kaynak:** `src/renderer/core/27-ink-core.js`, `src/renderer/core/02-state-db.js`, `src/renderer/core/04-persistence-view.js`, `src/renderer/core/29-ink-render.js`, `src/renderer/core/34-ink-undo.js`, `src/renderer/core/28-ink-brush.js`, `tests/ink-sym-snapfree-persistence-test.js`, `tests/shape-snap-check.js`, `tests/symmetry-test.js`.

## P0-R4 · Worker simetri paritesi (düzeltildi)

**Durum:** **P0-R4 dikey dilimi uygulandı; known-red/full visual korunur.**

- `inkWorkerRegionRebuildJob` simetri reject ediyor.
- Commit `useWorker` artık `stroke.sym && stroke.sym !== 'off'` kontrolü yapar.
- **Simetrili vuruş worker'a gönderilmez**; `inkPaintStrokeSync` canonical `inkDrawStrokeOnContext` kullanılır.
- `inkSymmetryStrokeClones` kanonik açılım; `sym` + `snapFree` korunur.
- Worker zinciri varsa `busy`, simetrili vuruş chain sırasında senkron uygulanır.
- **No silent partial mirror/radial output.**
- Regresyon testi `tests/ink-worker-symmetry-parity-test.js`.
- `symmetric + >2400-dab + offload`; `inkWorkerJob` çağrılmaz; sync bir kez.
- `INK_WORKER_MIN_DABS=2400` korunur.
- `node scripts/build-app.js`; `node scripts/build-app.js --check`.
- Pure test **geçti**.
- `symmetry-test` Linux temp **16/16**; orijinal Windows sabit **değiştirilmedi**.
- `undo-worker-region-check` Linux temp **tamam; 0px**; non-symmetric worker path korunur.
- `npm test`, security **41/41**, UI **9/9**, Pose3D **58/58**.
- `node tests/ink-smoke.js` known-red **234/235** `PNG...0px`; gizlenmedi.
- **Full worker pixel + B1 sceneChip + dual visual test ayrıca gerekir.**
- **P0-R5** native C++ `dabList` kapalı **ayrı**; **C++ dabList bağlı değil**; `nativeSlicing=false`; **worker JS el yazımı kopya**; **tek emitter** henüz hayır. Bu P0-R4 worker sym rejection ile kapatıldı, native optimizasyonu açılmadı.

**Kaynak:** `src/renderer/core/35-ink-worker.js`, `src/renderer/core/28-ink-brush.js`, `src/renderer/workers/ink-worker.js`, `tests/ink-worker-symmetry-parity-test.js`, `tests/symmetry-test.js`, `tests/undo-worker-region-check.js`, `docs/BUGS.md`, `docs/INK_STATUS.md`.

## P0-R5 · Native C++ kapalı / bağlı değil

- `nativeSlicing=false`.
- `tileSlice` C++ + IPC var, kapalı.
- `dabList` IPC var, `dabRecs=null`, renderer caller yok.
- `inkEngineDabsRequest` caller yok.
- `inkcore.node` checkout’ta yok; optional build + JS fallback.
- Commit Canvas2D JS.  
**Not:** Eksiklik doğruluk için zorunlu değil, performans fırsatı. `native`, `.abr`, optional inkcore karıştırılmamalı. C++ raster default production kazancı iddia edilmez.  
**Kaynak:** `native/inkcore`, `src/main/ink-engine-host.js`, `src/preload/preload.js`, `src/renderer/core/34-ink-undo.js`, `src/renderer/core/35-ink-worker.js`, `src/renderer/core/52-native-brush-library.js`, `docs/INK_STATUS.md`.

## P0-R6 · GPU context restore (düzeltildi)

**Durum:** **P0-R6 dikey dilimi uygulandı; gerçek GPU/full visual known-red korunur.**

- `webglcontextlost` `preventDefault`, `ok=false`, stale GPU state clear + CPU/source fallback korunur.
- `webglcontextrestored` listener eklendi.
- `inkDabGlRestore`.
- Lost `gl`, `prog`, `buf`, `loc`, `accTex`, `fbo`, `baseTex`, `textures`, `texCount`, blend/drawn/view/maxTex state reset.
- `inkDabGlSetup` yeniden shader/program/buffer kurar; fresh canvas/context.
- `accTex`, `fbo`, `baseTex` sonraki `inkDabGlBegin` ile source canvas'tan yeniden kurulur.
- texture cache empty; textures source images'ten reupload.
- `inkEditorInvalidate`.
- **Source strokes** kaynak-gerçeklik; **commit Canvas2D** korunur.
- `s.disabled` preserve.
- Regresyon testi `tests/ink-gl-context-restore-test.js`.
- `node scripts/build-app.js`; `node scripts/build-app.js --check`.
- Pure fake-WebGL test **geçti**; `npm test`, security **41/41**, UI **9/9**, Pose3D **58/58**.
- `node tests/ink-smoke.js` known-red **234/235**; `PNG...0px`; gizlenmedi.
- **Gerçek GPU context-loss + pixel recovery test ayrıca gerekir.**

**Kaynak:** `src/renderer/core/40-ink-dab-gl.js`, `src/renderer/core/36-ink-editor.js`, `tests/ink-gl-context-restore-test.js`, `docs/BUGS.md`.

---

# P1 — Profesyonel çizim özellikleri / format

## Seçim eksikleri

- **Magic wand yok**; roadmap known gap.
- Pixel selection yok.
- Selection mask ayrı değil.
- Selection invert/grow/shrink/feather/save/load yok.
- Selection-to-layer-mask yok.
- **Seçili vuruş kopyalama/yapıştırma/duplicate yok.**
- Katman duplicate ayrı selection duplicate değil.
- Board ve editör seçim kapsamı farklı.

### Çok katmanlı seçim tutarsızlığı

Çizim modu çok katmanlı tarama + çok katmanlı gizmo, ama `Delete` yalnız aktif katman; bounds aktif katman; numeric aktif katman; gizmo aktif katman; board zaten aktif katman.  
**Çözüm:** katman başına grup + tutarlı bounds + silme/dönüştürme.

## Katman dönüşümü eksik

- Transform vuruşlara; katman matrisi yok.
- `docs/FEATURES.md` per-layer transform diyor, kodda karşılığı yok.
- `attached` görselin dönüşümünü izler; ink layer kendi matrisi değildir.
- `clamp(0.02,40)`, **no flip**.
- **No skew/perspective.**
- **No nested groups.**
- **No per-point transform.**

## Shift kısıtları eksik

- Freehand 45° lock var; rotate 15° var.
- **Shift kare/daire kısıtı yok.**
- **Shift aspect-ratio lock yok.**
- **Shift center anchor yok.**
- Board köşe oran notu ile editör gerçeği farklı; docs testleriyle hizalanmalı.

## Text

- `text` tahta metin öğesi.
- **Ink katmanına vektör metin vuruşu yok.**

## 5000 vuruş/katman

- `strokes.splice(0, len-5000)`.
- En eski kayıt düşer; raster kalabilir ama rebuild/undo/sym sonrası koruma ayrı test.
- Kullanıcıya **sessiz düşürme kötüdür**; rasterize/compact + uyarı workflow.

## P2 · Accessibility

- canvas `aria-hidden=true`.
- keyboard drawing yok.
- screen-reader stroke model yok.
- arrow-key selection nudge yok.
- F2 rezerv yorumu; keymap karşılığı yok.
- undo aria-live yok.
- kısmi ARIA; kapsamlı a11y test yok.
- reduced-motion var; kısmi.

## P3 · Format/ekosistem

- `.kra`, `.ora`, `.psd`, `.clip`, `.pdn`, `.kpp`, SVG vector import yok.
- PSD/SVG ink export yok.
- `.abr` unknown field report yok; known fields roundtrip genişletilebilir.
- `.tail` schema migration testleri; R3 `sym` kritik.
- `.tail ink.brushes` + independent native library çift kaynak olasılığı test edilmeli.
- `.tail`, `.abr`, Krita formatı silent-compatible sayma.

---

# P4 · Doc drift / test karışıklığı

- Şekil sayısı kodda **8**, bazı docs 4.
- Shape snap hold kod **550ms + 220ms quiet**, bazı docs **2s**.
- `test:ink` path karışıklığı.
- `scripts/...` vs `tests/...`.
- `nativeSlicing`, native dabList, kapı sayısı doc eski.
- Per-layer transform doc drift.
- `electron.exe` Windows hedefli.
- sayısal test kayıtları re-benchmark değildir.
- `app.js` üretilmiş; `node scripts/build-app.js`, `node scripts/build-app.js --check`.
- `npm run gates`, `npm run gates:full`, drawing-focused tests, pixel/visual test ayrı.

---

# Nasıl daha profesyonel hale getirilir?

## Faz 0 · Kanıtlanmış P0

1. R1 Fill Tolerance bağlanır. **Düzeltildi; regresyon testi `tests/ink-fill-tolerance-test.js`.**
2. R2 transform alanları korunur. **Düzeltildi; `tests/ink-transform-point-preservation-test.js`.**
3. R3 `sym` + `snapFree`. **Düzeltildi; `tests/ink-sym-snapfree-persistence-test.js`.**
4. R4 worker symmetry parity. **Düzeltildi; `tests/ink-worker-symmetry-parity-test.js`.**
5. R6 GPU restore. **Düzeltildi; `tests/ink-gl-context-restore-test.js`.**
6. Çok katmanlı seçim tek kural.
7. 5000 cap silent removal kaldırılır; rasterize/compact + warning.
8. Known-red + visual parity + full suite kapıları korunur.

## Faz 1 · Seçim + dönüşüm

1. Magic wand + tolerance + contiguous/global.
2. Selection mask + boolean ops.
3. invert/grow/shrink/feather.
4. selection-to-layer-mask.
5. stroke clipboard.
6. per-layer transform + non-destructive matrix.
7. flip + aspect + center + Shift/Ctrl kuralları.
8. skew/perspective/mesh warp.
9. nested groups.
10. kare/daire.
11. layer snapping + guides + rotate snap + custom angles.
12. keyboard nudge.

## Faz 2 · Fırça + renk

1. Pressure curve editor + hardware profile.
2. size/opacity/flow pressure mapping.
3. tilt azimuth + altitude + twist/barrel.
4. stylus calibration + palm test.
5. `.abr` ignored report + roundtrip.
6. `.kpp` değerlendir.
7. ICC + daha geniş renk/HDR.

## Faz 3 · Katman modeli

1. per-layer nondestructive filters/adjustment.
2. layer styles.
3. separate vector/raster.
4. vector text ink layer.
5. nested groups.
6. per-layer transform.
7. daha derin blend/compositing.
8. rasterize/compact.

## Faz 4 · Format

1. `.kra` / `.ora`.
2. `.psd`.
3. `.clip`.
4. SVG vector.
5. `.abr` known roundtrip + ignored.
6. `.tail` migration.

## Faz 5 · Accessibility

1. keyboard drawing.
2. accessible canvas summary.
3. keyboard transform/nudge.
4. aria-live undo.
5. selection/layer announcements.
6. focus.
7. reduced motion + high contrast.
8. automated + real screen-reader test.

## Faz 6 · Performans

1. büyük canvas + stroke stress.
2. GPU lost/restored.
3. memory budget.
4. C++ dabList caller + ölçüm.
5. `nativeSlicing` ölçülürse aç.
6. worker kopya → tek kaynak.
7. symmetry + dual + scene test.
8. Electron + Windows + GPU.
9. WASM/C++ önce profil.

---

# Hangisinden başlayalım? Öneri

**P0-R1 Fill Tolerance ile başla.**

**Durum:** **Uygulandı; `tests/ink-fill-tolerance-test.js`.** Görsel test ve known-red ayrı kalır.

Neden:

- En küçük **net kopukluk**.
- UI → stroke → render zinciri açıkça görünür.
- Görsel test öncesi non-görsel test kolay.
- Yeni Krita feature’ı eklemeden önce mevcut kullanıcı ayarını gerçek yapar.
- Regresyon riski düşük.

### İlk dikey dilim

1. `fillTolerance` ayarının UI’dan yazıldığını doğrula.
2. Test ekle: **tolerance düşük/yüksek → farklı piksel sonucu**.
3. Sabit `fillTolerance:24` yerine `ink.fillTolerance`.
4. Normalize + render testleri.
5. `node scripts/build-app.js`.
6. `node scripts/build-app.js --check`.
7. `npm test`.
8. `node tests/ink-smoke.js` veya ilgili fill test.
9. Görsel doğrulama ayrıca.
10. Known-red’i gizleme.

**Sonraki sıra:** **P0 kapalı; known-red PNG global export ayrı**, sonra **P1 çok katmanlı seçim**.  
Profesyonel feature eklemek için: **P1 magic wand + selection mask + stroke clipboard + per-layer transform**.

---

# Değiştirilmemeli invariantlar

- Vuruş vektörü kaynak; raster cache kaynak değil.
- Ekran == editör == worker == export.
- `.tail`, `.abr` formatları korunur.
- `app.js` üretilmiş.
- fill/smudge/liquify/gradient semantikleri korunur.
- mask/alphaLock/clip korunur.
- real eraser `destination-out`.
- CPU fallback.
- global undo/redo.
- safe format limits.
- security model: sandbox, `contextIsolation`, `webSecurity`, IPC guard, CSP.
- **No security flip.**
- **No test weakening.**
- No silent known-red hiding.
- No source-model change.
- No commit/push without explicit user confirmation.

---

# Known-red / unverified durum

Bu doc code scan’tir; full green iddia yok.

- Full `gates`, `gates:full` bu tarama için çalıştırılmadı.
- Pixel parity, all themes, hidden/empty/error, detached visual, packaged Windows/macOS smoke, native-compiled, GPU/user-data, memory leak, commercial a11y/security tam doğrulama eksik.
- `panel-window-test` known-red `eval zaman aşımı`.
- checkpoint `npm run test:ink` **234/235** known-red `PNG dışa aktarımı global çizimi birleştirdi → 620×78 · 0px`.
- `npm run test:pose3d`, `test:projects`, `test:commit`, `test:radial`, `test:desktop`, `test:export-dialog-test`, `test:macos-packaging-test`, `bench:ink`, `gates`, `gates:full` known-red alanları korunur.
- `native/inkcore` `inkcore.node` checkout’ta yok; **JS fallback**.
- `nativeSlicing=false`.
- `dabList` C++ bağlı değil.
- Bu dosyayı okumak known-red’i temizlemez.

---

# Anahtar dosya haritası

| Alan | Dosya |
|---|---|
| draw-v5 kabuğu | `src/renderer/canvas/draw-v5.js`, `src/renderer/draw-v5.css`, `src/renderer/core/48-shell.js`, `src/renderer/core/49-draw-proto.js`, `src/renderer/core/58-ink-tool-manifest.js`, `src/renderer/core/31-ink-ui.js`, `src/renderer/core/50-layer-stack.js` |
| Çizim modu | `src/renderer/core/39-mode.js`, `src/renderer/core/36-ink-editor.js`, `src/renderer/core/41-canvas-workspace.js`, `src/renderer/core/42-ink-workspace.js`, `src/renderer/core/43-ink-workspace-menu.js`, `src/renderer/core/44-ink-workspace-controls.js`, `src/renderer/core/51-ink-radial.js` |
| Ink core | `src/renderer/core/27-ink-core.js`, `src/renderer/core/02-state-db.js`, `src/renderer/core/04-persistence-view.js`, `src/renderer/core/03-geometry-snap.js`, `src/renderer/core/56-ink-color.js`, `src/renderer/core/57-ink-tile-canon.js`, `src/renderer/core/59-ink-tile-view.js` |
| Fırça/render | `src/renderer/core/28-ink-brush.js`, `src/renderer/core/29-ink-render.js`, `src/renderer/core/33-ink-stamp.js`, `src/renderer/core/40-ink-dab-gl.js`, `src/renderer/core/53-ink-compositor.js`, `src/renderer/core/52-native-brush-library.js` |
| Stabilizer | `src/renderer/core/54-ink-stabilizer.js`, `src/renderer/core/28-ink-brush.js`, `src/renderer/core/30-ink-tools.js`, `src/renderer/core/36-ink-editor.js` |
| Snapping | `src/renderer/core/30b-ink-shape-snap.js`, `src/renderer/core/27-ink-core.js`, `src/renderer/core/03-geometry-snap.js`, `src/renderer/core/50-layer-stack.js`, `src/renderer/core/30-ink-tools.js`, `src/renderer/core/36-ink-editor.js` |
| Undo | `src/renderer/core/34-ink-undo.js`, `src/renderer/core/04-persistence-view.js`, `src/renderer/core/01-bootstrap.js`, `src/renderer/core/27-ink-core.js`, `src/renderer/core/50-layer-stack.js`, `src/renderer/core/44-ink-workspace-controls.js`, `src/renderer/core/26-projects.js` |
| Worker | `src/renderer/core/35-ink-worker.js`, `src/renderer/workers/ink-worker.js`, `src/renderer/workers/ink-region-worker.js`, `src/renderer/core/32-ink-perf.js`, `src/renderer/core/61-perf-diag.js` |
| Native C++ | `native/inkcore/src/inkcore_napi.cpp`, `native/inkcore/src/inkcore_kernel.hpp`, `native/inkcore/binding.gyp`, `src/main/ink-engine-host.js`, `src/preload/preload.js`, `scripts/build-native.js`, `src/renderer/core/52-native-brush-library.js` |
| Export/import | `src/renderer/core/15-menu-export.js`, `src/renderer/core/29-ink-render.js`, `src/renderer/core/26-projects.js`, `src/main/tail-format.js`, `src/main/atomic-write.js`, `src/main/path-policy.js`, `docs/TAIL_FORMAT.md` |
| Paneller | `src/main/panel-window-manager.js`, `src/renderer/core/17b-panel-dock.js`, `src/renderer/core/17-floating-panels.js`, `src/renderer/core/17a-panel.js`, `src/renderer/panel-window.js`, `src/renderer/panel.html`, `src/preload/panel-preload.js`, `src/renderer/core/60-settings-hub.js`, `src/renderer/canvas/draw-v5.js` |
| Klavye | `src/renderer/core/23-keymap.js`, `src/renderer/core/42-ink-workspace.js`, `src/renderer/core/44-ink-workspace-controls.js`, `src/renderer/core/30-ink-tools.js`, `src/renderer/core/36-ink-editor.js`, `src/renderer/core/50-layer-stack.js`, `src/renderer/core/48-shell.js`, `src/renderer/core/15-menu-export.js`, `src/renderer/canvas/draw-v5.js`, `docs/todo/4b-keymap.md` |
| Testler | `scripts/run-gates.js`, `tests/*`, `docs/INK_STATUS.md`, `docs/BUGS.md`, `docs/PERF-PLAN.md`, `docs/INK_PERFORMANCE.md`, `package.json`, yerel iç denetim notları |
