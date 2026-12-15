import { defineConfig } from 'wxt';

export default defineConfig({
  manifestVersion: 3,
  manifest: ({ browser }) => {
    const baseManifest: Record<string, unknown> = {
      name: 'Merch Collector',
      description:
        'Collect verifiable Redbubble Trending ranking snapshots for Merch Research with quality validation, 24/7 scheduling, and CSV/ZIP export.',
      version: '1.1.0',
      permissions:
        browser === 'firefox'
          ? ['storage', 'tabs', 'activeTab', 'alarms', 'downloads']
          : ['storage', 'tabs', 'activeTab', 'sidePanel', 'alarms', 'downloads'],
      host_permissions: ['*://*.redbubble.com/*'],
    };

    if (browser === 'firefox') {
      baseManifest.browser_specific_settings = {
        gecko: {
          id: 'merch-collector@merch-research.local',
          strict_min_version: '109.0',
        },
      };
    }

    return baseManifest;
  },
});
