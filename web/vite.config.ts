import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { ProxyOptions } from 'vite';

const target = 'http://127.0.0.1:3188';
const gateway: ProxyOptions = {
  target,
  changeOrigin: true,
  configure(proxy) {
    // Only translate a same-origin development request. The gateway validates Origin.
    const forward = (out: { setHeader(name: string, value: string): void },
      req: { headers: { host?: string; origin?: string } }) => {
      if (req.headers.origin === 'http://' + req.headers.host) out.setHeader('Origin', target);
    };
    proxy.on('proxyReq', forward);
    proxy.on('proxyReqWs', forward);
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { proxy: { '/api': gateway, '/ws': { ...gateway, ws: true } } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    assetsInlineLimit: 0,
    manifest: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        index: 'index.html',
        desktop: 'desktop.html',
      },
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (/\/node_modules\/(marked|highlight\.js|dompurify)\//.test(id)) return 'markdown';
        },
      },
    },
  },
  test: { environment: 'jsdom', setupFiles: ['./test/setup.ts'] },
});
