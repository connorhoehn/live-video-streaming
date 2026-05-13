import type { ReactNode, HTMLAttributes } from 'react';

interface CardProps extends HTMLAttributes<HTMLDivElement> { children: ReactNode; className?: string }

export function Card({ children, className = '', ...rest }: CardProps) {
  return <div className={`rounded-xl border border-gray-800 bg-surface-1 p-5 ${className}`} {...rest}>{children}</div>;
}

export function StatCard({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return <Card><p className="text-xs font-medium uppercase tracking-wider text-gray-500">{label}</p><p className="mt-1 text-2xl font-bold text-gray-100">{value}</p>{sub && <p className="mt-1 text-xs text-gray-500">{sub}</p>}</Card>;
}
