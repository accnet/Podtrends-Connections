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
    `Timed out waiting for "${String(expected)}". Current DOM text: "${(el.textContent ?? '').slice(0, 360)}"`
  );
}

describe('UI Integration V1.2: Popup & 8-Tab Operational Dashboard', () => {
  let container: HTMLDivElement;
  let root: ReactDOM.Root;

  beforeEach(async () => {
    await resetDatabaseForTesting();
    await saveSettings({
      simulation_fixture_mode: true,
      daily_page_budget: 15,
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

  it('renders Popup V1.2 telemetry (no Factory Reset in popup), toggles Dark mode, starts Deep Scan, and stops cleanly', async () => {
    await act(async () => {
      root.render(<PopupApp />);
    });

    await waitForMatch(container, 'Daily Unique Ads Target');
    expect(container.textContent).toContain('Etsy Ads Collector');
    expect(container.textContent).toContain('Unique Ads Today');
    expect(container.textContent).toContain('Local Only');
    expect(container.textContent).toContain('Projected yield:');
    expect(container.textContent).not.toContain('Factory Reset');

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

    // Click Start Deep Scan in dry-run fixture mode
    const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Deep Scan')
    )!;
    expect(startBtn).toBeTruthy();

    await act(async () => {
      startBtn.click();
    });

    await waitForMatch(container, 'Session #1');
    await waitForMatch(container, /Raw:\s*[1-9]\d*/);

    // Stop scan via Popup button
    const stopBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Stop')
    )!;
    await act(async () => {
      stopBtn.click();
    });
    await waitForMatch(container, /STOPPED|STOPPING/i);
  });

  it('renders all 8 Dashboard V1.2 tabs, 5 POD Scan Target groups, Reset & Maintenance settings, and Collected Ads thumbnails', async () => {
    await act(async () => {
      root.render(<DashboardApp />);
    });

    await waitForMatch(container, 'Expected Max Raw:');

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
    expect(container.textContent).toContain('Image Coverage');

    // Switch to Scan Targets tab and verify 19 POD targets across 5 groups (incl. Custom Targets)
    const targetsNav = Array.from(container.querySelectorAll('aside nav button')).find((b) =>
      b.textContent?.includes('Scan Targets')
    ) as HTMLButtonElement;
    await act(async () => {
      targetsNav.click();
    });

    await waitForMatch(container, 'Showing 19 of 19 targets (10 enabled)');
    expect(container.textContent).toContain('Clothing (5)');
    expect(container.textContent).toContain('Home & Living (6)');
    expect(container.textContent).toContain('Accessories (3)');
    expect(container.textContent).toContain('Art & Other POD (5)');
    expect(container.textContent).toContain('Custom Targets (0)');
    expect(container.textContent).toContain('Tumblers');

    // "Use Core POD" asks first, names what it changes, then leaves only the core groups on
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
    await act(async () => button('Use Core POD').click());
    expect(container.textContent).toContain('is turned off but not deleted');
    expect(container.textContent).toContain('Showing 19 of 19 targets (10 enabled)');
    await act(async () => button('Apply Core POD').click());
    await waitForMatch(container, 'Showing 19 of 19 targets (6 enabled)');
    expect(container.querySelector('[role="dialog"][aria-label="Use Core POD"]')).toBeNull();
    expect(container.textContent).toMatch(/Ornaments.*?(In|Off) season/);

    // Switch to Settings -> 10. Advanced and verify Reset & Maintenance section
    const settingsNav = Array.from(container.querySelectorAll('aside nav button')).find((b) =>
      b.textContent?.includes('Settings')
    ) as HTMLButtonElement;
    await act(async () => {
      settingsNav.click();
    });
    await waitForMatch(container, '10. Advanced');
    const advBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('10. Advanced')
    ) as HTMLButtonElement;
    await act(async () => {
      advBtn.click();
    });
    await waitForMatch(container, 'Reset & Maintenance');
    expect(container.textContent).toContain('A. Reset Settings');
    expect(container.textContent).toContain('B. Clear Collection Data');
    expect(container.textContent).toContain('C. Factory Reset');

    // Start a dry-run Deep Scan from Dashboard top bar and inspect Collected Ads thumbnails
    const startBtn = Array.from(container.querySelectorAll('header button')).find((b) =>
      b.textContent?.includes('Start Deep Scan')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });

    await waitForMatch(container, /Master Listings:\s*[1-9]\d*/);

    const adsNav = Array.from(container.querySelectorAll('aside nav button')).find((b) =>
      b.textContent?.includes('Collected Ads')
    ) as HTMLButtonElement;
    await act(async () => {
      adsNav.click();
    });

    await waitForMatch(container, /Sponsored Design #\d+/);
    const lazyThumb = container.querySelector('table img[loading="lazy"]');
    expect(lazyThumb).toBeTruthy();
  });
});
