import type React from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'

/** Dev builds carry a long build suffix; the semver must stay whole, so only the suffix truncates. */
function splitVersion(version: string | null): { semver: string; suffix: string } {
  if (!version) {
    return { semver: '…', suffix: '' }
  }
  const dash = version.indexOf('-')
  return dash === -1
    ? { semver: version, suffix: '' }
    : { semver: version.slice(0, dash), suffix: version.slice(dash) }
}

export function UpdateStatusRowLayout({
  appVersion,
  iconUrl,
  children,
  actions,
  details
}: {
  appVersion: string | null
  iconUrl: string
  children: React.ReactNode
  actions: React.ReactNode
  details?: React.ReactNode
}) {
  const t = useTranslate()
  const hasAction = !!actions
  const version = splitVersion(appVersion)
  return (
    <div className="@container/about-status">
      {/* A tighter gap on the 256px card keeps the version clear of the widest action, Skip delay. */}
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 @max-xs/about-status:gap-x-2">
        <img
          src={iconUrl}
          alt=""
          aria-hidden
          className="col-start-1 row-start-1 row-end-3 size-7 rounded-md"
        />
        <div
          title={version.suffix ? (appVersion ?? undefined) : undefined}
          className={cn(
            'col-start-2 row-start-1 flex min-w-0 text-sm font-medium',
            !hasAction && 'col-end-4',
            '@max-sm/about-status:col-end-4'
          )}
        >
          <span className="shrink-0">
            {t('settings.general.about.version', 'Loupist {{version}}', {
              version: version.semver
            })}
          </span>
          {version.suffix ? <span className="min-w-0 truncate">{version.suffix}</span> : null}
        </div>
        <div
          className={cn(
            'col-start-2 row-start-2 min-w-0 self-start',
            !hasAction && 'col-end-4',
            '@max-sm/about-status:col-end-4'
          )}
        >
          {children}
        </div>
        {hasAction ? (
          <div
            className={cn(
              'col-start-3 row-start-1 row-end-3 flex items-center gap-3',
              '@max-sm/about-status:col-span-full @max-sm/about-status:row-start-3 @max-sm/about-status:row-end-4 @max-sm/about-status:mt-2 @max-sm/about-status:flex-wrap'
            )}
          >
            {actions}
          </div>
        ) : null}
      </div>
      {details}
    </div>
  )
}
