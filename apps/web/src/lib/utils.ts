// shadcn/ui 通用工具：合并 className（clsx 条件拼接 + tailwind-merge 去冲突）。
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
