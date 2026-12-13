# Windows icon experiment — B9 safe checklist

**Status:** Pending; to be applied on a Windows machine.  
**Related record:** `docs/BUGS.md` → **B9** (editing the exe with rcedit crashed the renderer).  
**Goal:** Fix the Electron logo in the exe and `.tail` icons without reintroducing the renderer crash.

## Current state and root cause

- `build/icon.ico` and `build/icon.png` are valid and contain the TailRef logo.
- `package.json` → `win.signAndEditExecutable: false` is intentional. With rcedit disabled, **the exe's embedded icon remains the Electron icon**.
- `build/installer.nsh` points the NSIS shortcuts at `resources\icon.ico` and sets the `.tail` ProgId's `DefaultIcon` entry to the same file; `src/main/main.js` also calls `win.setIcon()` on the running window.
- The **portable exe** does not benefit from this NSIS shortcut compensation.
- `fileAssociations` has no `icon`. Because the exe icon is Electron, the `.tail` association after installation may still point to an old `$appExe,0` entry left by a previous installation despite the NSIS fix; `customInstall` rewrites it on every installation.
- The Save/Fullscreen buttons **inside** the app come from an SVG sprite; this is separate from the package icon. If the SVG buttons also show the Electron logo, investigate the asset-loading issue separately with a screenshot.

## 1. Safe baseline

1. Use a clean checkout on Windows x64 and run `npm ci`.
2. Back up the current working package:
   ```powershell
   Copy-Item "dist\win-unpacked\TailRef Studio.exe" "dist\win-unpacked\TailRef Studio.exe.bak-b9"
   ```
3. Confirm that `win.signAndEditExecutable` is `false` in `package.json`. Do not change this value outside this Windows experiment.

## 2. rcedit experiment (only `dir` first)

1. Make only this change:
   ```json
   "signAndEditExecutable": true
   ```
2. Build:
   ```powershell
   npm run build:dir
   node scripts/verify-package.js dist/win-unpacked
   ```
3. Start `dist\win-unpacked\TailRef Studio.exe` **without any flags**.
4. Use Task Manager / Process Explorer to confirm that a `--type=renderer` process exists. If `render-process-gone` / `exitCode -2147483645` appears, the experiment has failed immediately.
5. Perform at least three cold starts; open a board, add an image, draw, and open the 3D panel. Leave the app running for 10 minutes.

**Rollback:** If the renderer does not start or crashes, set `signAndEditExecutable` back to `false` immediately, restore the `.bak-b9` exe, and record the result under B9. In that case, the rcedit path for the exe icon is closed.

## 3. Icon checks

If the renderer is healthy, check each of the following in the same package:

- [ ] `TailRef Studio.exe` shows the TailRef icon in Explorer.
- [ ] The running window and taskbar icon are TailRef.
- [ ] After `npm run build:setup`, the Start menu and desktop shortcuts are TailRef.
- [ ] After `npm run build:portable`, the portable exe icon is TailRef.
- [ ] A new `.tail` registration shows the TailRef icon in Explorer.
- [ ] Double-clicking a `.tail` file opens the app with the correct board.
- [ ] The in-app Save/Fullscreen SVG buttons are visible (this is a separate check; do not confuse it with the exe icon).

After each package type, verify the `--type=renderer` process and a cold start again.

## 4. `.tail` file icon — the Windows-specific fix in place

The global `fileAssociations.icon = "build/icon.ico"` was not added: electron-builder looks for `build/icon.icns` in the same field on macOS, and the macOS build can fail with `InvalidConfigurationError` if that file is missing.

Instead, `build/installer.nsh` → `customInstall` does the following after electron-builder writes its association entry:

1. It writes `Software\Classes\TailRef Board\DefaultIcon` as `$INSTDIR\resources\icon.ico,0`.
2. It refreshes Explorer's icon cache with `SHChangeNotify`.

This fix affects only the NSIS Setup installation; it does not change the portable exe icon. If the `.tail` icon still appears as Electron in Explorer after installation, record it under B9 and first check the `DefaultIcon` registry entry and the presence of `resources\icon.ico`.

If the global field is used in the future, first generate and commit `build/icon.icns`, then run all three package tests: Windows, macOS and Linux.

## 5. Decision criteria

- **If the rcedit exe starts the renderer healthily and the icons are correct:** Record the result under B9 with evidence; only then can `signAndEditExecutable=true` be considered.
- **If the renderer crashes:** Keep it `false`; use the NSIS shortcut icon plus the Windows-specific icon registration for `.tail`. Design a non-rcedit solution for the portable exe icon separately.
- Add the results under B9 in `docs/BUGS.md`, including the date, Windows build number, Electron version, exe SHA-256 and renderer evidence.
