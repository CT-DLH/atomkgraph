// shadcn/ui Tooltip（精简版）：折叠态下给图标按钮提示。
import * as React from 'react'
import { cn } from '../../lib/utils.js'

interface TooltipProps {
  content: string
  children: React.ReactNode
  side?: 'right' | 'top'
  className?: string
}

/** 轻量 tooltip：CSS hover 实现，无需 Radix。 */
export function Tooltip({ content, children, side = 'right', className }: TooltipProps) {
  return (
    <span className={cn('group/tt relative inline-flex', className)}>
      {children}
      <span
        role="tooltip"
        className={cn(
          'pointer-events-none absolute z-50 hidden whitespace-nowrap rounded-md border border-input bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md group-hover/tt:block',
          side === 'right' && 'left-full top-1/2 ml-2 -translate-y-1/2',
          side === 'top' && 'bottom-full left-1/2 mb-2 -translate-x-1/2',
        )}
      >
        {content}
      </span>
    </span>
  )
}
