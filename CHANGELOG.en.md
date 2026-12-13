# CHANGELOG (English)

This file feeds the GitHub release notes. `scripts/release-notes.js` reads the
section for the version being released from here and refuses to generate notes
when the section is missing. Release notes are **always English**, even though
the project changelog in [`CHANGELOG.md`](CHANGELOG.md) is kept in Turkish.

Add a `## [X.Y.Z] — YYYY-MM-DD` section here for every release.

## [1.4.6] — 2026-12-13

### Added — Video references

- **Video is now a board item:** import MP4, M4V, MOV, WebM, MKV, AVI, WMV,
  FLV, MPEG and 3GP through the import menu, drag and drop, or clipboard
  paste. Videos support selection, moving, deletion, duplication, layering
  and aspect-preserving resize like other board items.
- **YouTube-style player:** double-click plays the video and docks its
  controls to the bottom edge of the item. The controls fade out after the
  pointer rests and return as soon as it reaches the video. They provide
  play/pause, a seek timeline, `d:dd:ff` time display, frame stepping,
  ±5 seconds, Shift+arrow for ±1 second, speed, volume, mute, optional
  looping and video zoom. A second double-click or Esc closes the focused
  player; drawing on the board, selecting another item or duplicating one no
  longer stops playback. Up to six videos can play at once, each keeping its
  own decoder while the most recently focused video owns the control bar and
  keyboard shortcuts; beyond the cap the least recently focused video stops.
  No separate window or modal is opened.
- **Redesigned video settings:** the overflow button in the control bar opens
  a labelled panel grouped into Playback, View and Frame sections, collecting
  speed, frame stepping, loop, zoom, poster and the new frame action in one
  place. Near the top edge the panel opens below the bar; it also flips below
  the main toolbar and clamps its height in short windows.
- **Add the current frame to the board:** a dedicated action captures the
  playing video's current frame as a PNG image and places it to the right of
  the source video; setting the current frame as the poster stays a separate
  action.
- **Native playback plus a safe proxy:** compatible MP4/M4V/MOV/WebM files
  play natively after a full codec-string check. Other videos are converted
  in the main process to an H.264/yuv420p/AAC MP4 proxy. Resolution and FPS
  are preserved, with only oversized sources capped to a 1920-pixel long
  edge. Transcoding has a queue, progress and cancellation.
- **Managed media storage:** originals live under `<userData>/Media` with a
  SHA-256 content id. Proxies and posters use the same id and are regenerated
  from the original when missing. The renderer never receives a filesystem
  path; media is served from the same-origin `/__media/` route with Range/206
  support.
- **Poster, zoom and persistence:** the first frame or a user-selected frame
  becomes the poster. Video zoom (100–800%), fit, drag-to-pan and reset are
  independent of board zoom. Source id, geometry, speed, volume, mute, loop,
  zoom and pan are optional `.tail` fields and participate in undo/redo;
  playback position is never persisted. Existing `.tail` files open without
  migration.
- **Missing-source repair:** if the managed media folder is unavailable, the
  item reports that it cannot play and can be relinked without losing its
  board identity.
- **Bundled ffmpeg/ffprobe:** media validation and conversion use packaged
  binaries for the target platform, so no system installation is required.
  They run only in the main process, without a shell and with fixed argument
  arrays. Electron sandbox, fuses and CSP remain intact; media access is
  limited to `media-src 'self'`.
- **Localization and tests:** every video string and shortcut help entry is
  available in all 10 languages. New gates cover formats, hash caching,
  cancellation, queueing, byte ranges, multiple sessions and the LRU cap,
  frame capture, undo and packaged playback/seeking.

### Fixed — Stability

- **Ink stroke caps:** cap source data is preserved through board and editor
  paths, with the mask exception kept separate.
- **PoseLibrary resilience:** missing stores, empty probes, late connections
  and migration races no longer leave the library stuck or overwrite the
  user's empty list.
- **State database migration:** failed copies keep the source intact, existing
  destinations are not overwritten, and connection errors are not cached
  permanently.
