import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  outDir: 'dist',
  modules: ['@wxt-dev/module-react'],
  manifest: ({ browser, manifestVersion }) => ({
    name: 'Etsy Ads Collector',
    short_name: 'EtsyAds',
    description:
      'Collect advertised Etsy listing IDs and ad context for Merch Research across POD categories.',
    version: '1.4.0',
    permissions: ['storage', 'alarms', 'tabs', 'downloads'],
    host_permissions: [
      'https://www.etsy.com/*',
      'https://*.etsy.com/*',
      'http://localhost/*',
      'http://127.0.0.1/*',
    ],
    // Merch Research can live on any host, so the extension asks for that one host when a person connects to it.
    // Firefox (Manifest V2) lists optional hosts among the optional permissions.
    ...(manifestVersion === 3
      ? { optional_permissions: ['nativeMessaging'], optional_host_permissions: ['https://*/*', 'http://*/*'] }
      : { optional_permissions: ['nativeMessaging', 'https://*/*', 'http://*/*'] }),
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'etsy-ads-collector@merch-research.internal',
              strict_min_version: '115.0',
            },
          },
        }
      : {}),
  }),
});
