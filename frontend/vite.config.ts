import { defineConfig } from 'vite';

export default defineConfig({
  base: '/preview/',
  build: {
    outDir: '../ui_dist',
    emptyOutDir: true,
  },
});
