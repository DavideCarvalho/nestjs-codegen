// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand
/**
 * Generates every fixture app of the test suite with a checkout, cold and then after one edit to each
 * controller in turn, and keeps each tree for a byte-for-byte comparison.
 *
 *   BENCH_ROOT=/path/to/checkout OUT=/keep/output node bench/fixtures.mjs
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleCore } from './bundle.mjs';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const { PersistentDiscovery, generate, resolveConfig } = await bundleCore(root);
const fixtures = join(import.meta.dirname, '../packages/core/test/__fixtures__');
const app = join(tmpdir(), 'codegen-fixture-app');
/** Fixtures that exist to be refused. */
const REFUSED = ['collision.controller.ts', 'class-as-invalid.controller.ts'];
const src = join(app, 'src');
const log = console.log;
console.log = () => {};
let trees = 0;
const files = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((path) => join(dir, path))
    .filter((path) => statSync(path).isFile())
    .sort();
for (const name of ['zod', 'valibot', 'arktype']) {
  const module = await import(pathToFileURL(join(root, 'packages', name, 'dist/index.js')).href);
  const validation = Object.values(module).find(
    (value) => typeof value === 'object' && 'name' in value,
  );
  for (const fixture of readdirSync(fixtures)) {
    if (existsSync(app)) throw new Error(`${app} exists: another run is using it`);
    cpSync(join(fixtures, fixture), src, { recursive: true });
    for (const file of REFUSED) rmSync(join(src, file), { force: true });
    for (const file of files(src)) utimesSync(file, 1_700_000_000, 1_700_000_000);
    const controllers = files(src).filter((file) => /\.controller\.ts$/.test(file));
    symlinkSync(join(root, 'packages/core/node_modules'), join(app, 'node_modules'));
    const outDir = join(app, '.codegen');
    const config = await resolveConfig(
      {
        validation,
        contracts: { glob: 'src/**/*.controller.ts' },
        pages: { glob: 'src/**/*.tsx' },
        codegen: { outDir },
        openapi: { enabled: true },
        mocks: { enabled: true },
      },
      app,
    );
    const keep = (step) => {
      cpSync(outDir, join(process.env.OUT, name, fixture, step), { recursive: true });
      trees += 1;
    };
    const discovery = await PersistentDiscovery.create({
      cwd: app,
      glob: config.contracts.glob,
      tsconfig: config.app?.tsconfig,
    });
    await generate(config, discovery.discover());
    keep('cold');
    // The edits exercise discovery, which no adapter takes part in: once is enough.
    for (const [index, file] of name === 'zod' ? controllers.entries() : []) {
      const text = readFileSync(file, 'utf8');
      const end = text.lastIndexOf('}');
      writeFileSync(
        file,
        `${text.slice(0, end)}\n  @Get('edited${index}') edited${index}(): Promise<{ n: number }> { return null as never; }\n${text.slice(end)}`,
      );
      await generate(config, await discovery.rediscover([file]));
      keep(`edit${index}`);
    }
    rmSync(app, { recursive: true });
  }
}
mkdirSync(process.env.OUT, { recursive: true });
log(`${trees} trees`);
