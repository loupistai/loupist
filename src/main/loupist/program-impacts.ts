import type { Active } from './program-launch'
export function programImpacts(active: ReadonlyMap<string, Active>) {
  return {
    impacts: () =>
      [...active.values()].flatMap(({ item, child, digest }) =>
        child && (item.kind === 'scheduled' || item.approvedDigest !== digest)
          ? [
              {
                severity: 'confirm-interrupt' as const,
                code: item.kind === 'scheduled' ? ('scheduled' as const) : ('daemon' as const),
                label: item.name,
                id: `${item.id}:${item.revision}:${item.processId}`
              }
            ]
          : []
      ),
    daemons: () =>
      [...active.values()].filter(
        ({ item, child, digest }) =>
          item.kind === 'daemon' && child && item.approvedDigest === digest && !item.pausedDigest
      )
  }
}
