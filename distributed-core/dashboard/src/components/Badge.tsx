const variants = { default: 'bg-gray-700/50 text-gray-300', success: 'bg-emerald-500/15 text-emerald-400', warning: 'bg-amber-500/15 text-amber-400', danger: 'bg-red-500/15 text-red-400', info: 'bg-blue-500/15 text-blue-400' };

export function Badge({ variant = 'default', children }: { variant?: keyof typeof variants; children: string }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${variants[variant]}`}>{children}</span>;
}
