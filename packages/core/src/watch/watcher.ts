import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import chokidar from 'chokidar';
import picomatch from 'picomatch';
import type { ResolvedConfig } from '../config/types.js';
import { PersistentDiscovery } from '../discovery/contracts-fast.js';
import { allPageGlobs, globStaticBase } from '../discovery/pages.js';
import type { RouteDescriptor } from '../discovery/types.js';
import { generate } from '../generate.js';
import { DriftGuardError, type EntryPoint, readManifest } from '../generate-manifest.js';
import { acquireLock } from './lock-file.js';

const PAGES_DEBOUNCE_MS = 150;

export interface Watcher {
  close(): Promise<void>;
}

export interface WatchOptions {
  /**
   * Run the initial discover + generate as fire-and-forget instead of awaiting it
   * before returning. The lock is still acquired and the chokidar watchers are
   * still set up synchronously; only the initial generate is backgrounded. Used by
   * the Nest `onApplicationBootstrap` hook so codegen never blocks time-to-ready.
   * The one-shot CLI leaves this `false` so the build step stays synchronous.
   *
   * @default false
   */
  deferInitialGenerate?: boolean;
  /**
   * Which entry point is running the watcher — threaded through to every
   * `generate()` call so the drift guard (see `driftGuard` in
   * {@link import('../config/types.js').UserConfig}) can tell the CLI and the
   * Nest module apart. The one-shot/`--watch` CLI passes `'cli'` (the
   * default); `NestjsCodegenModule` passes `'module'`.
   *
   * @default 'cli'
   */
  entryPoint?: EntryPoint;
}

/** No-op watcher returned when the lock is already held. */
const NO_OP_WATCHER: Watcher = { close: async () => {} };

/**
 * Chokidar 4+ dropped glob support. Watch the static base directory of each glob
 * and filter events with picomatch, preserving the previous glob semantics.
 */
function watchGlobs(globs: string[], cwd: string) {
  const hasGlobs = globs.length > 0;
  const matcher = hasGlobs ? picomatch(globs, { dot: true }) : null;
  const bases = hasGlobs
    ? [...new Set(globs.map((glob) => resolve(cwd, globStaticBase(glob) || '.')))]
    : [resolve(cwd, '.nestjs-codegen-no-pages')];
  const watcher = chokidar.watch(bases, {
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
  });
  const matches = (file: string): boolean => {
    if (!matcher) return false;
    const rel = relative(cwd, file).split(sep).join('/');
    return matcher(rel) || matcher(file);
  };
  return { watcher, matches };
}

/**
 * Start two chokidar watchers:
 *
 * 1. **Pages watcher** (`config.pages.glob`, 150 ms debounce) — runs `generate(config)` on
 *    any page file change, regenerating `pages.d.ts` and the cache manifest.
 *
 * 2. **Contracts watcher** (`config.contracts.glob`, configurable debounce — default 500 ms) —
 *    re-runs static AST route discovery via ts-morph, then re-emits `routes.ts` and (when
 *    contracts are present) `api.ts` + `index.d.ts`.
 *
 * 3. **Tracked-inputs watcher** — the files extensions declared via `ctx.trackInput` (recorded
 *    in the manifest as `extraInputs`), re-synced after every pass. A change re-runs the
 *    contracts path, so an extension's out-of-glob dependencies (a filter class, a sandbox-kit
 *    component) regenerate in watch mode too, not only on the next one-shot run.
 *
 * All watchers share a single lock file in `config.codegen.outDir`. If another live process
 * already holds the lock, logs a warning and returns a no-op watcher.
 */
