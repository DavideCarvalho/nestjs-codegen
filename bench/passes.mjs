// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand
/**
 * One cold pass, then watch passes over a series of edits, on the app in `app.mjs`.
 *
 *   BENCH_ROOT=/path/to/checkout [OUT=/keep/output] node bench/passes.mjs
 *
 * With OUT set, the generated tree is copied there after every pass, for a byte-for-byte comparison.
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { controllerSource, dtoSource, SIZE, schemaSource, writeApp } from './app.mjs';
import { bundleCore } from './bundle.mjs';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const core = join(root, 'packages/core');
const { PersistentDiscovery, generate, resolveConfig } = await bundleCore(root);
const adapter = process.env.ADAPTER ?? 'zod';
const load = (name) => import(pathToFileURL(join(root, 'packages', name, 'dist/index.js')).href);
const validation = Object.values(await load(adapter)).find(
  (value) => typeof value === 'object' && 'name' in value,
);

// The manifest hashes the output path and `components.json` holds page mtimes, so a comparison
// needs both to be the same on each side.
const app = process.env.OUT
  ? join(tmpdir(), 'codegen-bench-app')
  : mkdtempSync(join(tmpdir(), 'codegen-bench-'));
if (process.env.OUT) mkdirSync(app);
writeApp(app, join(core, 'node_modules'));
for (let n = 0; n < SIZE.pages; n += 1) {
  utimesSync(
    join(app, `inertia/pages/area${n % 12}/page${n}.tsx`),
    1_700_000_000,
    1_700_000_000 + n,
  );
}
const outDir = join(app, '.codegen');
const log = console.log;
console.log = () => {};
const config = await resolveConfig(
  {
    validation,
    contracts: { glob: 'src/**/*.controller.ts' },
    forms: { watch: 'src/**/*.dto.ts' },
    pages: { glob: 'inertia/pages/**/*.tsx' },
    codegen: { outDir },
    openapi: { enabled: true },
    mocks: { enabled: true },
  },
  app,
);
let passes = 0;
const keep = (name) => {
  passes += 1;
  if (process.env.OUT)
    cpSync(outDir, join(process.env.OUT, `${passes}-${name}`), { recursive: true });
};
const timed = async (run) => {
  const start = performance.now();
  const value = await run();
  return [value, performance.now() - start];
};
const cpu = process.cpuUsage();
const [discovery, createMs] = await timed(() =>
  PersistentDiscovery.create({
    cwd: config.codegen.cwd,
    glob: config.contracts.glob,
    tsconfig: config.app?.tsconfig,
  }),
);
const [routes, discoverMs] = await timed(async () => discovery.discover());
const [, generateMs] = await timed(() => generate(config, routes));
const used = process.cpuUsage(cpu);
keep('cold');

const src = (path) => join(app, 'src', path);
const edits = [
  [
    'controller',
    'c5.controller.ts',
    () => controllerSource(5, `@Get('extra') extra(): Promise<number> { return null as never; }`),
  ],
  ['dto', 'dto/item7.dto.ts', () => dtoSource(7, '@IsString() added!: string;')],
  ['schema', 'schemas/search3.schema.ts', () => schemaSource(3, 'added: z.boolean(),')],
  [
    'controller2',
    'c6.controller.ts',
    () => controllerSource(6, `@Get('more') more(): Promise<string[]> { return null as never; }`),
  ],
  ['dto2', 'dto/item8.dto.ts', () => dtoSource(8, '@IsInt() count!: number;')],
  [
    'body',
    'c7.controller.ts',
    () => `${controllerSource(7)}// a comment, so nothing generated changes\n`,
  ],
  ['add', 'c900.controller.ts', () => controllerSource(901), true],
];
const watch = { discover: [], generate: [] };
for (const [name, path, text, added] of edits) {
  writeFileSync(src(path), text());
  const [next, a] = await timed(() =>
    discovery.rediscover([src(path)], { filesAddedOrRemoved: added === true }),
  );
  const [, b] = await timed(() => generate(config, next));
  keep(name);
  if (added) {
    watch.addedMs = Math.round(a + b);
    continue;
  }
  watch[name] = Math.round(a);
  watch.discover.push(a);
  watch.generate.push(b);
}
const [, noopMs] = await timed(() => generate(config, routes));
const median = (values) => Math.round(values.sort((x, y) => x - y)[Math.floor(values.length / 2)]);
log(
  JSON.stringify({
    routes: routes.length,
    cold: {
      totalMs: Math.round(createMs + discoverMs + generateMs),
      createMs: Math.round(createMs),
      discoverMs: Math.round(discoverMs),
      generateMs: Math.round(generateMs),
      cpuMs: Math.round((used.user + used.system) / 1000),
    },
    edit: {
      totalMs: median(watch.discover.map((ms, i) => ms + watch.generate[i])),
      discoverMs: median(watch.discover),
      generateMs: median(watch.generate),
    },
    edits: Object.fromEntries(edits.slice(0, -1).map(([name]) => [name, watch[name]])),
    addFileMs: watch.addedMs,
    unchangedMs: Math.round(noopMs),
  }),
);
rmSync(app, { recursive: true, force: true });
