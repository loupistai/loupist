---
name: loupist-emulator
description: >-
  iOS Simulator control from inside Loupist, with the live device view in Loupist's
  emulator pane. Use when driving a booted Apple Simulator on macOS: taps,
  gestures, typing, hardware buttons, rotation, app install and launch, and the
  accessibility tree, or when an iOS change needs simulator evidence. For an
  Android device or emulator use the Android emulator skill; build the app with
  xcodebuild first.
license: Apache-2.0
---

# Loupist Emulator

This discovery stub loads the version-matched guide from the Loupist executable used for this session.

Prefer Loupist over raw `serve-sim` or direct `simctl` for simulator control inside Loupist; it
handles device scoping, helper lifecycle, and worktree context.

Run loupist from the session PATH.

## Load the version-matched guide before running Loupist commands

```text
loupist skills get loupist-emulator
```

Read the guide without `--json`. Use `--help` to check flags. If a write loses its reply, read current state before deciding whether to retry.
