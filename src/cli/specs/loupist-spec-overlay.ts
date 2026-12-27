import product from '../../shared/app-lifecycle/identity/loupist-product.json'
import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { LOUPIST_COMMAND_SPECS } from './loupist-investment'

const AUTOMATION_SCHEDULE_FLAGS = ['trigger', 'schedule', 'time', 'day', 'timezone']

const AUTOMATIONS_PREVIEW_SPEC: CommandSpec = {
  path: ['automations', 'preview'],
  summary: 'Preview three scheduled times without creating or executing an automation',
  usage:
    'loupist automations preview --trigger <preset|cron|rrule|signal> [--timezone <zone>] [--json]',
  allowedFlags: [...GLOBAL_FLAGS, ...AUTOMATION_SCHEDULE_FLAGS, 'missed-run-grace-minutes'],
  examples: [
    'loupist automations preview --trigger daily --time 09:00 --timezone Asia/Seoul --json'
  ]
}

function patchAutomationSpec(spec: CommandSpec): CommandSpec {
  if (spec.path[0] !== 'automations') {
    return spec
  }
  if (spec.path[1] === 'create') {
    const notes = (spec.notes ?? []).map((note) => {
      if (note.startsWith('Use --precheck to run a command')) {
        return 'Use --precheck before scheduled runs, chart signals and explicit retries; exit code 0 continues, any other exit, error, or timeout skips the run.'
      }
      if (note.startsWith('Run now in Orca and orca automations run')) {
        return 'Run now in Loupist and loupist automations run bypass the precheck so you can test or override the scheduled condition.'
      }
      return note
    })
    const insertAt = notes.findIndex((note) => note.startsWith('Use --precheck before'))
    const extraNotes = [
      'Use --trigger signal with --workspace for a chart signal without a time schedule. Link it in the chart. Linking a scheduled automation keeps its schedule.',
      'With --missed-run-grace-minutes 0 the scheduler still allows its normal two minutes of timing tolerance.'
    ]
    const nextNotes =
      insertAt === -1
        ? [...notes, ...extraNotes]
        : [...notes.slice(0, insertAt), ...extraNotes, ...notes.slice(insertAt)]
    return {
      ...spec,
      usage: spec.usage?.replace(
        '(--trigger <preset|cron|rrule> |',
        '(--trigger <preset|cron|rrule|signal> |'
      ),
      allowedFlags: [
        ...(spec.allowedFlags ?? []),
        'allow-portfolio-drafts',
        'deny-portfolio-drafts'
      ],
      booleanFlags: [
        ...(spec.booleanFlags ?? []),
        'allow-portfolio-drafts',
        'deny-portfolio-drafts'
      ],
      notes: nextNotes
    }
  }
  if (spec.path[1] === 'run') {
    return {
      ...spec,
      summary: 'Start or retry a Loupist automation',
      usage: 'loupist automations run <id> [--retry <run-id>] [--request-id <uuid>] [--json]',
      allowedFlags: [...(spec.allowedFlags ?? []), 'retry', 'request-id'],
      notes: [
        'Use the full automation UUID from loupist automations list; shortened prefixes are not accepted.',
        'Run now bypasses the precheck. Pass --retry with a failed run ID to recheck the original conditions before starting. Only confirmed failures before launch qualify.',
        'Reuse a --request-id UUID when resending the same start request after an interrupted connection.',
        'A queued or dispatching run has been accepted but may not have a workspace or terminal yet. Use loupist automations runs --id <automation-id> to follow its progress.'
      ]
    }
  }
  return spec
}

export function applyLoupistCommandSpecOverlay(specs: CommandSpec[]): CommandSpec[] {
  const result: CommandSpec[] = []
  let insertedPreview = false
  for (const spec of specs) {
    if (!product.hostedServicesEnabled && spec.path[0] === 'bot' && spec.path[1] === 'post') {
      continue
    }
    if (!insertedPreview && spec.path[0] === 'automations' && spec.path[1] === 'list') {
      result.push(AUTOMATIONS_PREVIEW_SPEC)
      insertedPreview = true
    }
    result.push(patchAutomationSpec(spec))
  }
  if (!insertedPreview) {
    result.push(AUTOMATIONS_PREVIEW_SPEC)
  }
  return [...result, ...LOUPIST_COMMAND_SPECS]
}
