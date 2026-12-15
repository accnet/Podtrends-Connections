import { useState } from 'react';
import type { ActivityLogEntry } from '../types/models';
import { Badge, Button, Card, Check, Empty } from './components';
import type { Collector } from './use-collector';
import { formatDateTime, formatShortTime } from './utils';

const FILTERS: Array<[string, (entry: ActivityLogEntry) => boolean]> = [
  ['All', () => true],
  ['Warnings & errors', ({ level }) => level === 'warn' || level === 'error'],
  ['Quality', ({ category }) => category === 'quality' || category === 'validation'],
  ['Extraction', ({ category }) => category === 'extraction'],
  ['Scheduler', ({ category }) => category === 'scheduler'],
];
const TONE = { error: 'bad', warn: 'warn', success: 'good', info: 'neutral' } as const;

function LogRow({ entry }: { entry: ActivityLogEntry }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3.5 py-2">
      <div className="flex items-start gap-2">
        <time dateTime={entry.timestamp} title={formatDateTime(entry.timestamp)} className="shrink-0 py-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">{formatShortTime(entry.timestamp)}</time>
        <span className="w-14 shrink-0"><Badge tone={TONE[entry.level]}>{entry.level}</Badge></span>
        <div className="min-w-0 flex-1 py-0.5">
          <span className="break-words">{entry.message}</span>
          <span className="ml-2 text-[11px] text-slate-500 dark:text-slate-400">{[entry.category, entry.page && `page ${entry.page}`].filter(Boolean).join(' · ')}</span>
        </div>
        {entry.details && <Button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Details'}</Button>}
      </div>
      {open && <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] dark:border-slate-800 dark:bg-slate-950">{entry.details}</pre>}
    </li>
  );
}

export function LogsSection({ collector: { data, logsOfSessionOnly, setLogsOfSessionOnly } }: { collector: Collector }) {
  const [filter, setFilter] = useState(0);
  const shown = (data?.logs ?? []).filter(FILTERS[filter]![1]);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Filter" className="flex flex-wrap gap-1">
          {FILTERS.map(([label], index) => <Button key={label} aria-pressed={filter === index} variant={filter === index ? 'primary' : 'secondary'} onClick={() => setFilter(index)}>{label}</Button>)}
        </div>
        <Check checked={logsOfSessionOnly} onChange={(event) => setLogsOfSessionOnly(event.target.checked)}>Open snapshot only</Check>
      </div>
      <Card flush>{shown.length === 0 ? <Empty>No event here.</Empty> : <ul className="divide-y divide-slate-100 dark:divide-slate-800">{shown.map((entry, index) => <LogRow key={entry.id ?? index} entry={entry} />)}</ul>}</Card>
    </>
  );
}
