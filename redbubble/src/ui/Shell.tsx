/** The dashboard and the side panel: one app. Wide pages get the sidebar, narrow ones a row of tabs. */
import { Activity, Archive, CalendarClock, ExternalLink, FileText, Moon, RefreshCw, RefreshCcwDot, Settings, Sun, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { Button, Card, Notice, StatusBadge } from './components';
import { completedPages, isOpen, sessionName } from './describe';
import { LogsSection } from './LogsSection';
import { SchedulesSection } from './SchedulesSection';
import { BlockedPanel, NewSnapshot, SessionCard, SessionControls, TargetCard } from './session';
import { SettingsSection, useSettingsDraft } from './SettingsSection';
import { SnapshotsSection } from './SnapshotsSection';
import { SyncSection } from './SyncSection';
import { describeSync } from './sync-words';
import { openDashboard, type Surface } from './tabs';
import { useTheme } from './theme';
import { useAction, useCollector } from './use-collector';
import { formatBytes } from './utils';

const SECTIONS: Array<{ id: string; label: string; icon: LucideIcon }> = [
  { id: 'collector', label: 'Collector', icon: Activity },
  { id: 'schedule', label: 'Schedules', icon: CalendarClock },
  { id: 'history', label: 'Snapshots', icon: Archive },
  { id: 'sync', label: 'Sync', icon: RefreshCcwDot },
  { id: 'logs', label: 'Logs', icon: FileText },
  { id: 'settings', label: 'Settings', icon: Settings },
];

function firstSection(): string {
  const asked = new URLSearchParams(window.location.search).get('tab');
  return SECTIONS.some(({ id }) => id === asked) ? asked! : 'collector';
}

export function Shell({ surface }: { surface: Exclude<Surface, 'popup'> }) {
  const [section, setSection] = useState(firstSection);
  const collector = useCollector(surface);
  const [busy, act] = useAction(collector);
  const [theme, toggleTheme] = useTheme();
  const { data, form, setForm, notice, setNotice, reload } = collector;
  const settings = useSettingsDraft(data?.settings ?? null);

  const goTo = (id: string) => {
    setSection(id);
    // Keeps the section when the page is reloaded.
    window.history.replaceState(null, '', `?tab=${id}`);
    void reload();
  };

  if (!data || !form) {
    return (
      <div className="space-y-3 p-5 text-slate-500 dark:text-slate-400">
        <Notice notice={notice} onDismiss={() => setNotice(null)} />
        Loading…
      </div>
    );
  }

  const { session } = data;
  const open = isOpen(session);
  const status = <StatusBadge status={open ? session.status : 'idle'} />;
  const common = { data, act, busy };
  const nav = (wide: boolean) => SECTIONS.map(({ id, label, icon: Icon }) => {
    const active = section === id;
    return (
      <button key={id} type="button" aria-current={active ? 'page' : undefined} onClick={() => goTo(id)}
        className={`relative flex items-center rounded font-medium transition-colors ${wide ? 'w-full gap-2 px-2.5 py-1.5' : 'min-w-0 flex-col gap-0.5 px-0.5 py-1.5 text-[10px]'} ${
          active ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-emerald-400' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800/60'}`}>
        <Icon size={14} className="shrink-0" aria-hidden />
        <span className="max-w-full truncate">{label}</span>
        {id === 'settings' && settings.dirty && <span title="Unsaved changes" className={`h-2 w-2 rounded-full bg-amber-500 ${wide ? 'ml-auto' : 'absolute right-1 top-1'}`} />}
      </button>
    );
  });

  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-52 shrink-0 flex-col justify-between border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 md:flex">
        <div>
          <div className="space-y-1 border-b border-slate-200 p-3.5 dark:border-slate-800">
            <div className="text-sm font-semibold tracking-tight">Merch Collector</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Redbubble · v{chrome.runtime.getManifest().version}</div>
            <div className="pt-1">{status}</div>
          </div>
          <nav aria-label="Sections" className="space-y-0.5 p-2">{nav(true)}</nav>
        </div>
        <div className="space-y-0.5 border-t border-slate-200 p-3 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <div>Snapshots: {data.diagnostics.sessionCount.toLocaleString()}</div>
          <div>Products: {data.diagnostics.observationCount.toLocaleString()}</div>
          <div>Storage: {formatBytes(data.diagnostics.usageBytes)}</div>
          <div>{describeSync(data.sync)}</div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="sticky top-0 z-10 border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <header className="flex min-h-12 items-center justify-between gap-2 px-3 py-1.5 md:px-5">
            <div className="flex min-w-0 items-baseline gap-2">
              <h1 className="shrink-0 text-sm font-semibold">
                <span className="md:hidden">Merch Collector</span>
                <span className="hidden md:inline">{SECTIONS.find(({ id }) => id === section)?.label}</span>
              </h1>
              <span className="self-center md:hidden">{status}</span>
              {open && <span className="hidden truncate text-slate-500 dark:text-slate-400 md:inline">{sessionName(session)} · {completedPages(session)} of {session.target_pages} pages</span>}
            </div>
            <div className="flex items-center gap-1.5">
              <div className="hidden md:block"><SessionControls {...common} /></div>
              <Button size="icon" title="Refresh" aria-label="Refresh" onClick={() => void reload()}><RefreshCw size={13} /></Button>
              <Button size="icon" title="Light or dark" aria-label="Light or dark" onClick={toggleTheme}>{theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</Button>
              {surface === 'sidepanel' && <Button size="icon" title="Open the dashboard" aria-label="Open the dashboard" onClick={() => void openDashboard(section)}><ExternalLink size={13} /></Button>}
            </div>
          </header>
          <nav aria-label="Sections" className="grid grid-cols-6 gap-0.5 px-1.5 pb-1.5 md:hidden">{nav(false)}</nav>
          {open && <div className="px-3 pb-2 md:hidden"><SessionControls {...common} wide /></div>}
        </div>

        <main className="w-full max-w-6xl space-y-3 p-3 md:space-y-4 md:p-5">
          <Notice notice={notice} onDismiss={() => setNotice(null)} />
          <BlockedPanel {...common} />
          {section === 'collector' && (
            <>
              <div className="grid items-start gap-3 md:gap-4 lg:grid-cols-2">
                <TargetCard {...common} />
                <Card title="New snapshot"><NewSnapshot {...common} form={form} setForm={setForm} onOpenSettings={() => goTo('settings')} /></Card>
              </div>
              <SessionCard {...common} />
            </>
          )}
          {section === 'schedule' && <SchedulesSection {...common} onStarted={() => goTo('collector')} />}
          {section === 'history' && <SnapshotsSection {...common} onOpen={() => goTo('collector')} />}
          {section === 'sync' && <SyncSection collector={collector} />}
          {section === 'logs' && <LogsSection collector={collector} />}
          {section === 'settings' && <SettingsSection {...common} draft={settings} setForm={setForm} />}
        </main>
      </div>
    </div>
  );
}
