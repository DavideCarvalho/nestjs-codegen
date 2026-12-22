/** Bundles a checkout's own source, so internal watch-mode classes can be driven directly. */
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function bundleCore(root) {
  const core = join(root, 'packages/core');
  const esbuild = createRequire(createRequire(join(root, 'package.json')).resolve('tsup'))(
    'esbuild',
  );
  mkdirSync(join(core, 'node_modules/.bench'), { recursive: true });
  const bundle = join(core, `node_modules/.bench/core-${process.pid}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `export { PersistentDiscovery } from './src/discovery/contracts-fast.ts';
      export { generate } from './src/generate.ts';
      export { resolveConfig } from './src/config/load-config.ts';`,
      resolveDir: core,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile: bundle,
  });
  const module = await import(pathToFileURL(bundle).href);
  rmSync(bundle);
  return module;
}
