import React from 'react';
import ReactDOM from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DashboardApp } from '../../src/entrypoints/dashboard/DashboardApp';
import { PopupApp } from '../../src/entrypoints/popup/PopupApp';
import { resetDatabaseForTesting } from '../../src/storage/db';
import { saveSettings } from '../../src/storage/repositories';
import { sendCollectorCommand } from '../../src/ui/rpc-client';

async function waitForMatch(
  el: HTMLElement,
  expected: string | RegExp,
  timeoutMs = 6000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = el.textContent ?? '';
    const matched =
      typeof expected === 'string' ? text.includes(expected) : expected.test(text);
    if (matched) {
      return;
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
  }
  throw new Error(
    `Timed out waiting for "${String(expected)}". Current DOM text: "${(el.textContent ?? '').slice(0, 320)}"`
  );
}

describe('UI Integration: Popup & 8-Tab Full Dashboard', () => {
  let container: HTMLDivElement;
  let root: ReactDOM.Root;

  beforeEach(async () => {
    await resetDatabaseForTesting();
    await saveSettings({
      simulation_fixture_mode: true,
      daily_page_budget: 5,
      daily_unique_ads_target: 1000,
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
  });

  afterEach(async () => {
    await sendCollectorCommand({ type: 'STOP_SCAN' }).catch(() => undefined);
    await act(async () => {
      root.unmount();
      await new Promise((r) => setTimeout(r, 30));
    });
    container.remove();
    document.documentElement.classList.remove('dark');
  });

  it('renders Popup telemetry, toggles Dark mode, starts a dry-run round, and stops cleanly', async () => {
    await act(async () => {
      root.render(<PopupApp />);
    });

    await waitForMatch(container, 'Daily Unique Ads Target');
    expect(container.textContent).toContain('Etsy Ads Collector');
    expect(container.textContent).toContain('Unique Ads Today');

    // Toggle dark theme
    const themeBtn = container.querySelector(
      'button[title="Toggle Light/Dark theme"]'
    ) as HTMLButtonElement;
    expect(themeBtn).toBeTruthy();
    await act(async () => {
      themeBtn.click();
    });

    const deadline = Date.now() + 3000;
    while (!document.documentElement.classList.contains('dark') && Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
    }
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    // Click Start Collection Round in dry-run fixture mode
    const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Collection Round')
    )!;
    expect(startBtn).toBeTruthy();

    await act(async () => {
      startBtn.click();
    });

    await waitForMatch(container, 'Round #1');
    await waitForMatch(container, /Raw:\s*[1-9]\d*/);

    // Stop scan via Popup button
    const stopBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Stop')
    )!;
    await act(async () => {
      stopBtn.click();
    });
    await waitForMatch(container, 'STOPPED');
  });

  it('renders all 8 Dashboard navigation tabs and displays 21 POD categories and collected ads', async () => {
    await act(async () => {
      root.render(<DashboardApp />);
    });

    await waitForMatch(container, 'Hourly Ad Collection');

    const navLabels = [
      'Overview',
      'Scan Targets',
      'Scan Queue',
      'Collected Ads',
      'Scan History',
      'Sync & Export',
      'Logs',
      'Settings',
    ];
    for (const label of navLabels) {
      expect(container.textContent).toContain(label);
    }

    // Switch to Scan Targets tab and verify 21 POD targets loaded
    const targetsNav = Array.from(container.querySelectorAll('aside nav button')).find((b) =>
      b.textContent?.includes('Scan Targets')
    ) as HTMLButtonElement;
    await act(async () => {
      targetsNav.click();
    });

    await waitForMatch(container, 'Showing 21 of 21 targets');
    expect(container.textContent).toContain('T-shirts');
    expect(container.textContent).toContain('Greeting Cards');

    // Run a dry-run round from Dashboard top bar and inspect Collected Ads tab
    const startRoundBtn = Array.from(container.querySelectorAll('header button')).find((b) =>
      b.textContent?.includes('Start Round')
    ) as HTMLButtonElement;
    await act(async () => {
      startRoundBtn.click();
    });

    await waitForMatch(container, /Master IDs:\s*[1-9]\d*/);

    const adsNav = Array.from(container.querySelectorAll('aside nav button')).find((b) =>
      b.textContent?.includes('Collected Ads')
    ) as HTMLButtonElement;
    await act(async () => {
      adsNav.click();
    });

    await waitForMatch(container, 'T-shirts Sponsored Design #1');
  });
});
