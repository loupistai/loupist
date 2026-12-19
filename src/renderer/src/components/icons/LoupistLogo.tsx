import type { SVGProps } from 'react'
import loupistIconUrl from '../../../../../resources/icon.png'
import { LOUPIST_MARK_PATH } from '../../../../shared/loupist/mark'

export function LoupistAppIcon({
  className,
  alt = '',
  'aria-hidden': ariaHidden
}: {
  className?: string
  alt?: string
  'aria-hidden'?: boolean | 'true' | 'false'
}): React.JSX.Element {
  return <img src={loupistIconUrl} alt={alt} aria-hidden={ariaHidden} className={className} />
}

export function LoupistMark(props: SVGProps<SVGSVGElement>): React.JSX.Element {
  return (
    <svg viewBox="0 0 64 64" fill="currentColor" xmlns="http://www.w3.org/2000/svg" {...props}>
      <path fillRule="evenodd" d={LOUPIST_MARK_PATH} />
    </svg>
  )
}
