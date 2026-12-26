export function observeChart(
  node: HTMLElement,
  onResize: (widthChanged: boolean) => void,
  onTheme: () => void
) {
  let lastWidth = node.clientWidth
  let lastHeight = node.clientHeight
  let shown = true
  let pendingTheme = false
  const resize = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = node
    if (!shown || !width || !height || (width === lastWidth && height === lastHeight)) {
      return
    }
    const widthChanged = width !== lastWidth
    lastWidth = width
    lastHeight = height
    onResize(widthChanged)
  })
  resize.observe(node)
  const theme = new MutationObserver(() => {
    if (shown) {
      onTheme()
    } else {
      pendingTheme = true
    }
  })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })

  return {
    visible(value: boolean) {
      shown = value
      if (!shown) {
        resize.disconnect()
        return
      }
      resize.observe(node)
      if (pendingTheme) {
        pendingTheme = false
        onTheme()
      }
    },
    disconnect() {
      theme.disconnect()
      resize.disconnect()
    }
  }
}
