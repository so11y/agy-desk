import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';

export type ButtonVariant = 'primary' | 'accent' | 'secondary' | 'ghost' | 'danger' | 'icon';
export type ButtonSize = 'sm' | 'md' | 'icon';

const VARIANT: Record<ButtonVariant, string> = {
  primary:
    'bg-[#1F2329] text-white hover:bg-[#323842] active:bg-[#111418]',
  accent:
    'bg-[#2563EB] text-white hover:bg-[#1D4ED8] active:bg-[#1E40AF]',
  secondary:
    'bg-[#F4F6F9] text-[#1F2329] border border-[#E5E7EB] hover:bg-[#EAECEF] active:bg-[#E2E6EC]',
  ghost:
    'bg-transparent text-[#4B5563] hover:bg-[#F1F3F5] hover:text-[#111827] active:bg-[#E5E7EB]',
  danger:
    'bg-[#DC2626] text-white hover:bg-[#B91C1C] active:bg-[#991B1B]',
  icon:
    'bg-transparent text-[#4B5563] hover:bg-[#F1F3F5] hover:text-[#111827] active:bg-[#E5E7EB]',
};

const SIZE: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-xs rounded-lg',
  md: 'h-8 px-3 text-xs rounded-xl',
  icon: 'w-7 h-7 rounded-full',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', className = '', type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 font-medium transition duration-150 cursor-pointer select-none active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/30 disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100 ${VARIANT[variant]} ${SIZE[size]} ${className}`}
      {...props}
    />
  );
});

interface TipProps {
  label: string;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
}

export function Tip({ label, children, side = 'bottom' }: TipProps) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="agy-tooltip z-[60] rounded-lg bg-[#1F2329] px-2 py-1 text-[11.5px] leading-tight text-white shadow-[0_6px_18px_rgba(15,23,42,0.22)] select-none pointer-events-none"
        >
          {label}
          <Tooltip.Arrow className="fill-[#1F2329]" width={8} height={4} />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
