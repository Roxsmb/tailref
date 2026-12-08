# Accessibility

TailRef Studio is a desktop workspace for collecting references, drawing over
them and posing a 3D mannequin. This document describes the accessibility work
that is in place today, the limits we know about, and how to report a barrier.

It covers the desktop application. The project website and the third-party
sites embedded in the Pinterest, ArtStation and YouTube Music panels are
outside its scope.

## Our commitment

- TailRef is free, offline and open source. No account, cloud service or
  telemetry is required to use the application.
- Accessibility reports are treated as product bugs, not as optional feature
  requests. They are triaged with the same process as other defects.
- We do not claim full conformance with WCAG 2.2 or any other standard. This
  document is a map of the current state, not a certificate.
- The application is built on Electron and Chromium. Standard widgets expose
  the platform accessibility tree where the underlying control supports it.

## Keyboard and focus

- Standard menus, dialogs, lists, buttons and form fields can be reached with
  `Tab` and `Shift+Tab` and activated with `Enter` or `Space`.
- The in-app shortcut overlay lists the keyboard shortcuts that are currently
  available.
- Modal dialogs are designed to keep focus inside while they are open and to
  return focus to the control that opened them. Report any place where focus
  escapes or is lost.
- The 3D pose panel provides numeric X, Y and Z rotation and position fields
  for the selected joint. These fields allow a pose to be adjusted without
  dragging a handle in the viewport.
- Files can be added with the import button and the paste shortcut as
  keyboard-accessible alternatives to drag and drop.

## Vision and display

- Light and dark themes, custom palettes, interface skins and compact modes
  are available in the interface settings.
- The window can be resized and the board and 3D viewport can be zoomed and
  panned.
- The interface is rendered by Chromium and follows the operating system's
  display scaling. Text remains readable at common scaling levels.
- The application does not currently ship a dedicated high-contrast theme.
  Light and dark themes plus custom palettes are the supported path. Windows
  High Contrast can affect native controls, but it does not recolor every
  custom canvas element.

## Language

- The interface is localized into 10 languages.
- The documentation, release notes and issue templates are written in
  English.
- Translations are maintained by contributors. Missing or incorrect strings
  can be reported as ordinary localization bugs.

## 3D posing

- The selected joint can be edited with numeric rotation and position fields,
  which provides a keyboard-friendly path for precise posing.
- A pose search field and named pose library are available for finding and
  applying stored poses.
- Camera orbit, gizmo dragging and some viewport interactions remain
  pointer-driven. The numeric fields do not replace every viewport action.

## Known limitations

- The infinite reference board and the ink canvas are primarily pointer and
  touch surfaces. A complete keyboard-only workflow for placing, drawing,
  cropping, transforming and arranging items is not available yet.
- Canvas content, including images, brush strokes and the 3D viewport, is not
  fully represented in the accessibility tree. Screen readers can reach the
  surrounding controls, but not every object or stroke on the canvas.
- Some custom-drawn handles, tooltips and canvas overlays may have incomplete
  accessible names or descriptions.
- Drag and drop requires a pointer. Use the import button or paste as the
  keyboard-accessible alternative.
- Detached panels and the embedded Pinterest, ArtStation and YouTube Music
  sites are third-party web content. Their accessibility is controlled by
  those sites; TailRef runs them in restricted, sandboxed sessions.
- macOS builds are ad-hoc signed and not notarized. This is a distribution
  limitation rather than an accessibility feature, but it affects first-run
  instructions.
- No formal external accessibility audit or screen-reader certification has
  been completed. The project does not advertise one.

## Assistive technology and testing

The keyboard path and the Chromium accessibility tree are checked during
development. The project does not yet maintain a certified test matrix for
NVDA, JAWS, Narrator, VoiceOver or Orca. Reports from users of those tools are
welcome and will be used to build that matrix.

When reporting a barrier, please include:

- the TailRef Studio version shown in the application;
- the operating system and version;
- the assistive technology and version, if one is involved;
- clear steps to reproduce the problem;
- what you expected and what happened instead;
- whether the problem blocks a task or has a workaround;
- a screenshot or recording when it helps. Do not attach private artwork or
  project files unless they are required to reproduce the issue.

## Reporting a barrier

Open an issue at <https://github.com/Roxsmb/tailref/issues> and mention
accessibility in the title or body. Public issues are the normal path; this is
a volunteer project, so a fixed response time cannot be promised.

Security-sensitive reports, including a vulnerability that could expose user
data, should follow [`SECURITY.md`](SECURITY.md) instead of a public issue.

## Scope and review

This statement covers the TailRef Studio desktop application on Windows 10/11,
Linux x86_64 and macOS 12 or newer. It is reviewed with each release.

Last updated: 2026-12-08 for TailRef Studio 1.4.5.
