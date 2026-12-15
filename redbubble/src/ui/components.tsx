/** Building blocks shared by the popup, the side panel and the dashboard. Same look as the Etsy Ads Collector. */
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';

type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'info';

const TONES: Record<Tone, string> = {
  neutral: 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
  good: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
  warn: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  bad: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  info: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-300',
};

export function Badge({ tone = 'neutral', title, children }: { tone?: Tone; title?: string; children: ReactNode }) {
  return (
    <span title={title} className={`inline-flex shrink-0 items-center whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase ${TONES[tone]}`}>
      {children}
    </span>
  );
}

const STATUS: Record<string, [Tone, string]> = {
  idle: ['neutral', 'Idle'],
  running: ['good', 'Running'],
  paused: ['warn', 'Paused'],
  paused_blocked: ['bad', 'Blocked'],
  completed: ['good', 'Completed'],
  failed: ['bad', 'Failed'],
};

export function StatusBadge({ status }: { status: string }) {
  const [tone, label] = STATUS[status] ?? ['neutral', status.replace(/_/g, ' ')];
  return <Badge tone={tone}>{label}</Badge>;
}

export function QualityBadge({ grade }: { grade: 'verified' | 'degraded' | 'invalid' | undefined }) {
  if (grade === 'verified') return <Badge tone="good" title="Every page passed the checks">Verified</Badge>;
  if (grade === 'degraded') return <Badge tone="warn" title="Some pages are missing or need a look">Degraded</Badge>;
  if (grade === 'invalid') return <Badge tone="bad" title="The ranking cannot be trusted">Invalid</Badge>;
  return <Badge title="Checked when the first page is saved">Pending</Badge>;
}

const BUTTON = 'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const VARIANTS = {
  primary: 'bg-slate-900 text-white hover:bg-slate-700 dark:bg-emerald-700 dark:hover:bg-emerald-600',
  secondary: 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800',
  warn: 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200 dark:hover:bg-amber-900/60',
  danger: 'border border-slate-300 bg-white text-rose-700 hover:bg-rose-50 dark:border-slate-700 dark:bg-slate-900 dark:text-rose-400 dark:hover:bg-rose-950/60',
  dangerSolid: 'bg-rose-600 text-white hover:bg-rose-700',
};
const SIZES = { md: 'px-3 py-1.5 text-xs', sm: 'px-2 py-1 text-[11px]', icon: 'p-1.5' };

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof VARIANTS;
  size?: keyof typeof SIZES;
}

export function Button({ variant = 'secondary', size = 'sm', type = 'button', className = '', ...rest }: ButtonProps) {
  return <button type={type} className={`${BUTTON} ${VARIANTS[variant]} ${SIZES[size]} ${className}`} {...rest} />;
}

/** Asks once more in place. Goes back by itself when the person does something else. */
export function ConfirmButton({ label, confirmLabel, onConfirm, disabled, title }: {
  label: ReactNode; confirmLabel: string; onConfirm: () => void; disabled?: boolean; title?: string;
}) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return undefined;
    const timer = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(timer);
  }, [asking]);
  if (!asking) return <Button variant="danger" disabled={disabled} title={title} aria-label={title} onClick={() => setAsking(true)}>{label}</Button>;
  return (
    <span className="inline-flex gap-1">
      <Button variant="dangerSolid" autoFocus disabled={disabled} onClick={() => { setAsking(false); onConfirm(); }}>{confirmLabel}</Button>
      <Button onClick={() => setAsking(false)}>Cancel</Button>
    </span>
  );
}

export function Card({ title, note, aside, children, flush = false }: {
  title?: ReactNode; note?: ReactNode; aside?: ReactNode; children?: ReactNode; flush?: boolean;
}) {
  return (
    <section className="rounded border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      {(title || aside) && (
        <div className={`flex flex-wrap items-center justify-between gap-2 px-3.5 ${flush ? 'border-b border-slate-200 py-2.5 dark:border-slate-800' : 'pt-3'}`}>
          <div className="min-w-0">
            {title && <h3 className="text-[13px] font-semibold">{title}</h3>}
            {note && <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{note}</p>}
          </div>
          {aside}
        </div>
      )}
      {children !== undefined && <div className={flush ? '' : 'space-y-3 p-3.5'}>{children}</div>}
    </section>
  );
}

export function Kpi({ label, value, sub, tone = 'default' }: {
  label: string; value: ReactNode; sub?: ReactNode; tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  const color = {
    default: '', good: 'text-emerald-700 dark:text-emerald-400', warn: 'text-amber-700 dark:text-amber-400', bad: 'text-rose-700 dark:text-rose-400',
  }[tone];
  return (
    <div className="min-w-0 rounded border border-slate-200 bg-white px-2.5 py-2 dark:border-slate-800 dark:bg-slate-900">
      <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`truncate text-base font-semibold leading-tight tabular-nums ${color}`} title={typeof value === 'string' ? value : undefined}>{value}</div>
      {sub && <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">{sub}</div>}
    </div>
  );
}

export function ProgressBar({ label, current, target }: { label: string; current: number; target: number }) {
  const percent = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0;
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="truncate font-medium text-slate-600 dark:text-slate-300">{label}</span>
        <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">{current} / {target} ({percent}%)</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded bg-slate-200 dark:bg-slate-800">
        <div className="h-full bg-slate-900 transition-all duration-300 dark:bg-emerald-500" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

const CONTROL = 'w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 disabled:bg-slate-100 disabled:text-slate-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:disabled:bg-slate-800';

export function Field({ label, hint, children, className = '' }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className="mb-1 block font-medium text-slate-600 dark:text-slate-300">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-slate-500 dark:text-slate-400">{hint}</span>}
    </label>
  );
}
export function Input({ mono, ...rest }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) {
  return <input {...rest} className={`${CONTROL} ${mono ? 'font-mono' : 'tabular-nums'}`} />;
}
export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={CONTROL} />;
}
export const TEXTAREA = `${CONTROL} font-mono`;

export function Check({ children, ...rest }: InputHTMLAttributes<HTMLInputElement> & { children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 text-slate-700 dark:text-slate-300">
      <input type="checkbox" className="mt-0.5 shrink-0 accent-slate-900 dark:accent-emerald-500" {...rest} />
      <span>{children}</span>
    </label>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">{children}</div>;
}

export interface NoticeState { type: 'success' | 'error' | 'info'; text: string }

export function Notice({ notice, onDismiss }: { notice: NoticeState | null; onDismiss: () => void }) {
  if (!notice) return null;
  const Icon = notice.type === 'error' ? AlertTriangle : notice.type === 'success' ? CheckCircle2 : Info;
  const tone = { error: TONES.bad, success: TONES.good, info: TONES.info }[notice.type];
  return (
    <div role={notice.type === 'error' ? 'alert' : 'status'} className={`flex items-start gap-2 rounded border px-3 py-2 ${tone}`}>
      <Icon size={14} className="mt-px shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 rounded opacity-70 hover:opacity-100"><X size={14} /></button>
    </div>
  );
}
