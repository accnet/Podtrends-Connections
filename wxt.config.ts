import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  outDir: 'dist',
  modules: ['@wxt-dev/module-react'],
  manifest: ({ browser }) => ({
    name: 'Etsy Ads Collector',
    short_name: 'EtsyAds',
    description:
      'Collect advertised Etsy listing IDs and ad context for Merch Research across POD categories.',
    version: '1.0.0',
    permissions: ['storage', 'alarms', 'tabs', 'downloads'],
    host_permissions: [
      'https://www.etsy.com/*',
      'https://*.etsy.com/*',
      'http://localhost/*',
      'http://127.0.0.1/*',
    ],
    optional_permissions: ['nativeMessaging'],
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
