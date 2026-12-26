import type { ILink, Terminal } from '@xterm/xterm'
import type { TranscriptLink } from './terminal-transcript-links'

export function showLoupistOscTooltip(text: string, tooltipEl: HTMLElement): boolean {
  if (!text.startsWith('loupist:')) {
    return false
  }
  tooltipEl.textContent = text
  tooltipEl.style.display = ''
  return true
}

export function createLoupistTranscriptLink(
  terminal: Terminal,
  link: TranscriptLink
): (ILink & { isBufferValid: () => boolean }) | null {
  if (!('href' in link)) {
    return null
  }
  const handler = terminal.options.linkHandler
  return {
    range: link.range,
    text: link.href,
    isBufferValid: link.isBufferValid,
    activate: (event) => {
      if (link.isBufferValid()) {
        handler?.activate(event, link.href, link.range)
      }
    },
    hover: (event) => handler?.hover?.(event, link.href, link.range),
    leave: (event) => handler?.leave?.(event, link.href, link.range)
  }
}
