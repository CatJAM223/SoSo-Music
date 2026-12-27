import { devCspHashes } from './scripts/desktop/devCsp.mts';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    devCspHashes(),
    {
      name: 'soso-tauri-content-policy',
      transformIndexHtml(html: string) {
        return html
          .replace(
            "connect-src 'self'",
            "connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:*",
          )
          .replace("media-src 'self'", "media-src 'self' http://127.0.0.1:*")
          .replace("img-src 'self'", "img-src 'self' http://127.0.0.1:*");
      },
    },
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist-tauri',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            { name: 'vendor-icons', test: /[\\/]node_modules[\\/]lucide-react[\\/]/ },
            { name: 'vendor-hls', test: /[\\/]node_modules[\\/]hls\.js[\\/]/ },
          ],
        },
      },
    },
  },
  optimizeDeps: { entries: ['index.html'] },
  server: {
    port: 5174,
    strictPort: true,
    watch: { ignored: ['**/scratch/**', '**/build/**', '**/src-tauri/target/**'] },
  },
});
