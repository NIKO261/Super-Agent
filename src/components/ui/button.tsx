import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ButtonHTMLAttributes } from 'react'
import { cn } from '../../lib/cn'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-[13px] font-medium transition disabled:pointer-events-none disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
  {
    variants: {
      variant: {
        default: 'bg-[var(--accent)] text-[var(--accent-ink)] hover:brightness-105',
        ghost: 'bg-transparent text-[var(--text)] hover:bg-white/6',
        outline: 'border border-[var(--line)] bg-transparent text-[var(--text)] hover:bg-white/5',
        danger: 'bg-[#2a2a2a] text-[#f3f3f3] hover:bg-[#3a3a3a]',
      },
      size: {
        default: 'h-8 px-3',
        sm: 'h-7 px-2 text-[12px]',
        icon: 'size-7',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button'
  return <Comp className={cn(buttonVariants({ variant, size }), className)} type={asChild ? undefined : type} {...props} />
}
