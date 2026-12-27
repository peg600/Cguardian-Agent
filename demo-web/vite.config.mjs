import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const fromHere = (file) => fileURLToPath(new URL(file, import.meta.url));

export default defineConfig({
  root: fromHere('./'),
  envDir: false,
  plugins: [vue()],
  resolve: {
    alias: {
      '#imports': fromHere('./host.js'),
      '~/utils/fetchUtils': fromHere('./host.js'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:3001' },
  },
  build: { outDir: fromHere('../dist'), emptyOutDir: true },
});