- **ffmpeg transcode flag:** the bundled ffmpeg 6.1.1 rejects an explicit
  `-autorotate` flag, which made every proxy-only container and poster
  generation fail with `video-error-transcode`. The flag is removed;
  autorotation is on by default, so rotation metadata is still honored.
  Video torture passes 131/131 and the packaged Windows proxy/poster smoke
  passes 7/7.
- **Consecutive video imports:** differently sized videos were placed at the
  exact same centre, covering each other so the newest import looked missing.
  A new item is now moved to the nearest free spot using its real size; when
  no fully visible spot exists, the view zooms out so every item stays usable.
- **FLV/MPEG poster generation:** the default poster no longer uses a
  redundant `-ss 0`, which could return success with zero frames for FLV
  streams starting at 25 ms. JPEG posters now use full-range `yuvj420p`.
- **Video lifecycle races:** a failed re-import no longer deletes an existing
  source, and a manifest write failure is not reported as a successful import.
  Import completion is applied to the live item after undo/delete/redo. Proxy
  IPC responses and terminal job events are accepted only by their owning
  playback session; starting-state cancellation and double finalization are
  prevented. Poster writes are serialized per asset and poster HTTP responses
  use `no-store`.
- **Board export:** video items render their poster or the open player's
  current frame, including video zoom/pan, in PNG exports and the detached
  reference panel instead of being treated as empty text.
- **Offline Flatpak build:** npm cache sources cover the new dependencies; the
  ffmpeg binary has a separate SHA-256-pinned source and its network install
  script is skipped during the offline build.
- **Package verification:** `verify-package` now checks that ffmpeg and
  ffprobe are present under `app.asar.unpacked` and have the correct binary
  format and CPU architecture for the target platform. The macOS jobs now run
  each architecture on its native runner, so the packaged media tools match
  the app instead of carrying the build host's architecture.
- **Windows icons (B9 resolved):** `win.signAndEditExecutable` is back on, so
  `TailRef Studio.exe`, the Setup and the portable exe embed the TailRef icon.
  The earlier rcedit crash was traced to the resource section re-written by
  rcedit, not to the fuses. `enableCookieEncryption` and
  `onlyLoadAppFromAsar` are enabled again. The packaged exe was started
  without flags on Windows 11 and a healthy `--type=renderer` process was
  confirmed. The NSIS installer still points Start menu and desktop shortcuts,
  the taskbar AUMID and the `.tail` ProgId `DefaultIcon` at
  `resources\icon.ico`, and refreshes Explorer. See `docs/BUGS.md` (B9) and
  [`WINDOWS_ICON_TEST.md`](docs/WINDOWS_ICON_TEST.md).

## [1.4.5] — 2026-12-08

### Fixed — 3D posing: first drag, rig integrity and bone binding

- **First drag no longer disappears:** the first click on a ring did not
  start a drag, so nothing happened until a second click. The
  `TransformControls` listener ran before the ring was attached; the same
  pointer event is now forwarded after binding, and move/end events are
  forwarded for the whole drag. Clicking the center now assigns the default
  axis instead of failing to choose one.
- **The "El R" controller was bound to the left ring finger:** the `findBone`
  substring match mapped the `hand.R` key to `LeftHandRing1`, so dragging
  the right hand bent a left finger. Finger bones are no longer preferred in
  limb matching.
- **Elbow direction was uncontrolled:** with Mixamo names the pole bone
  (`LeftForeArm`) did not match, so the elbow could bend backwards freely.
  `poleKeys` is fixed (legs worked, arms did not).
- **Elbow/knee ring collapsed the limb on the first drag:** before a live IK
  target (hand/foot position) existed, the chain solved to the elbow's own
  position. It now rotates the limb toward the drag direction.
- **Chainless bone translation is bounded:** translating finger/head bones
  could deform the skeleton permanently and drive bones into the body; the
  base position is kept within a reasonable radius.
- **Pole 180° flip guard:** when an elbow/knee target crossed to the opposite
  side, the limb flipped instantly; the angle is now limited.
