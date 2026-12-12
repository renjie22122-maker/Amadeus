import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
export default defineConfig({
  plugins: [react()],
  server: { port: 8811, proxy: { '/api': 'http://127.0.0.1:8810' } },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const path = id.replace(/\\/g, '/');
          // Both React and markdown dependencies import Rollup's CommonJS interop helpers.
          if (path === '\0commonjsHelpers.js') return 'vendor-react';
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(path)) return 'vendor-react';
          if (path.includes('/node_modules/lucide-react/')) return 'vendor-icons';
          if (
            /\/node_modules\/(?:(?:react-markdown|katex|lowlight|highlight\.js)\/|(?:remark|rehype|hast|mdast|unist)-)/.test(
              path,
            )
          )
            return 'vendor-markdown';
        },
      },
    },
  },
});
