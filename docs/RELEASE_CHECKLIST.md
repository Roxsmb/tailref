# Release Checklist

A quick pre-flight list. The full process, versioning, update lifecycle and
rollback steps are in [`RELEASE.md`](RELEASE.md); the cross-platform pipeline,
job layout and manual test builds are in
[`RELEASE_PROCESS.md`](RELEASE_PROCESS.md).

## Before you tag

- [ ] All intended changes are merged to `main`.
- [ ] `package.json` version is bumped; `CHANGELOG.md` has a matching
      `## [X.Y.Z]` section.
- [ ] The version assertion in `tests/update-static-test.js` matches.
- [ ] `node scripts/build-app.js` has been run; `src/renderer/app.js` is current.
- [ ] `flatpak/com.tailref.studio.yml` `tag:` and the metainfo `<release>`
      entry point at the new version.
- [ ] No secrets, tokens or personal paths in the diff.
- [ ] Documentation reflects user-visible changes.
- [ ] `docs/RELEASE.md` and `docs/RELEASE_PROCESS.md` are still accurate.

## Gates

- [ ] `npm run gates` — pure chain green (includes update policy, state-machine,
      static security and Linux packaging tests).
- [ ] `npm test` — all application suites green.
- [ ] `npm audit --omit=dev` — no production vulnerabilities.
- [ ] `npm run gates:full` — optional, full Electron/CDP chain.
- [ ] 3D regression gates pass: `npm run test:pose3d`,
      `npm run test:pose3d:matrix` and `npm run test:pose3d:torture`.
- [ ] `npm run build:dir` succeeds and the packaged app launches.
- [ ] The packaged exe starts **without flags** and a `--type=renderer` process
      exists (see B9 in [`BUGS.md`](BUGS.md); B9 was resolved on 2026-12-13).
      `win.signAndEditExecutable` must stay `true` and the packaged Windows
      startup check must still pass.
- [ ] `npm run test:package` prints `PAKET GÜNCEL`.
- [ ] On Linux: `npm run build:linux` produces the AppImage, deb and rpm, and
      `node scripts/verify-package.js dist/linux-unpacked` passes. The release
      workflow does this on `ubuntu-22.04`.

## Update metadata

- [ ] `dist/latest.yml` exists and its `version` matches `package.json`.
- [ ] `dist/latest.yml` references `Windows-TailRef-<version>-Setup.exe`.
- [ ] `dist/Windows-TailRef-<version>-Setup.exe.blockmap` exists.
- [ ] `dist/win-unpacked/resources/app-update.yml` names provider `github`,
      owner `Roxsmb`, repo `tailref`.
- [ ] `dist/latest-linux.yml` is **not** uploaded (Linux has no in-app updater).
- [ ] Development and portable runs show the correct disabled/portable message.

## Real update test

- [ ] Install the previous stable NSIS build on a clean profile.
- [ ] Publish the new build (or a test release) and let the old build find it.
- [ ] Download and install through the in-app UI.
- [ ] Confirm the save handshake appears for unsaved manual work.
- [ ] Confirm boards, images, preferences, layouts and `.tail` files survive.
- [ ] Confirm the portable build offers **Open download page** only.

## Publish

- [ ] Commit the version bump after maintainer approval.
- [ ] Create an annotated tag `vX.Y.Z` that exactly matches `package.json`.
- [ ] Push the branch and the tag. Never force-push a published tag.
- [ ] For a test build: run the **Release** workflow manually with `publish`
      and `draft` checked, download the AppImage/deb/rpm from the draft, and
      test them on a real Linux machine. Press **Publish release** only after
      that passes.
- [ ] Confirm the **Release** workflow succeeded end to end (`prepare`, `test`,
      `windows`, `linux`, `release`).
- [ ] Stable tag → release marked **latest**. Prerelease tag → marked
      **prerelease**, never latest.
- [ ] Release contains `Windows-TailRef-<version>-Setup.exe`,
      `Windows-TailRef-<version>-Setup.exe.blockmap`, `Windows-TailRef-<version>-Portable.exe`, `latest.yml`,
      `Linux-TailRef-X.Y.Z-x86_64.AppImage`, `Linux-TailRef-X.Y.Z-amd64.deb`,
      `Linux-TailRef-X.Y.Z-x86_64.rpm`, `macOS-TailRef-X.Y.Z-arm64.dmg`,
      `macOS-TailRef-X.Y.Z-x64.dmg` and `SHA256SUMS.txt`.
- [ ] `latest-linux.yml` and `latest-mac.yml` are absent from the release assets.
- [ ] Re-download the published files and confirm their checksums.
- [ ] Release notes separate Windows, Linux and macOS downloads and state that
      Linux and macOS have no in-app updater and no Flathub release yet, and that
      the macOS images are not notarized.

## After publishing

- [ ] `releases/latest` points at the intended stable release.
- [ ] Old releases remain available.
- [ ] The AppImage starts on Ubuntu and Fedora; deb and rpm install and
      double-click a `.tail` file successfully.
- [ ] Both macOS images mount, the app launches after the Gatekeeper
      right-click → Open, and a `.tail` file opens from Finder.
- [ ] `Known limitations` in the README is still accurate.
- [ ] Links in `README.md`, `LICENSE-FAQ.md`, `SECURITY.md` and
      `CONTRIBUTING.md` resolve.

> `release.yml` publishes only from a version tag. It validates the tag, runs
> every gate, builds Windows, Linux and macOS separately, verifies every artifact
> and then creates the GitHub Release. A failed check never publishes.
