import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { withBrowserPageTarget } from './browser-page-target'

export const BROWSER_MOUSE_COMMAND_SPECS: CommandSpec[] = withBrowserPageTarget([
  {
    path: ['browser', 'mouse', 'click'],
    retiredPaths: [['mouse', 'click']],
    summary: 'Click at viewport CSS pixel coordinates',
    usage:
      'loupist browser mouse click --x <n> --y <n> [--button <left|right|middle>] [--worktree <selector>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'x', 'y', 'button', 'worktree'],
    notes: [
      'Coordinates are viewport CSS pixels, matching getBoundingClientRect() and desktop `loupist browser screenshot` (divide high-DPI external Chromium screenshots by devicePixelRatio).'
    ]
  },
  {
    path: ['browser', 'mouse', 'move'],
    retiredPaths: [['mouse', 'move']],
    summary: 'Move mouse to viewport CSS pixel x,y coordinates',
    usage: 'loupist browser mouse move --x <n> --y <n> [--worktree <selector>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'x', 'y', 'worktree'],
    notes: [
      'Coordinates are viewport CSS pixels, matching getBoundingClientRect() and desktop `loupist browser screenshot` (divide high-DPI external Chromium screenshots by devicePixelRatio).'
    ]
  },
  {
    path: ['browser', 'mouse', 'down'],
    retiredPaths: [['mouse', 'down']],
    summary: 'Press mouse button (optionally at viewport CSS pixel x,y coordinates)',
    usage:
      'loupist browser mouse down [--x <n> --y <n>] [--button <left|right|middle|back|forward>] [--worktree <selector>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'x', 'y', 'button', 'worktree'],
    notes: [
      'For single clicks, prefer `loupist browser mouse click --x <n> --y <n>` so press and release stay atomic.'
    ]
  },
  {
    path: ['browser', 'mouse', 'up'],
    retiredPaths: [['mouse', 'up']],
    summary: 'Release mouse button (optionally at viewport CSS pixel x,y coordinates)',
    usage:
      'loupist browser mouse up [--x <n> --y <n>] [--button <left|right|middle|back|forward>] [--worktree <selector>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'x', 'y', 'button', 'worktree'],
    notes: [
      'For single clicks, prefer `loupist browser mouse click --x <n> --y <n>` so press and release stay atomic.'
    ]
  },
  {
    path: ['browser', 'mouse', 'wheel'],
    retiredPaths: [['mouse', 'wheel']],
    summary: 'Scroll wheel',
    usage: 'loupist browser mouse wheel --dy <n> [--dx <n>] [--worktree <selector>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'dy', 'dx', 'worktree']
  }
])
