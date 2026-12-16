import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import fg from 'fast-glob';
import type { ResolvedConfig } from './config/types.js';
import { loadDiscoveryTsconfig, resolveTsconfigPath } from './discovery/contracts-fast.js';
import { allPageGlobs } from './discovery/pages.js';
import { VERSION } from './index.js';

/** File name of the manifest persisted alongside generated output in `outDir`. */
export const MANIFEST_FILE = '.codegen-manifest.json';

/** Lock file name, excluded from the recorded output set (it is not generated output). */
const LOCK_FILE = '.watcher.lock';

/**
 * Which entry point produced a generate pass: the one-shot/`--watch` CLI
 * (reads `nestjs-codegen.config.ts` from disk), or the Nest module
 * (`NestjsCodegenModule.forRoot()`, options passed in-process). Recorded in
 * the manifest so {@link CodegenManifest.configHash} drift between the two can
 * be detected — see {@link DriftGuardError}.
 */
export type EntryPoint = 'cli' | 'module';

/**
 * Thrown by `generate()` when the drift guard (see `driftGuard` in
 * {@link import('./config/types.js').UserConfig}) detects that the CLI and the
 * Nest module are writing the same `outDir` from two different resolved
 * configs. Distinguished from a generic `Error` so callers (the watcher's
 * initial-pass fallback) can single it out instead of treating it as a
 * transient discovery failure to retry.
 */
export class DriftGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriftGuardError';
  }
}

/**
 * Persisted record of the last successful generate, written to
 * `<outDir>/.codegen-manifest.json`. Used to skip regeneration when nothing
 * relevant changed (see {@link isManifestFresh}), and to detect CLI↔module
 * config drift (see {@link DriftGuardError}).
 */
export interface CodegenManifest {
  /** Lib version that produced the output. A lib upgrade invalidates the manifest. */
  version: string;
  /** Content hash over all generate inputs (source files + resolved config + version). */
  hash: string;
  /**
   * Which entry point produced this manifest. Absent on manifests written before
   * this field existed — treated as "unknown", which never trips the drift guard.
   */
  entryPoint?: EntryPoint;
  /**
   * Hash of ONLY the serialized resolved config (not source files / version) —
   * a narrower signal than {@link hash}, used to tell "same config, different
   * entry point" (fine) apart from "different config" (drift) regardless of
   * unrelated source-file changes. Absent on pre-drift-guard manifests.
   */
  configHash?: string;
  /**
   * Per-top-level-key hashes of the serialized resolved config, so a drift-guard
   * failure can NAME the keys that differ instead of asking the consumer to
   * eyeball two whole configs. Absent on manifests written before this field.
   */
  configKeyHashes?: Record<string, string>;
  /** Generated output files, relative to `outDir`, recorded after the last run. */
  files: string[];
  /**
   * Extra input files an extension read that the host's globs don't cover
   * (`ExtensionContext.trackInput`), relative to `codegen.cwd`. Recorded like a
   * compiler depfile: this run's dependencies become the next run's hash
   * inputs, so editing one of them invalidates the manifest. Absent on
   * manifests written before this field existed — treated as "none", which is
   * the pre-existing (under-invalidating) behavior.
   */
  extraInputs?: string[];
}

interface ManifestShape {
  version: string;
  hash: string;
  entryPoint?: EntryPoint;
  configHash?: string;
  configKeyHashes?: Record<string, string>;
  files: string[];
  extraInputs?: string[];
}

function isEntryPoint(value: unknown): value is EntryPoint {
  return value === 'cli' || value === 'module';
}

