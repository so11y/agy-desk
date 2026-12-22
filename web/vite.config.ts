import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    assetsInlineLimit: 0,
    manifest: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        desktop: 'desktop.html',
        pairing: 'pairing.html',
        loading: 'loading.html',
        pair: 'pair.html',
      },
    },
  },
  test: { environment: 'jsdom', setupFiles: ['./test/setup.ts'] },
});