export async function watch(
  config: ResolvedConfig,
  onChange?: () => void,
  options: WatchOptions = {},
): Promise<Watcher> {
  const entryPoint: EntryPoint = options.entryPoint ?? 'cli';
  const lock = await acquireLock(config.codegen.outDir);

  if (lock === null) {
    // Read the lock file to include the PID in the warning message
    let holderPid = 'unknown';
    try {
      const raw = await readFile(join(config.codegen.outDir, '.watcher.lock'), 'utf8');
      const data = JSON.parse(raw) as { pid?: number };
      if (data.pid !== undefined) holderPid = String(data.pid);
    } catch {
      // Lock file unreadable — fall back to generic warning
    }
    console.warn(
      `[nestjs-codegen] auto-watch skipped — another process (PID ${holderPid}) is already running the watcher in ${config.codegen.outDir}. Files will continue to regenerate from that process. To take over, stop the other watcher.`,
    );
    return NO_OP_WATCHER;
  }

  // Persistent ts-morph Project reused across every contract/DTO change. Built
  // once here; each change refreshes only the changed file(s) instead of
  // reconstructing the Project and re-parsing all controllers + DTOs. Lazily
  // (re)initialised so an initial-pass failure doesn't permanently disable it.
  let discovery: PersistentDiscovery | null = null;
  // Last successfully-discovered routes, reused by the pages watcher. The pages
  // fast path has no route discovery of its own; without this it would call
  // generate() with an empty route list, and any route-injecting extension (e.g.
  // notifications) would still emit — overwriting api.ts with an extension-only
  // stub and dropping every contract-derived route. Kept in sync with the initial
  // pass and every contracts rediscovery.
  //
  // Bounded-staleness tradeoff: if a page edit races a concurrent controller edit,
  // api.ts is stale by at most config.contracts.debounceMs until the contracts
  // watcher fires and overwrites — acceptable and self-correcting.
  let lastRoutes: RouteDescriptor[] = [];
  async function getDiscovery(): Promise<PersistentDiscovery> {
    if (discovery === null) {
      discovery = await PersistentDiscovery.create({
        cwd: config.codegen.cwd,
        glob: config.contracts.glob,
        ...(config.app?.tsconfig ? { tsconfig: config.app.tsconfig } : {}),
      });
      return discovery;
    }
    return discovery;
  }

  // ── Tracked-inputs watcher (extension dependencies outside the host globs) ──
  // Starts empty; `syncTrackedInputs` adds whatever the last pass recorded in the
  // manifest's `extraInputs`. Paths are only ever added — a dependency dropped by
  // a later pass costs at most a no-op regenerate (the hash skips it).
  const trackedWatcher = chokidar.watch([], {
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
  });
  const trackedPaths = new Set<string>();
  async function syncTrackedInputs(): Promise<void> {
    const manifest = await readManifest(config.codegen.outDir);
    const fresh: string[] = [];
    for (const path of manifest?.extraInputs ?? []) {
      const abs = resolve(config.codegen.cwd, path);
      if (trackedPaths.has(abs)) continue;
      trackedPaths.add(abs);
      fresh.push(abs);
    }
    if (fresh.length > 0) trackedWatcher.add(fresh);
  }
  async function generateAndTrack(routes: RouteDescriptor[]): Promise<void> {
    try {
      await generate(config, routes, entryPoint);
    } finally {
      await syncTrackedInputs().catch(() => {});
    }
  }

  // Initial full pass: pages + routes + contracts (same as a one-shot `codegen` run).
  async function runInitialPass(): Promise<void> {
    try {
      const initialRoutes = (await getDiscovery()).discover();
      lastRoutes = initialRoutes;
      await generateAndTrack(initialRoutes);
    } catch (err) {
      // A DriftGuardError is NOT a discovery failure — retrying via the pages-only
      // fallback below would just throw the identical error again and get silently
      // swallowed by its empty catch. Surface it loudly (console.error, the full
      // actionable message) and skip this pass instead — never crash the app, but
      // never hide the drift either.
      if (err instanceof DriftGuardError) {
        console.error(err.message);
        return;
      }
      // Best-effort; don't crash the watcher on initial generation failure
      console.warn(
        `[nestjs-codegen] Initial route discovery failed, falling back to pages-only: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        await generateAndTrack(lastRoutes);
      } catch {
        /* fallback: pages only */
      }
    }
  }

  if (options.deferInitialGenerate) {
    // Fire-and-forget: return immediately so the caller (Nest boot) isn't blocked
    // on codegen. runInitialPass swallows its own errors, but guard the promise
    // too so a rejection can never surface as an unhandled rejection.
    void runInitialPass().catch((err: unknown) => {
      console.warn(
        `[nestjs-codegen] Background initial generate failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  } else {
    await runInitialPass();
  }

  // ── Pages watcher (fast path — no route discovery) ──────────────────────────
  let pagesDebounceTimer: ReturnType<typeof setTimeout> | undefined;

  // No `pages` config → watch a path that matches nothing (pages are Inertia-only).
  const pageGlobs = allPageGlobs(config);
  const pagesWatcher = watchGlobs(pageGlobs, config.codegen.cwd);

  function schedulePagesRegenerate(): void {
    if (pagesDebounceTimer !== undefined) {
      clearTimeout(pagesDebounceTimer);
    }
    pagesDebounceTimer = setTimeout(async () => {
      pagesDebounceTimer = undefined;
      try {
        // Reuse the last-known routes so a pages-only regen never drops the
        // contract-derived api.ts (see lastRoutes declaration).
        await generateAndTrack(lastRoutes);
      } catch (err) {
        console.error(
          '[nestjs-codegen] Pages generation failed:',
          err instanceof Error ? err.message : err,
        );
      }
      onChange?.();
    }, PAGES_DEBOUNCE_MS);
  }

  pagesWatcher.watcher.on('add', (p) => {
    if (pagesWatcher.matches(p)) schedulePagesRegenerate();
  });
  pagesWatcher.watcher.on('change', (p) => {
    if (pagesWatcher.matches(p)) schedulePagesRegenerate();
  });
  pagesWatcher.watcher.on('unlink', (p) => {
    if (pagesWatcher.matches(p)) schedulePagesRegenerate();
  });

  // ── Contracts watcher (static AST discovery via ts-morph) ────────────────────
  let contractsDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  // Absolute paths changed since the last rediscovery, accumulated across the
  // debounce window so a burst of edits refreshes every touched file exactly once.
  const pendingChangedPaths = new Set<string>();
  // Whether a file in that window was created or deleted rather than edited.
  let pendingAddedOrRemoved = false;

  const contractsWatcher = watchGlobs([config.contracts.glob], config.codegen.cwd);

  function scheduleContractsRegenerate(changedPath?: string, addedOrRemoved = false): void {
    if (typeof changedPath === 'string') pendingChangedPaths.add(changedPath);
    if (addedOrRemoved) pendingAddedOrRemoved = true;
    if (contractsDebounceTimer !== undefined) {
      clearTimeout(contractsDebounceTimer);
    }
    contractsDebounceTimer = setTimeout(async () => {
      contractsDebounceTimer = undefined;
      const changed = [...pendingChangedPaths];
      pendingChangedPaths.clear();
      const filesAddedOrRemoved = pendingAddedOrRemoved;
      pendingAddedOrRemoved = false;
      try {
        // Reuse the persistent Project: refresh only the changed file(s), re-glob
        // for added/removed controllers, then re-extract. Avoids reconstructing
        // the Project and re-parsing every controller + DTO on each change.
        const routes: RouteDescriptor[] = await (await getDiscovery()).rediscover(changed, {
          filesAddedOrRemoved,
        });
        lastRoutes = routes;

        // Route through generate() so the incremental pass honors the SAME emit
        // options as the initial pass (query / mutationClient / queryImport / fetcher
        // importPath + the validation adapter). Emitting api.ts/forms.ts directly here
        // would silently drop those settings on every contract edit.
        await generateAndTrack(routes);
      } catch (err) {
        console.error(
          '[nestjs-codegen] Contracts generation failed:',
          err instanceof Error ? err.message : err,
        );
      }
      onChange?.();
    }, config.contracts.debounceMs);
  }

  contractsWatcher.watcher.on('add', (p) => {
    if (contractsWatcher.matches(p)) scheduleContractsRegenerate(p, true);
  });
  contractsWatcher.watcher.on('change', (p) => {
    if (contractsWatcher.matches(p)) scheduleContractsRegenerate(p);
  });
  contractsWatcher.watcher.on('unlink', (p) => {
    if (contractsWatcher.matches(p)) scheduleContractsRegenerate(p, true);
  });

  // ── DTO watcher (forms.ts synthesis from class-validator DTOs) ───────────────
  // DTO classes live in *.dto.ts files (not matched by the controller glob), but
  // changes to them affect the synthesized form schemas. Re-run discovery (which
  // re-emits forms.ts) on any DTO change, reusing the contracts debounce.
  const formsWatcher = watchGlobs([config.forms.watch], config.codegen.cwd);

  formsWatcher.watcher.on('add', (p) => {
    if (formsWatcher.matches(p)) scheduleContractsRegenerate(p, true);
  });
  formsWatcher.watcher.on('change', (p) => {
    if (formsWatcher.matches(p)) scheduleContractsRegenerate(p);
  });
  formsWatcher.watcher.on('unlink', (p) => {
    if (formsWatcher.matches(p)) scheduleContractsRegenerate(p, true);
  });

  // A tracked input may be a file discovery parsed (a filter class), so route it
  // through the contracts path: rediscovery refreshes it if it is in the Project
  // and ignores it otherwise.
  trackedWatcher.on('add', (p) => scheduleContractsRegenerate(p, true));
  trackedWatcher.on('change', (p) => scheduleContractsRegenerate(p));
  trackedWatcher.on('unlink', (p) => scheduleContractsRegenerate(p, true));

  // Resolve only once the glob watchers have finished their initial scan: until then a
  // file is not watched yet, so an edit made right after `watch()` returns would be lost.
  // The scan takes milliseconds; the tracked-inputs watcher starts empty and has nothing to scan.
  await Promise.all(
    [pagesWatcher, contractsWatcher, formsWatcher].map(
      (w) => new Promise<void>((resolveReady) => w.watcher.once('ready', () => resolveReady())),
    ),
  );

  return {
    close: async () => {
      if (pagesDebounceTimer !== undefined) {
        clearTimeout(pagesDebounceTimer);
        pagesDebounceTimer = undefined;
      }
      if (contractsDebounceTimer !== undefined) {
        clearTimeout(contractsDebounceTimer);
        contractsDebounceTimer = undefined;
      }
      await pagesWatcher.watcher.close();
      await contractsWatcher.watcher.close();
      await formsWatcher.watcher.close();
      await trackedWatcher.close();
      await lock.release();
    },
  };
}