function isManifestShape(value: unknown): value is ManifestShape {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.version !== 'string') return false;
  if (typeof candidate.hash !== 'string') return false;
  if (candidate.entryPoint !== undefined && !isEntryPoint(candidate.entryPoint)) return false;
  if (candidate.configHash !== undefined && typeof candidate.configHash !== 'string') return false;
  if (candidate.configKeyHashes !== undefined && !isStringRecord(candidate.configKeyHashes)) {
    return false;
  }
  if (
    candidate.extraInputs !== undefined &&
    (!Array.isArray(candidate.extraInputs) ||
      !candidate.extraInputs.every((entry) => typeof entry === 'string'))
  ) {
    return false;
  }
  if (!Array.isArray(candidate.files)) return false;
  return candidate.files.every((entry) => typeof entry === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * Stable JSON serialization of the resolved config for hashing. Functions
 * (extensions, validation adapter methods, component-name strategies) are folded
 * in by NAME ONLY — never `toString()`: the same shared config object yields
 * different function source text per entry point (the CLI loads TS via Node's
 * type stripping, the Nest module runs tsc/SWC-compiled dist), so hashing bodies
 * made the drift guard flag a genuinely-shared config as drifted. The trade-off
 * (an edited function body with an unchanged name doesn't invalidate by itself)
 * is acceptable: every setting that can actually diverge between entry points is
 * plain data, which is hashed in full. Anything non-serializable degrades to a
 * marker rather than throwing.
 */
function serializeConfig(config: ResolvedConfig): string {
  return serializeConfigValue(config, `unserializable:${config.codegen.outDir}`);
}

function serializeConfigValue(value: unknown, unserializableMarker: string): string {
  try {
    return JSON.stringify(value, (_key, entry) => {
      if (typeof entry === 'function') return `[fn:${entry.name}]`;
      return entry;
    });
  } catch {
    // Non-serializable value (e.g. a cyclic extension) — fall back to a coarse
    // marker so the hash still varies by a few stable fields. Worst case the
    // skip never triggers and we always regenerate, which is safe.
    return unserializableMarker;
  }
}

/**
 * Hash each top-level key of the resolved config separately, so a drift-guard
 * failure can report WHICH keys differ between the two entry points' resolved
 * configs (see `diffConfigKeyHashes`).
 */
export function computeConfigKeyHashes(config: ResolvedConfig): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    hashes[key] = createHash('sha256')
      .update(serializeConfigValue(value, `unserializable:${key}`))
      .digest('hex');
  }
  return hashes;
}

/**
 * The keys whose hashes differ (or exist on only one side) between the last
 * manifest's per-key config hashes and the current run's. Sorted for stable
 * error output.
 */
export function diffConfigKeyHashes(
  previous: Record<string, string>,
  current: Record<string, string>,
): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...keys].filter((key) => previous[key] !== current[key]).sort();
}

/**
 * Globs the input source files that determine generate output: controllers
 * (`contracts.glob`), DTOs (`forms.watch`), and — when configured — Inertia pages
 * (`pages.glob` and every `pages.scopes` glob). All resolved relative to `config.codegen.cwd`.
 */
async function discoverInputFiles(config: ResolvedConfig): Promise<string[]> {
  const globs = [config.contracts.glob, config.forms.watch, ...allPageGlobs(config)];

  const cwd = config.codegen.cwd;
  const matched = await fg(globs, { cwd, absolute: true, onlyFiles: true });
  // Sort for a deterministic hash regardless of glob/FS ordering.
  return [...new Set(matched)].sort();
}

/**
 * The contents of a pass's input files, read once and shared by everything in the
 * pass that needs them: the freshness hash before the pass, the hash recorded after
 * it, and page discovery.
 */
export interface InputSnapshot {
  /** The entry tsconfig and everything it extends (just the entry path when there is none). */
  tsconfigFiles: string[];
  /** The globbed input files, absolute and sorted. */
  files: string[];
  /** Contents by absolute path; null for a tsconfig that could not be read. */
  contents: Map<string, string | null>;
  /** Tracked inputs read so far, by absolute path. */
  tracked: Map<string, string>;
}

/** Files read at once; a large app's inputs read unbounded would exhaust file descriptors. */
const READ_CONCURRENCY = 64;

