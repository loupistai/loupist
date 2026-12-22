// @protected-copy scope=file
import { Component, type ReactNode } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'

export class LensMarkdownBoundary extends Component<{
  children: ReactNode
  onFailure: () => void
}> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch() {
    this.props.onFailure()
    toast.warning(
      translate('investment.lens.keepMarkdown', 'Use Markdown to keep all formatting on this page.')
    )
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}
