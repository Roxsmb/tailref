# TailRef 3D — gerçek performans profili

## Yeniden üretim

```bash
npm run bundle
# Baseline worktree ayrı bir dizinde kalır; aynı Electron ikilisi kullanılır.
TAILREF_APP_ROOT=/tmp/opencode/TailRef-baseline \
TAILREF_ELECTRON="$PWD/node_modules/electron/dist/electron" \
TAILREF_PORT=5317 TAILREF_DEBUG_PORT=9451 \
TAILREF_PROFILE_MS=5000 TAILREF_PROFILE_MODE=simple \
node scripts/profile-pose3d.js

TAILREF_APP_ROOT="$PWD" \
TAILREF_ELECTRON="$PWD/node_modules/electron/dist/electron" \
TAILREF_PORT=5317 TAILREF_DEBUG_PORT=9451 \
TAILREF_PROFILE_MS=5000 TAILREF_PROFILE_MODE=simple \
node scripts/profile-pose3d.js
```

`TAILREF_PROFILE_MODE=all` advanced/all-bones modunu ölçer. Çıktı
`TAILREF_PROFILE_OUTPUT=...json` ile kaydedilebilir. Script ayrıca Chromium
`Performance.getMetrics`, `SystemInfo`, `Memory.getDomCounters` ve 3D
`PerformanceObserver(longtask)` verilerini raporlar. Boştaki >1sn kareler
FPS/frame-interval p95 hesabına girmez; profil 15ms invalidate ile sürekli
render eder. Baseline commit `2efc6ff6a084938b77f3ed58d35a4133ab47c8b8`, ayrı
detached worktree, `medium`, tek karakter, 5sn, warm-up sonrası ölçüm.

## Bu makinede sonuç

Ortam: `CachyOS`, Linux `7.3.3-1-cachyos`, x86_64, 4 CPU, 7.6 GiB RAM,
Node `22.11.0`, Electron `45.4.1`, `--no-sandbox`. Renderer `medium`.
**Before = baseline HEAD**, **after = mevcut çalışma ağacı**. İki ayrı
ölçüm; sayılar makine/aktif GPU sürücüsüne göre değişir, benchmark iddiası
değil, bu makinede gerçek örnek ölçümüdür.

| Metric | Before (baseline) | After | Kaynak |
| --- | ---: | ---: | --- |
| Rendered samples / 5sn | 226 | 294 | `_renderTimes` |
| FPS | 45.02 | 59.01 | son 5sn render interval |
| Frame p50 | 20.80 ms | 16.60 ms | rendered-frame intervals |
| **Frame p95** | **38.60 ms** | **20.60 ms** | rendered-frame intervals |
| Frame max | 55.50 ms | 65.70 ms | rendered-frame intervals |
| Long-task count | 0 | 0 | Chromium `PerformanceObserver('longtask')`, API destekleniyor |
| Longest long task | 0 ms | 0 ms | aynı |
| Controllers | 65 | 13 | basit kontrolcü modu; baseline `setDetail` yoktu |
| Geometry count | 71 | 17 | `renderer.info.memory.geometries` |
| Texture count | 8 | 4 | `renderer.info.memory.textures` |
| Program count | 9 | 7 | `renderer.info.programs.length` |
| JS heap used (sample) | 56.31 MB | 44.45 MB | `performance.memory.usedJSHeapSize`; Chromium örneklenir |

CPU render maliyeti yalnız after tarafında yeni ölçüm eklendi: **render
avg 2.88 ms**, **render p95 5.60 ms**, **render max 17.40 ms**. Baseline
render-duration hook'u yoktu; before için `—` bırakılmıştır, uydurulmamıştır.

### Advanced / InstancedMesh

Ayrı `node tests/pose3d-matrix.js` M senaryosu (gerçek Electron, 65 kontrol,
renderer info sayaçları, tek renderer pass):

- 65 kontrol için toplam render yolu **2 draw call ekler**: dolu
  `InstancedMesh` + siyah kenar `InstancedMesh`, **tek shared geometry**.
- controller gizli/aktif A/B: **hidden=6, shown=8, delta=2**.
- individual proxy kontrolcüler render layer dışında tutulur.
- GPU kaynak testi G: 15 gerçek aç/kapa/fullscreen turu sonrası
  **geometry 20→20, texture 8→8**; teardown/churn regresyonu ayrıca kontrol.
- skin-weight verisi **okuma/koruma**, no page exception; kaynak model değiştirilmez.

## GPU memory durumu — dürüst ölçüm sınırı

`Viewport.getProfile()` `WEBGL_memory_info`
(`GPU_MEMORY_INFO_*`) extension'ını ve Chromium `WEBGL_memory_info` çıktısını
dener; extension varsa `gpuMemory.supported=true`, `dedicatedKB`,
`totalAvailableKB`, `currentAvailableKB`, `usedKB` doldurur. **Bu ölçümde
extension desteklenmedi:** `gpuMemory.supported=false`, `*KB=null`.
Chromium `Performance.getMetrics` bu koşuda `GPUMemoryUsed` döndürmedi;
CDP `SystemInfo` bu makinede GPU memory bytes vermedi. Bu yüzden **GPU bellek
bytes olarak ölçülmedi / uydurulmadı**. `renderer.info.memory.geometries`
ve `renderer.info.memory.textures`, malzeme/program sayaçları ve
`WebGLRenderer` dispose regresyonları kaynak kullanımını ölçer; bunlar GPU
byte ölçümünün yerine geçmez. GPU memory API'si olan bir makinede aynı
script kayıtlı sayıları üretir. Long-task API desteklendi ve bu koşuda
0 long task ölçüldü.

## Programatik API

```js
viewport.resetProfile();
// ... render...
const profile = viewport.getProfile(5000);
// profile.fps, frameP50Ms, frameP95Ms, renderP95Ms,
// longTaskCount, longestLongTaskMs, drawCalls, triangles,
// geometryCount, textureCount, programCount, gpuMemory

window.tailrefPose3dPerf.profile();       // current live profile
window.tailrefPose3dPerf.remeasure();     // 1.3sn measure + quality
window.tailrefPose3dPerf.lastProfile;    // last remeasure
```

Perf diag `Ctrl+Alt+P`: frame/render p95, long-task, GPU counts/memory ve
geometry/texture; `renderer.info.autoReset=false` + her render frame reset ile
multi-pass toplam draw call/triangle ölçümü. `renderer.info.render` tek pass
olan baseline ile doğrudan kıyaslanmamalıdır.
