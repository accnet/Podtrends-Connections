import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    fileParallelism: false,
    isolate: false,
    testTimeout: 45000,
    hookTimeout: 30000,
    deps: {
      optimizer: {
        web: {
          enabled: true,
          include: ['lucide-react'],
        },
      },
    },
  },
});
