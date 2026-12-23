import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

await rm('dist', { recursive: true, force: true });

await Promise.all([
  build({
    entryPoints: { main: 'src/main/main.ts', preload: 'src/main/preload.ts' },
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  build({
    entryPoints: ['src/renderer/index.tsx'],
    outfile: 'dist/renderer/index.js',
    bundle: true,
    platform: 'browser',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
  cp('src/renderer/index.html', 'dist/renderer/index.html'),
  cp('build/icon.png', 'dist/icon.png'),
]);

// The bundles contain these packages, whose licences ask to be passed on.
const bundled = ['iconv-lite', 'safer-buffer', 'react', 'react-dom', 'scheduler'];
const licences = await Promise.all(
  bundled.map(async (name) => `${name}\n\n${await readFile(`node_modules/${name}/LICENSE`, 'utf8')}`),
);
await mkdir('dist', { recursive: true });
await writeFile('dist/THIRD-PARTY-LICENSES.txt', licences.join('\n----------------------------------------\n\n'));
