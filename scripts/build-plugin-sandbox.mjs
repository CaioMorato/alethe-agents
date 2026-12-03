import { build } from 'esbuild'

await build({
  entryPoints: ['src/lib/plugins/sandboxRuntime.tsx'],
  outfile: 'src-tauri/generated/plugin-sandbox.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true,
  legalComments: 'eof',
})
