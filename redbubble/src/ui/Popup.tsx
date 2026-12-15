/** The popup: what is going on and the buttons that fit it. Everything else is in the dashboard or the side panel. */
import { ExternalLink, Moon, PanelRight, Sun } from 'lucide-react';
import { Button, Notice, QualityBadge, StatusBadge } from './components';
import { isOpen, sessionName } from './describe';
import { BlockedPanel, ExportButtons, NewSnapshot, SessionControls, SessionSummary, TargetCard } from './session';
import { describeSync } from './sync-words';
import { openDashboard, openSidePanel, supportsSidePanel } from './tabs';
import { useTheme } from './theme';
import { useAction, useCollector } from './use-collector';

export function Popup() {
  const collector = useCollector('popup');
  const [busy, act] = useAction(collector);
  const [theme, toggleTheme] = useTheme();
  const { data, form, notice, setNotice } = collector;
  const session = data?.session ?? null;
  const open = isOpen(session);
  const status = session?.status;
  const next = data && form && <NewSnapshot data={data} act={act} busy={busy} form={form} setForm={collector.setForm} onOpenSettings={() => void openDashboard('settings')} />;

  return (
    <div className="space-y-2.5 p-3">
      <header className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2.5 dark:border-slate-800">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold tracking-tight">Merch Collector</h1>
          <StatusBadge status={open && status ? status : 'idle'} />
        </div>
        <div className="flex gap-1">
          <Button size="icon" onClick={toggleTheme} title="Light or dark" aria-label="Light or dark">{theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</Button>
          {supportsSidePanel() && (
            <Button size="icon" title="Open the side panel beside Redbubble" aria-label="Side panel" onClick={() => void openSidePanel().catch((error: Error) => setNotice({ type: 'error', text: error.message }))}>
              <PanelRight size={13} />
            </Button>
          )}
          <Button onClick={() => void openDashboard()}>Dashboard <ExternalLink size={11} aria-hidden /></Button>
        </div>
      </header>

      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      {!data || !form ? (
        <p className="py-6 text-center text-slate-500 dark:text-slate-400">Loading…</p>
      ) : (
        <>
          <BlockedPanel data={data} act={act} busy={busy} />
          <SessionControls data={data} act={act} busy={busy} wide />
          <TargetCard data={data} act={act} busy={busy} />
          {open ? (
            <details className="rounded border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
              <summary className="cursor-pointer font-medium">New snapshot</summary>
              <div className="mt-2.5">{next}</div>
            </details>
          ) : next}
          {session && (
            <section className="space-y-2.5 rounded border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center justify-between gap-2">
                <h2 className="truncate font-semibold">{sessionName(session)}</h2>
                <div className="flex gap-1">{!open && status && <StatusBadge status={status} />}<QualityBadge grade={session.quality_summary?.grade} /></div>
              </div>
              <SessionSummary session={session} />
              <div className="flex items-center justify-between gap-2">
                <button type="button" onClick={() => void openDashboard('collector')} className="text-slate-600 underline dark:text-slate-300">Pages and quality</button>
                <div className="flex gap-1.5"><ExportButtons session={session} settings={data.settings} act={act} busy={busy} /></div>
              </div>
            </section>
          )}
          <button type="button" onClick={() => void openDashboard('sync')} className="flex w-full items-center justify-between gap-2 text-left text-[11px] text-slate-500 dark:text-slate-400">
            <span className="truncate">{describeSync(data.sync)}</span><span className="shrink-0 underline">Sync</span>
          </button>
        </>
      )}
    </div>
  );
}
