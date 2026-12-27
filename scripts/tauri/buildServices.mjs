import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// Keep the dynamic import lazy in the CommonJS sidecar. Otherwise esbuild
// embeds the entire account client in the file Node parses on every launch.
export function buildServices(outdir) {
  return build({
    absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
    entryPoints: {
      services: 'src/desktop/main/tauriRuntime.ts',
      youtubeAccountClient: 'src/desktop/main/services/youtubeAccountClient.ts',
    },
    outdir,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    plugins: [
      {
        name: 'defer-account-client',
        setup(builder) {
          builder.onResolve({ filter: /^\.\/youtubeAccountClient\.ts$/ }, () => ({
            path: './youtubeAccountClient.cjs',
            external: true,
          }));
        },
      },
    ],
  });
}
