import {
  BookOpen,
  ChartNoAxesCombined,
  LineChart,
  ListChecks,
  Network,
  SlidersHorizontal,
  Telescope,
  Wallet,
  type LucideIcon
} from 'lucide-react'
import type { WorkspaceObjectKind } from './workspace-object-ref'

const WORKSPACE_OBJECT_ICONS: Record<WorkspaceObjectKind, LucideIcon> = {
  chart: LineChart,
  world: Network,
  knowledge: BookOpen,
  portfolio: Wallet,
  watchlist: ListChecks,
  lens: Telescope,
  setup: SlidersHorizontal
}

export function workspaceObjectIcon(kind: WorkspaceObjectKind | null | undefined): LucideIcon {
  return kind ? (WORKSPACE_OBJECT_ICONS[kind] ?? ChartNoAxesCombined) : ChartNoAxesCombined
}

export function WorkspaceObjectIcon({
  kind,
  className
}: {
  kind: WorkspaceObjectKind | null | undefined
  className?: string
}): React.JSX.Element {
  switch (kind) {
    case 'chart':
      return <LineChart className={className} />
    case 'world':
      return <Network className={className} />
    case 'knowledge':
      return <BookOpen className={className} />
    case 'portfolio':
      return <Wallet className={className} />
    case 'watchlist':
      return <ListChecks className={className} />
    case 'lens':
      return <Telescope className={className} />
    case 'setup':
      return <SlidersHorizontal className={className} />
    case null:
    case undefined:
      return <ChartNoAxesCombined className={className} />
  }
}
