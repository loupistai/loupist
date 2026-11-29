import * as React from "react"
import { Popover as PopoverPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

const SURFACE_CHANGE_EVENT = "loupist:surface-change"

function Popover({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const isOpen = open ?? uncontrolledOpen
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const handleOpenChange = React.useCallback((next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next)
    onOpenChangeRef.current?.(next)
  }, [open])

  React.useEffect(() => {
    if (!isOpen) return undefined
    const close = () => {
      if (open === undefined) setUncontrolledOpen(false)
      onOpenChangeRef.current?.(false)
    }
    window.addEventListener(SURFACE_CHANGE_EVENT, close)
    return () => window.removeEventListener(SURFACE_CHANGE_EVENT, close)
  }, [isOpen, open])

  return (
    <PopoverPrimitive.Root
      data-slot="popover"
      open={isOpen}
      onOpenChange={handleOpenChange}
      {...props}
    />
  )
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  className,
  align = "end",
  sideOffset = 6,
  onPointerDownOutside,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "z-[var(--gg-z-dialog)] w-80 origin-(--radix-popover-content-transform-origin) rounded-xl bg-popover p-4 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        onPointerDownOutside={(event) => {
          const content = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
          const { button, ctrlKey, target } = event.detail.originalEvent
          if (content?.getAttribute("data-state") === "closed") {
            event.preventDefault()
          } else if (button === 0 && !ctrlKey && target instanceof Element && content?.id) {
            const trigger = target.closest("[aria-controls]")
            if (trigger?.getAttribute("aria-controls") === content.id) event.preventDefault()
          }
          onPointerDownOutside?.(event)
        }}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}

export { Popover, PopoverTrigger, PopoverContent }