async function readAll<T>(paths: readonly string[], read: (path: string) => Promise<T>) {
  const out = new Map<string, T>();
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    const batch = paths.slice(i, i + READ_CONCURRENCY);
    const texts = await Promise.all(batch.map(read));
    batch.forEach((path, j) => {
      out.set(path, texts[j] as T);
    });
  }
  return out;
}

/** Read every input file a generate pass depends on: see {@link computeInputsHash}. */
export async function readInputs(config: ResolvedConfig): Promise<InputSnapshot> {
  const cwd = config.codegen.cwd;
  const tsconfigPath = resolveTsconfigPath(cwd, config.app?.tsconfig ?? undefined);
  const extended = loadDiscoveryTsconfig(tsconfigPath).files;
  const tsconfigFiles = extended.length > 0 ? extended : [tsconfigPath];
  const files = await discoverInputFiles(config);
  const contents = new Map<string, string | null>();
  const tsconfigs = await readAll(tsconfigFiles, (file) =>
    readFile(file, 'utf8').catch(() => null),
  );
  for (const [file, text] of tsconfigs) contents.set(file, text);
  for (const [file, text] of await readAll(files, (file) => readFile(file, 'utf8'))) {
    contents.set(file, text);
  }
  return { tsconfigFiles, files, contents, tracked: new Map() };
}

/** A file's contents from `snapshot` when it holds them, else from disk. */
export async function readInput(snapshot: InputSnapshot, path: string): Promise<string> {
  return snapshot.contents.get(path) ?? readFile(path, 'utf8');
}

/**
 * Compute a content hash over everything that determines generate output: the
 * contents of all discovered input source files, the serialized resolved config,
 * and the lib version. A change to any input — a controller edit, a config tweak,
 * or a lib upgrade — produces a different hash.
 *
 * `extraInputs` are cwd-relative paths an extension reported through
 * `ExtensionContext.trackInput` on the previous run (see
 * {@link CodegenManifest.extraInputs}). They are hashed exactly like globbed
 * inputs, so editing a file an extension depends on — a filter class, say —
 * invalidates the manifest even though no glob matches it. A tracked file that
 * has since been deleted hashes as a `missing` marker rather than throwing, so
 * its removal also invalidates.
 *
 * The tsconfig is hashed for the same reason: discovery resolves controllers
 * through its `compilerOptions` (see `createDiscoveryProject`), so a tsconfig
 * that keeps discovery from resolving path aliases produces a WRONG artifact —
 * and without the tsconfig in the hash, fixing it left that artifact on disk and
 * every later run reported "up to date, skipped". Raw contents are hashed rather
 * than the resolved options, because `include`/`exclude` are not compiler options
 * and an `exclude` is exactly what such a fix tends to be. The whole `extends`
 * chain is hashed, not just the entry file, since that is where a shared
 * `paths` block usually lives.
 *
 * `snapshot` is the pass's already-read inputs ({@link readInputs}); without one
 * they are read here.
 */
export async function computeInputsHash(
  config: ResolvedConfig,
  extraInputs: readonly string[] = [],
  snapshot?: InputSnapshot,
): Promise<string> {
  const inputs = snapshot ?? (await readInputs(config));
  const hash = createHash('sha256');
  hash.update(`version:${VERSION}\n`);
  hash.update(`config:${serializeConfig(config)}\n`);

  const cwd = config.codegen.cwd;

  // `tsconfigFiles` is the entry tsconfig plus everything it extends; with no
  // tsconfig, the entry path still hashes as a `missing` marker so ADDING one
  // invalidates too.
  for (const file of inputs.tsconfigFiles) {
    hash.update(`tsconfig:${relative(cwd, file)}\n`);
    hash.update(inputs.contents.get(file) ?? ' missing');
    hash.update('\n');
  }
  const globbedRelative = new Set(inputs.files.map((file) => relative(cwd, file)));
  // A tracked file that a glob already covers must not be hashed twice.
  const extra = [...new Set(extraInputs)].filter((file) => !globbedRelative.has(file)).sort();

  for (const file of inputs.files) {
    // Hash the relative path too, so a rename (same contents) still invalidates.
    hash.update(`file:${relative(cwd, file)}\n`);
    hash.update(inputs.contents.get(file) as string);
    hash.update('\n');
  }

  const unread = extra.map((file) => join(cwd, file)).filter((abs) => !inputs.tracked.has(abs));
  for (const [abs, text] of await readAll(unread, readTrackedInput)) inputs.tracked.set(abs, text);
  for (const file of extra) {
    hash.update(`extra:${file}\n`);
    hash.update(inputs.tracked.get(join(cwd, file)) as string);
    hash.update('\n');
  }

  return hash.digest('hex');
}