- **NaN guard when loading poses:** quaternions are checked for
  NaN/Infinity and unit length; a corrupt record could previously blow up
  every joint and throw the character off screen.
- **Pose library (IndexedDB) resilience:** when the same database was
  upgraded elsewhere, the connection closed and every later save/read failed
  with "database connection is closing". `versionchange`/`onclose` are
  caught and the operation is retried once with a fresh connection.

### Fixed — 3D view: transparent background

- **Ground shadow and grid were drawn in transparent mode:** corner pixels
  lost alpha (shadow `ShadowMaterial` plus grid opacity). Both are hidden in
  transparent mode and restored to the user's last visibility in other
  modes.
- **Ground stain in transparent PNG capture:** the ground shadow carried
  alpha into the transparent beauty frame; it is now hidden during capture.

### Fixed — Drawing and persistence

- **Drawing tolerance:** the paint-bucket Tolerance control is connected to the
  stroke and renderer; existing persisted data and the default `24` remain
  compatible.
- **Board transforms:** point pressure, speed, tilt, break, taper and metadata
  are preserved when transforming strokes.
- **Drawing persistence:** `sym` and `snapFree` survive normalization, `.tail`
  restore, undo/redo, rebuild and restore-diff; stroke hashing includes both.
- **Symmetric drawing with workers:** symmetric strokes use canonical
  synchronous rendering instead of a worker path without symmetry support.
- **GPU preview:** WebGL2 context restoration rebuilds shader, buffer and
  texture state and invalidates preview; CPU fallback remains available.

### Fixed — Windows packaged launch (B9)

- **The renderer process died at startup in the packaged executable:** the
  1.4.4 executable produced by electron-builder failed with
  `render-process-gone` / `STATUS_BREAKPOINT` (0x80000003), while the same
  `app.asar` launched correctly with a raw Electron binary; `--no-sandbox`
  was only a workaround. The cause was the post-packaging rcedit/fuse step
  on the executable.
- **Fix:** Windows builds no longer rewrite the executable
  (`win.signAndEditExecutable: false`) and disable the two fuses documented
  in B9 (`enableCookieEncryption: false`, `onlyLoadAppFromAsar: false`).
  `runAsNode`, `enableNodeOptionsEnvironmentVariable` and
  `enableNodeCliInspectArguments` stay disabled. This is a documented
  Windows packaging exception, not a security hardening;
  `security-static-test` accepts only this exact combination.
- **Verification:** the packaged executable starts without flags and with the
  sandbox enabled, spawns a `--type=renderer` process, passes the B9 probe
  5/5 and `launch-smoke` 6/6. No user data, cookie or `.tail` migration is
  performed.

### Fixed — File drops

- **Images with an empty MIME type were silently dropped:** on Windows, files
  such as HEIC report an empty `File.type`, so they never reached
  `decodeImage`. Files with an empty MIME type are now decoded as well; when
  none can be added, the user sees "These files could not be added..."
  The message is translated into 9 languages. (B12)

### Added

- **Single icon system (Lucide 1.88):** a local 291-symbol sprite
  (`vendor/lucide/tailref-sprite.svg`), `design-system.css` and
  `15a-ui-icons.js`; 107 icons in `index.html` now come from one source, and
  the legacy inline sprite is removed. See `docs/ICON_SYSTEM.md`.
- **3D posing tools:** numeric X/Y/Z rotation and position fields for the
  selected joint, single-joint reset, left/right mirror and side swap,
  visible Undo/Redo buttons, Fine/Free sensitivity, handle detail,
  angle/grid snap and pose search.
- **3D scene:** selected-joint readout, automatic side-by-side placement of
  Girl and Boy on first open, and InstancedMesh bone handles with fewer draw
  calls.
- **Panel windows:** detached panels restore their scroll position more
  reliably, scroll events during the hide animation are preserved, and a
  reusable `TailRefPanel` component is available.
- **Localization:** about 20 new keys across 9 languages (Interfaces, Themes,
  Search pose, Selected joint, Fine, Angle snap, All bones, support link, and
  more).
