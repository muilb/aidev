import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const api = `http://127.0.0.1:${process.env.PORT ?? 4317}`;

export default defineConfig({
  plugins: [react()],
  server: { port: Number(process.env.AIDEV_DEV_PORT) || 5173, strictPort: true, proxy: { '/api': { target: api, changeOrigin: false } } },
  build: { outDir: 'dist', emptyOutDir: true },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
