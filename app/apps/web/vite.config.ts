import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Dev: Vite on 5173 with /api proxied to the server on 8787 (first-run.md §3). The Origin header is
 * passed through unchanged, so the server's Origin check sees APP_URL (http://localhost:5173).
 * Build: apps/web/dist, served by the server at / with `npm start`.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
  preview: { port: 5173, strictPort: true },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // No source maps in the deployed build: they would hand the whole client source to anyone, and
    // they triple the size of what is uploaded. `npm run dev` still has them.
    sourcemap: false,
  },
});