- **Test infrastructure:** the Electron path is portable across Windows and
  Linux (`TAILREF_ELECTRON`); `pose3d-matrix`, `pose3d-torture` and five ink
  regression tests were added.
- **Docs:** `docs/ICON_SYSTEM.md`, `docs/3D-PERFORMANCE-PROFILE.md`,
  `docs/3D-REMAINING-WORK.md`,
  `docs/DRAWING_PROFESSIONAL_GAP_ANALYSIS.md` and the audit reports.

### Tests

- `pose3d-torture` (real pointer events, 17/17), `pose3d-matrix` (58/58),
  five ink regression tests, `gates:pure` 31/31 and `gates:full` 86/86.
- Windows packaged launch: B9 probe 5/5 and `launch-smoke` 6/6.
- Transparent-background failure messages now include layer-visibility
  diagnostics.

### Known limitations

- Custom character import (FBX/GLTF/OBJ) is not part of 1.4.5; only the
  bundled models are available.
- Video files are not supported on the board yet.
- Windows builds disable three Electron fuses as the documented B9
  packaging exception. This is not a security hardening and should be
  revisited when upstream packaging no longer crashes the renderer.
- `npm test` and `node scripts/build-app.js --check` do not imply full release
  readiness. `npm run test:ink` has a known PNG global-ink-export case;
  `PNG_CALL` diagnostics did not reproduce it in a minimal
  fresh-instance check. `npm run gates`, `npm run gates:full`, packaged
  Windows/macOS smoke, visual pixel, real GPU restoration and user-data checks
  remain separate verification.
- No other production security flip is included; P1-R1/P1-R7 remain
  separate release concerns.

## [1.4.4] — 2026-11-24

### Added — macOS support

- **macOS builds:** disk images for Apple silicon (`macOS-TailRef-1.4.4-arm64.dmg`)
  and Intel (`macOS-TailRef-1.4.4-x64.dmg`). The configuration lives under
  `build.mac`; the release pipeline builds the native module for both
  architectures and produces one image per architecture.
- **`.tail` file association:** a `CFBundleDocumentTypes` entry plus an
  `app.on('open-file')` handler. Double-clicking a board in Finder now behaves
  like Windows and Linux: the path is forwarded to a running window, or
  consumed by the renderer on a cold start.
- **Ad-hoc signing:** `mac.identity: "-"`, hardened runtime and
  `build/entitlements.mac.plist`. Without an Apple Developer ID the images are
  not notarized, so Gatekeeper asks for confirmation on the first launch
  (see `docs/MACOS.md`).
- **`build-native.js --arch=`:** cross-architecture builds from a single
  runner (x64 `inkcore.node` on an arm64 runner).
- **A real launch check in CI:** `scripts/launch-smoke.js` starts the `.app`
  copied out of the disk image in a temporary data folder and on an isolated
  port, then verifies `appReady` and the board scene. A package that does not
  start cannot be released.

### Changed - platform-prefixed release assets

Release assets are now named after the platform first, so the download list
groups itself: `Windows-TailRef-<version>-Setup.exe` and
`Windows-TailRef-<version>-Portable.exe`, `Linux-TailRef-<version>-x86_64.AppImage`,
`Linux-TailRef-<version>-amd64.deb` and `Linux-TailRef-<version>-x86_64.rpm`,
`macOS-TailRef-<version>-arm64.dmg` and `macOS-TailRef-<version>-x64.dmg`.
`latest.yml` keeps its name because the Windows updater requires it; it points
at the renamed installer, so in-app updates keep working.

### Fixed - settings and interface audit

- **High contrast never applied.** Its selector had the same specificity as the
  theme selector, so the colors were silently overridden.
- **Rain and snow were invisible in custom themes.** A custom theme saved from
  Rain/Snow lost both the effect and the backdrop gradient; the theme model now
  stores `effect` and `backdropCss`, and canvas visibility is driven by
  `html[data-ambient]`.
