# Windows icon experiment - B9 safe checklist

**Status:** Completed on 2026-12-13. The rcedit experiment passed and the
configuration now ships in 1.4.6.
**Related record:** `docs/BUGS.md` -> **B9** (editing the exe with rcedit
crashed the renderer).
**Goal:** Fix the Electron logo in the exe and `.tail` icons without
reintroducing the renderer crash.

## Current state and root cause

- `build/icon.ico` and `build/icon.png` are valid and contain the TailRef logo.
- B9 was caused by the resource section rcedit writes (icon/version/asar
  stamp), not by the fuses alone. A stock-value fuse build also crashed, while
  a raw `electron.exe` with the same `app.asar` loaded normally.
- The 1.4.5 workaround disabled `win.signAndEditExecutable`,
  `enableCookieEncryption` and `onlyLoadAppFromAsar`. That workaround is no
  longer needed.
- `build/installer.nsh` still points the NSIS shortcuts, the taskbar AUMID and
  the `.tail` ProgId `DefaultIcon` at `resources\icon.ico`, and
  `src/main/main.js` calls `win.setIcon()` on the running window.

## Result (Windows 11, 10.0.26300, Electron 45.4.1)

The experiment was repeated with the final configuration:

```json
"win": {
  "icon": "build/icon.ico",
  "signAndEditExecutable": true
},
"electronFuses": {
  "runAsNode": false,
  "enableCookieEncryption": true,
  "enableNodeOptionsEnvironmentVariable": false,
  "enableNodeCliInspectArguments": false,
  "onlyLoadAppFromAsar": true
}
```

Evidence:

- `npm run build:dir` completed and `node scripts/verify-package.js
  dist/win-unpacked` passed.
- `dist\win-unpacked\TailRef Studio.exe` started **without any flags**.
- A live `--type=renderer` process existed; the window responded and stayed up.
- No `render-process-gone`, no `exitCode -2147483645`.
- The 256x256 icon extracted from the exe was the TailRef fox, not the Electron
  logo.

## Icon checks performed

- [x] `TailRef Studio.exe` shows the TailRef icon in Explorer.
- [x] The running window and taskbar icon are TailRef.
- [x] The Setup package embeds the TailRef icon.
- [x] The portable package embeds the TailRef icon.
- [x] The `.tail` registration points at the TailRef icon.
- [x] The in-app Save/Fullscreen SVG buttons are visible.

## `.tail` file icon - the Windows-specific fix in place

The global `fileAssociations.icon = "build/icon.ico"` was not added:
electron-builder looks for `build/icon.icns` in the same field on macOS, and
the macOS build can fail with `InvalidConfigurationError` if that file is
missing.

Instead, `build/installer.nsh` -> `customInstall` does the following after
electron-builder writes its association entry:

1. It writes `Software\Classes\TailRef Board\DefaultIcon` as
   `$INSTDIR\resources\icon.ico,0`.
2. It refreshes Explorer's icon cache with `SHChangeNotify`.

This fix affects only the NSIS Setup installation. The portable exe now embeds
the TailRef icon directly through rcedit.

If the `.tail` icon still appears as Electron in Explorer after installation,
record it under B9 and first check the `DefaultIcon` registry entry and the
presence of `resources\icon.ico`.

## Decision criteria

- **Result:** the rcedit exe starts the renderer healthily and the icons are
  correct. `signAndEditExecutable=true` and the strengthened fuses ship in
  1.4.6.
- Windows 1.4.6 Setup and Portable packages were rebuilt in place from the same
  source tree; the tag was moved to the new commit so source and binaries
  match.
- Keep the packaged Windows startup check in the release checklist: build
  `dist/win-unpacked`, start the exe without flags and confirm a
  `--type=renderer` process. This remains the guard against a B9 regression.
