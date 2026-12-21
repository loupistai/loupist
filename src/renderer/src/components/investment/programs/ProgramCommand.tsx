// @protected-copy scope=file
import { useTranslate } from '@/i18n/use-translate'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Badge } from '../../ui/badge'
import { labels } from './ProgramForm'
import { ProgramConnection } from './ProgramConnection'

export function ProgramCommand({ p }: { p: Program }) {
  const t = useTranslate()
  const words = labels(t)
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {p.mode && (
          <Badge variant={p.mode === 'live' ? 'destructive' : 'secondary'}>{words[p.mode]}</Badge>
        )}
        <span>{words[p.kind]}</span>
        {p.schedule && <span className="font-mono wrap-anywhere">{p.schedule}</span>}
        {p.cwd !== '.' && (
          <span className="wrap-anywhere">
            {t('investment.programs.cwd', 'Working folder in this workspace')}{' '}
            <code className="font-mono whitespace-pre-wrap">{p.cwd}</code>
          </span>
        )}
      </div>
      <code className="block max-h-24 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground [overflow-wrap:anywhere] scrollbar-sleek">
        {[p.command, ...p.args]
          .map((arg) => (/^[\w./-]+$/.test(arg) ? arg : JSON.stringify(arg)))
          .join(' ')}
      </code>
      <p className="text-muted-foreground">
        {p.autoStart
          ? t('investment.programs.approved', 'Approved files are checked before each start.')
          : p.mutable !== false
            ? t(
                'investment.programs.mutable',
                'The program or its dependencies can change. Review each run before it starts.'
              )
            : t(
                'investment.programs.pinned',
                'Changes to this file need your approval. Imported files can still change.'
              )}
      </p>
      <ProgramConnection p={p} />
    </div>
  )
}