- **The theme reverted on a mode switch.** A gallery pick is now written to the
  active mode key (`tailref-theme-draw` / `tailref-theme-reference`).
- **"Cursor-anchored zoom" was a dead setting.** It now zooms around the
  pointer; the default is on, which preserves the old behavior.
- **"Editor grid step" was a dead setting.** It now drives the `#gridOverlay`
  background size; the default is 32 px.
- **The settings footer was clipped.** The e-mail and copyright lines moved to
  a CSS grid; the copyright sits under the e-mail and the buttons span both
  lines.
- **Narrowing the panel collapsed the settings text to one letter per line.**
  `#settings` is a container query now: below 560 px the navigation becomes a
  horizontal strip, the footer text takes the full width and Save/Reset move to
  their own row.
- **Empty-board hint:** the logo and wordmark were removed.
- **Mode order:** identical in every panel (`3D Pose → Reference → Drawing`).
- **The update panel now describes macOS correctly.** With the updater
  disabled it said "On Linux…" on every platform; macOS has its own sentence,
  translated into all nine languages.
- **Drawing-mode top bar:** buttons are pinned to 30 px, and the bar no longer
  stretches; the collapse/expand animation is back.

### Localization

- The remaining 275 translation keys were closed in 8 languages: 10 languages,
  15087 keys, no key falls back to English (`MAX_UNTRANSLATED = 0`).

## [1.4.3] — 2026-11-23

### Added — Linux support

- **Linux packages:** AppImage, deb and rpm targets for x86_64
  (`TailRef-<version>.AppImage`, `tailref_<version>_amd64.deb`,
  `tailref-<version>.x86_64.rpm`). The electron-builder configuration lives
  under `build.linux`, `build.appImage`, `build.deb` and `build.rpm`.
- **Desktop integration:** menu entry, 512×512 icon, the `Graphics` category
  and the `application/x-tailref-board` MIME type. Installing the deb or rpm
  makes `.tail` files open on double-click; the `shared-mime-info` and
  `desktop-file-utils` package triggers register them automatically.
- **Window and file handling:** Linux uses the PNG icon, enables
  `--ozone-platform-hint=auto` for Wayland, and resolves the `file://` URIs
  passed by the desktop entry as `.tail` paths.
- **Native module:** `scripts/build-native.js` detects the Linux/macOS
  toolchain (cc/gcc/clang, make, python3), builds for `process.arch` and
  supports offline headers through `TAILREF_NODEDIR`. If the module cannot be
  built, the JavaScript fallback takes over.
- **Update policy:** in-app updates are disabled on Linux
  (`reason = 'platform'`); a Windows installer is never downloaded on Linux.
  Updates come from the package manager or a new AppImage.
- **Release pipeline:** `release.yml` is now split into the `prepare`, `test`,
  `windows`, `linux` and `release` jobs. Windows and Linux build on separate
  runners, package contents are verified, `SHA256SUMS.txt` is generated, and
  the GitHub Release is created only when every job is green.
  `latest-linux.yml` is deliberately not published.
- **Release notes:** `scripts/release-notes.js` generates
  `dist/RELEASE_NOTES.md` with per-platform downloads, requirements,
  checksums, known limitations, upgrading and troubleshooting sections.
- **Flatpak preparation:** a Flathub manifest, AppStream metadata, desktop
  entry, `zypak` launcher and pinned npm/Electron sources under `flatpak/`.
  No submission has been made to Flathub; it must not be presented as
  published.
- **Documentation:** `docs/LINUX_BUILD.md`, `docs/LINUX_INSTALLATION.md`,
  `docs/RELEASE_PROCESS.md` and `docs/FLATPAK.md`; the README download table
  and FAQ now cover Linux.
- **CI:** pure gates on Ubuntu, Linux packaging and an AppImage/Xvfb smoke
  test were added.

### Changed

- **`.tail` file type description:** the file association now carries the
  "TailRef Studio document" description. The Windows Explorer "Type" column
  and the Linux "Open with" list show this name. The open command, icon and
  extension registration are unchanged.
