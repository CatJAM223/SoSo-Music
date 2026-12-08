import { devCspHashes } from './scripts/desktop/devCsp.mts';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    devCspHashes(),
    ...(mode === 'tauri'
      ? [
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
        ]
      : [
          electron([
            {
              // Main process entry file of the Electron App.
              entry: 'src/desktop/main/index.ts',
              vite: {
                build: {
                  outDir: 'dist-electron',
                  rolldownOptions: {
                    external: ['sql.js', 'path', 'fs', 'electron'],
                    output: {
                      entryFileNames: 'main.js',
                    },
                  },
                },
              },
            },
            {
              entry: 'src/desktop/preload/index.ts',
              onstart(options) {
                options.reload();
              },
              vite: {
                build: {
                  outDir: 'dist-electron',
                  rolldownOptions: {
                    output: {
                      entryFileNames: 'preload.js',
                    },
                  },
                },
              },
            },
          ]),
          renderer(),
        ]),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    ...(mode === 'tauri' ? { outDir: 'dist-tauri' } : {}),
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
  ...(mode === 'tauri' ? { optimizeDeps: { entries: ['index.html'] } } : {}),
  server: {
    port: mode === 'tauri' ? 5174 : 5173,
    strictPort: mode === 'tauri',
    ...(mode === 'tauri'
      ? { watch: { ignored: ['**/scratch/**', '**/build/**', '**/src-tauri/target/**'] } }
      : {}),
  },
}));
