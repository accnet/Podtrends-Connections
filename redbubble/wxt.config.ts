import { defineConfig } from 'wxt';

export default defineConfig({
  manifestVersion: 3,
  vite: () => ({ esbuild: { jsx: 'automatic' } }),
  manifest: ({ browser }) => {
    const baseManifest: Record<string, unknown> = {
      name: 'Merch Collector',
      description:
        'Collect verifiable Redbubble Trending ranking snapshots for Merch Research with quality validation, 24/7 scheduling, and CSV/ZIP export.',
      version: '1.3.0',
      permissions:
        browser === 'firefox'
          ? ['storage', 'tabs', 'activeTab', 'alarms', 'downloads']
          : ['storage', 'tabs', 'activeTab', 'sidePanel', 'alarms', 'downloads'],
      host_permissions: ['*://*.redbubble.com/*', 'http://localhost/*', 'http://127.0.0.1/*'],
      // Merch Research can live on any host. The extension asks for that one host when a person connects to it.
      optional_host_permissions: ['https://*/*', 'http://*/*'],
    };

    if (browser === 'firefox') {
      baseManifest.browser_specific_settings = {
        gecko: {
          id: 'merch-collector@merch-research.local',
          // optional_host_permissions needs 128.
          strict_min_version: '128.0',
        },
      };
    }

    return baseManifest;
  },
});