/**
 * The hashable contents of a tracked input: a file's text, or — for a tracked
 * DIRECTORY — its sorted entry names, so adding or removing a file inside it
 * invalidates (an extension tracks a directory when the set of files in it is
 * an input, e.g. the sandbox-kit extension's `components/ui`). Anything
 * unreadable hashes as a `missing` marker rather than throwing.
 */
async function readTrackedInput(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EISDIR') return '\x00missing';
  }
  try {
    const entries = await readdir(path);
    return `\x00dir:${entries.sort().join('\n')}`;
  } catch {
    return '\x00missing';
  }
}

/** Read and validate the manifest in `outDir`, or `null` if absent/unreadable/malformed. */
export async function readManifest(outDir: string): Promise<CodegenManifest | null> {
  try {
    const raw = await readFile(join(outDir, MANIFEST_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isManifestShape(parsed)) return null;
    return {
      version: parsed.version,
      hash: parsed.hash,
      ...(parsed.entryPoint ? { entryPoint: parsed.entryPoint } : {}),
      ...(parsed.configHash ? { configHash: parsed.configHash } : {}),
      ...(parsed.configKeyHashes ? { configKeyHashes: parsed.configKeyHashes } : {}),
      ...(parsed.extraInputs ? { extraInputs: parsed.extraInputs } : {}),
      files: parsed.files,
    };
  } catch {
    return null;
  }
}

/**
 * Hash of ONLY the serialized resolved config — narrower than
 * {@link computeInputsHash} (which also folds in source-file contents and the
 * lib version). Used by the drift guard to tell "same config, different entry
 * point" apart from an actual config divergence between the CLI and the Nest
 * module, independent of unrelated source-file edits.
 */
export function computeConfigHash(config: ResolvedConfig): string {
  return createHash('sha256').update(serializeConfig(config)).digest('hex');
}

/** Write the manifest to `outDir`. */
export async function writeManifest(outDir: string, manifest: CodegenManifest): Promise<void> {
  await writeFile(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

/**
 * List the generated output files currently in `outDir` (recursively), relative to
 * `outDir`. The manifest and the watcher lock are excluded — they are bookkeeping,
 * not generated output.
 */
export async function listOutputFiles(outDir: string): Promise<string[]> {
  const found: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(outDir, abs);
        if (rel === MANIFEST_FILE || rel === LOCK_FILE) continue;
        found.push(rel);
      }
    }
  }

  await walk(outDir);
  return found.sort();
}

/** True when every path (relative to `outDir`) still exists on disk. */
async function allOutputsExist(outDir: string, files: string[]): Promise<boolean> {
  const present = new Set(await listOutputFiles(outDir));
  return files.every((file) => present.has(file));
}

/**
 * Decide whether the persisted manifest still matches the current inputs: same lib
 * version, same content hash, and every recorded output file still on disk. When
 * true, the caller may skip the generate entirely.
 */
export async function isManifestFresh(
  outDir: string,
  manifest: CodegenManifest | null,
  inputsHash: string,
): Promise<boolean> {
  if (manifest === null) return false;
  if (manifest.version !== VERSION) return false;
  if (manifest.hash !== inputsHash) return false;
  if (manifest.files.length === 0) return false;
  return allOutputsExist(outDir, manifest.files);
}
