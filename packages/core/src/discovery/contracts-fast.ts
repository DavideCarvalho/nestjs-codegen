import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import fg from 'fast-glob';
/**
 * Static AST-based contract discovery using ts-morph.
 * Cold start ~100-500 ms.
 */
import {
  type ClassDeclaration,
  FileSystemRefreshResult,
  type MethodDeclaration,
  Node,
  Project,
  type SourceFile,
  ts,
} from 'ts-morph';
import { DiskFingerprints } from './disk-fingerprints.js';
import { extractDtoContract } from './dto-type-resolver.js';
import { clearEnumCache } from './enum-resolution.js';
import {
  clearMixinTypeProject,
  invalidateMixinTypeProject,
  resolveInheritedMethods,
  resolveInstantiatedReturnType,
} from './heritage.js';
import { clearSchemaTypeProject, invalidateSchemaTypeProject } from './schema-type-inference.js';
import {
  clearTypeResolutionCaches,
  resolveImportedVariable,
  setDiscoveryContext,
} from './type-ref-resolution.js';
import type {
  ContractSource,
  MixinBinding,
  ParamSchemaSkip,
  RouteDescriptor,
  TypeRef,
} from './types.js';
import { UnresolvedImports } from './unresolved-imports.js';
import { type ParsedContractDef, parseDefineContractCall } from './zod-ast-to-ts.js';

// Re-export so existing test import paths (`../discovery/contracts-fast.js`)
// keep resolving these symbols after the decomposition into sibling modules.
export { extractDtoContract } from './dto-type-resolver.js';
export { zodAstToTs } from './zod-ast-to-ts.js';

export interface FastDiscoveryOptions {
  /** Absolute path to the project root. */
  cwd: string;
  /** Controllers glob, e.g. 'src/**\/*.controller.ts' */
  glob: string;
  /** Optional tsconfig.json path; default 'tsconfig.json' in cwd */
  tsconfig?: string;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function discoverContractsFast(
  opts: FastDiscoveryOptions,
): Promise<RouteDescriptor[]> {
  const { cwd, glob, tsconfig } = opts;

  const tsconfigPath = resolveTsconfigPath(cwd, tsconfig);
  // Loaded once and shared: the Project needs its compiler options and the
  // discovery context needs its `paths`, and loading twice would warn twice.
  const loaded = loadDiscoveryTsconfig(tsconfigPath);
  const project = createDiscoveryProject(tsconfigPath, loaded);

  // Resolve controller file paths and add them to the project.
  const files = await fg(glob, { cwd, absolute: true, onlyFiles: true });
  for (const f of files) {
    project.addSourceFileAtPath(f);
  }

  bindDiscoveryContext(project, cwd, tsconfigPath, loaded);
  // The mixin type Project is module-level, so a second cold discovery in the
  // same process (tests, repeated CLI runs) would otherwise reuse types parsed
  // from whatever the files looked like on the first pass.
  clearMixinTypeProject();
  const routes = extractAllRoutes(project);
  // The typed Project holds every file the schemas pulled in; nothing reuses it
  // after a cold pass, so it is released rather than left to the WeakMap.
  clearSchemaTypeProject(project);
  return routes;
}

// ---------------------------------------------------------------------------
// Persistent-Project building blocks (used by the watcher to reuse ONE Project
// across file changes — see watch/watcher.ts). The cold one-shot path above
// keeps building a fresh Project per call, so its per-Project resolution caches
// auto-invalidate; the watcher must evict them explicitly on each change.
// ---------------------------------------------------------------------------

/** Resolve the tsconfig path the same way the cold path does. */
export function resolveTsconfigPath(cwd: string, tsconfig?: string): string {
  return tsconfig ? resolve(tsconfig) : join(cwd, 'tsconfig.json');
}

/** Compiler options for a Project that has no tsconfig to go on. */
const NO_TSCONFIG_OPTIONS = {
  allowJs: true,
  resolveJsonModule: false,
  strict: false,
} as const;

/** The consumer tsconfig as discovery needs it: compiler options + its own files. */
export interface DiscoveryTsconfig {
  /** Parsed `compilerOptions`, or null when the tsconfig is absent or unloadable. */
  options: ts.CompilerOptions | null;
  /**
   * The tsconfig and every file it `extends`, absolute. Empty when no tsconfig
   * exists; just the entry file when it exists but could not be parsed. These are
   * generate INPUTS — see `computeInputsHash`.
   */
  files: string[];
  /** Why {@link options} is null, when a tsconfig existed but could not be loaded. */
  error?: string;
}

/**
 * Read ONLY what discovery needs out of a tsconfig — the compiler options and
 * the `extends` chain — without letting TypeScript enumerate the consumer's
 * file tree.
 *
 * Handing `tsConfigFilePath` to ts-morph looks equivalent and is not: parsing a
 * tsconfig also resolves its FILE LIST, and a tsconfig with no `include`
 * defaults to `**\/*` — so TypeScript walks every directory under the project
 * root. One directory the codegen process cannot read (a docker bind mount a
 * container chowned to its own UID with mode-700 subdirs — Grafana, Prometheus,
 * MinIO, a DB data dir) makes that walk throw `EACCES ... scandir`, and the
 * throw takes the whole tsconfig with it. `skipAddingFilesFromTsConfig` does not
 * help: it discards the file list AFTER it has been computed.
 *
 * Discovery never wanted that list — only `paths`/`baseUrl`/`target`/decorator
 * flags — so `readDirectory` returns nothing and no directory is ever read. The
 * parsed options are passed through wholesale rather than copied field by field,
 * which also carries TypeScript's `pathsBasePath` (see {@link pathsBaseDir}).
 *
 * Never warns: the caller decides what a failure means (discovery warns, the
 * manifest just needs the file list), and a shared loader that warned would warn
 * once per caller for the same tsconfig.
 */
export function loadDiscoveryTsconfig(tsconfigPath: string): DiscoveryTsconfig {
  if (!existsSync(tsconfigPath)) return { options: null, files: [] };

  // `readConfigFile` is the typed way to tell a malformed or unreadable tsconfig
  // from a usable one; the source-file parse below reports its diagnostics only
  // through internals.
  const read = ts.readConfigFile(tsconfigPath, (path) => ts.sys.readFile(path));
  if (read.error) {
    return {
      options: null,
      files: [tsconfigPath],
      error: ts.flattenDiagnosticMessageText(read.error.messageText, ' '),
    };
  }

  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    // The one line that keeps a tsconfig from being a filesystem walk.
    readDirectory: () => [],
    fileExists: (path) => ts.sys.fileExists(path),
    // `extends` is resolved through the host, so a consumer whose `paths` live
    // in a base tsconfig keeps working.
    readFile: (path) => ts.sys.readFile(path),
  };

  // The source-file variant of the parse, because it is the one that records the
  // `extends` chain (`configFile.extendedSourceFiles`) — which the manifest hashes.
  const sourceFile = ts.readJsonConfigFile(tsconfigPath, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonSourceFileConfigFileContent(
    sourceFile,
    host,
    dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  // `parsed.errors` is deliberately ignored: with `readDirectory` stubbed the
  // file list is always empty, so TypeScript reports "No inputs were found" on
  // every well-formed tsconfig. A genuinely bad option still yields usable
  // options here, and the consumer's own `tsc` is what reports it.
  // The parse records the chain on the source file it was handed (`options.configFile`
  // is this same object, but reaches us through `CompilerOptions`' index signature
  // as a wide union — the source file is the typed way in).
  return {
    options: parsed.options,
    files: [tsconfigPath, ...(sourceFile.extendedSourceFiles ?? [])],
  };
}

/**
 * The directory a tsconfig's `paths` mappings resolve against, by TypeScript's
 * own rule: `baseUrl` when set, else the directory of the file that DECLARED the
 * `paths` (TypeScript's `pathsBasePath`, which is what makes a bare
 * `paths`-without-`baseUrl` config work).
 *
 * Both matter, and neither is the project root in general: a `paths` block
 * inherited from `config/base.json` resolves against `config/`, and a `baseUrl`
 * of `./src` means `paths` are relative to `src/`. Resolving against the project
 * root instead quietly produced candidate files that do not exist, and the
 * import simply failed to resolve.
 */
function pathsBaseDir(options: ts.CompilerOptions, fallback: string): string {
  if (typeof options.baseUrl === 'string') return options.baseUrl;
  if (typeof options.pathsBasePath === 'string') return options.pathsBasePath;
  return fallback;
}

/**
 * Construct a ts-morph `Project` configured exactly as the cold discovery path:
 * use the tsconfig's compiler options when they can be read, else fall back to
 * bare ones.
 *
 * A silent fallback is what made the EACCES above so expensive to diagnose. The
 * Project it builds has no `paths`, and go-to-definition is how a factory-based
 * controller (`class X extends createTableController(...)`) is resolved — so an
 * alias-imported factory stops resolving and EVERY route those controllers
 * contribute vanishes from the generated client, reported only as a
 * per-controller warning that blames the controller. Hence the warning below
 * names the tsconfig and what it costs.
 *
 * A MISSING tsconfig stays silent on purpose: relative imports need no `paths`,
 * so a tsconfig-less consumer is a supported setup, and a warning that fires on
 * working code is a warning nobody reads.
 *
 * `tsconfig` is the already-loaded config, so one discovery pass loads it once
 * and warns at most once; omit it and it is loaded here.
 */
export function createDiscoveryProject(
  tsconfigPath: string,
  tsconfig: DiscoveryTsconfig = loadDiscoveryTsconfig(tsconfigPath),
): Project {
  if (tsconfig.error) {
    console.warn(
      `[nestjs-codegen/fast] Could not load ${tsconfigPath}: ${tsconfig.error} — continuing WITHOUT its compiler options, so path alias imports (e.g. '@/...') will not resolve and controllers extending an alias-imported factory will contribute NO routes to the generated client.`,
    );
  }

  return new Project({
    compilerOptions: tsconfig.options ?? { ...NO_TSCONFIG_OPTIONS },
    skipAddingFilesFromTsConfig: true,
    skipLoadingLibFiles: true,
    skipFileDependencyResolution: true,
  });
}

/** Bind the per-Project discovery context (project root + tsconfig path aliases). */
export function bindDiscoveryContext(
  project: Project,
  cwd: string,
  tsconfigPath: string,
  tsconfig: DiscoveryTsconfig = loadDiscoveryTsconfig(tsconfigPath),
): void {
  const { options } = tsconfig;
  setDiscoveryContext(project, {
    projectRoot: cwd,
    tsconfigPaths: options?.paths ?? null,
    pathsBase: options ? pathsBaseDir(options, cwd) : cwd,
  });
}

/**
 * Run route extraction over every CONTROLLER source file currently in the
 * project. Only files matching the controller glob are extraction roots; DTO and
 * other imported files are pulled into the Project lazily during resolution but
 * are not themselves extraction roots. The cold path's loop visits all source
 * files, but at that point the Project contains ONLY the globbed controllers
 * (DTOs are added mid-extraction), so iterating `controllerPaths` is equivalent
 * — and necessary for the persistent Project, whose `getSourceFiles()` also
 * holds accumulated DTOs that must not be treated as controllers.
 */
export function extractRoutesFrom(
  project: Project,
  controllerPaths: Iterable<string>,
): RouteDescriptor[] {
  const routes: RouteDescriptor[] = [];
  for (const path of byPath([...controllerPaths])) {
    const sourceFile = project.getSourceFile(path);
    if (sourceFile) routes.push(...extractFromSourceFile(sourceFile, project));
  }
  return routes;
}

/**
 * Run route extraction over every source file currently in the project.
 * Byte-identical to the cold path's extraction loop — used by both.
 */
export function extractAllRoutes(project: Project): RouteDescriptor[] {
  const routes: RouteDescriptor[] = [];
  for (const sourceFile of byPath(project.getSourceFiles(), (f) => f.getFilePath())) {
    routes.push(...extractFromSourceFile(sourceFile, project));
  }
  return routes;
}

/**
 * Sort extraction roots by path, so route order — and therefore the order of
 * everything emitted from it — is a function of WHICH files exist, not of how
 * discovery happened to reach them.
 *
 * Neither caller had a defensible order to preserve. The cold path adds
 * controllers in `fast-glob`'s directory-walk order, which is I/O-completion
 * order from a concurrent walk: stable while the FS cache is warm, and not
 * stable across a cold one, so an untouched source tree could regenerate
 * `api.ts`/`routes.ts` with a controller group in a different position. The
 * watcher appends each newly-created controller to the end of its set, so its
 * output drifted from a cold run's for the rest of the session. `discoverPages`
 * has sorted its glob from the start, which is why only the controller-derived
 * artifacts ever moved.
 */
function byPath<T>(items: readonly T[], path: (item: T) => string = String): T[] {
  return [...items].sort((a, b) => {
    const [x, y] = [path(a), path(b)];
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** What the watcher knows about the files behind a {@link PersistentDiscovery.rediscover}. */
export interface RediscoverOptions {
  /** A watched file was created or deleted (a rename is both). */
  filesAddedOrRemoved?: boolean;
}

/**
 * A persistent-Project discovery session for watch mode. Holds ONE ts-morph
 * `Project` for the watcher's lifetime, re-globbing the controller set and
 * re-parsing only the file(s) that changed on each rediscovery — avoiding the
 * dominant cost of rebuilding the Project and re-parsing every controller + DTO
 * from scratch on every debounced change.
 *
 * The two type-checked programs extraction leans on (schema inference's and the
 * mixin one) load the lib files and the schema libraries' declarations, which is
 * most of a pass's cost, so they are kept too: each pass they re-read only what
 * changed on disk. When files were added or removed they are built again instead,
 * since a new file can change what an unchanged import resolves to.
 *
 * Correctness: the per-Project resolution memoization (`_findTypeCache`,
 * `_resolveNamedRefCache`, `_enumCache`) no longer auto-invalidates because the
 * Project is reused, so {@link rediscover} clears those caches on every pass.
 * Output is byte-identical to {@link discoverContractsFast}: same Project config,
 * same context binding, same extraction over the globbed controller set.
 */
export class PersistentDiscovery {
  private readonly project: Project;
  private readonly cwd: string;
  private readonly glob: string;
  /** Absolute paths of the controllers currently loaded as extraction roots. */
  private controllerPaths = new Set<string>();
  /** Every file in {@link project}, as last read from disk. */
  private readonly files = new DiskFingerprints();
  private readonly unresolved = new UnresolvedImports();

  private constructor(project: Project, cwd: string, glob: string) {
    this.project = project;
    this.cwd = cwd;
    this.glob = glob;
  }

  /**
   * Build the initial persistent Project: create it, glob + add all controllers,
   * bind the discovery context. Mirrors {@link discoverContractsFast}'s setup.
   */
  static async create(opts: FastDiscoveryOptions): Promise<PersistentDiscovery> {
    const { cwd, glob, tsconfig } = opts;
    const tsconfigPath = resolveTsconfigPath(cwd, tsconfig);
    const loaded = loadDiscoveryTsconfig(tsconfigPath);
    const project = createDiscoveryProject(tsconfigPath, loaded);
    bindDiscoveryContext(project, cwd, tsconfigPath, loaded);

    const instance = new PersistentDiscovery(project, cwd, glob);
    const files = await fg(glob, { cwd, absolute: true, onlyFiles: true });
    for (const f of files) {
      project.addSourceFileAtPath(f);
      instance.controllerPaths.add(f);
    }
    return instance;
  }

  /** Run the initial extraction (equivalent to a first `discoverContractsFast`). */
  discover(): RouteDescriptor[] {
    // A previous session in this process may have left the module-level mixin
    // Project behind, holding files as they were then.
    clearMixinTypeProject();
    clearSchemaTypeProject(this.project);
    return this.runExtraction();
  }

  /**
   * Re-discover after one or more files changed. Refreshes the changed file(s)
   * from disk (controllers AND any lazily-loaded DTO/imported files), re-globs
   * to pick up added/removed controllers, clears the per-Project caches, then
   * re-extracts. `changedPaths` is a hint; correctness does not depend on it
   * being exhaustive because re-globbing + comparing every loaded file with the
   * disk covers the set.
   */
  async rediscover(
    changedPaths?: Iterable<string>,
    options: RediscoverOptions = {},
  ): Promise<RouteDescriptor[]> {
    // 1. Refresh the files in the Project that changed on disk. This re-parses
    //    ONLY those files (the expensive ts-morph parse) — DTOs that didn't change
    //    keep their already-parsed AST. A file outside the watched globs (a schema
    //    module a controller imports) is caught here too, though no hint names it.
    //    The program lists the files resolution pulled in as well as the ones
    //    added to the Project; packages are left out.
    const hinted = new Set([...(changedPaths ?? [])].map((p) => resolve(p)));
    const program = this.project.getProgram().compilerObject;
    const sources = program
      .getSourceFiles()
      .filter(
        (file) =>
          !program.isSourceFileDefaultLibrary(file) &&
          !program.isSourceFileFromExternalLibrary(file),
      )
      .map((file) => ({ path: file.fileName, text: file.text }));
    for (const path of new Set([...hinted, ...this.files.changed(sources)])) {
      const sf = this.project.getSourceFile(path);
      if (sf && (await sf.refreshFromFileSystem()) === FileSystemRefreshResult.Deleted) {
        this.files.forget(path);
      }
    }
    // A file whose missing import now exists is parsed again, so the next program
    // resolves its imports afresh; one only resolution pulled in is dropped and
    // pulled in again the same way. Go-to-definition reads the language service's
    // program, which is only rebuilt when a file changes, so that is the one read.
    const inProject = new Set<string>(this.project.getSourceFiles().map((sf) => sf.getFilePath()));
    const definitions = this.project.getLanguageService().compilerObject.getProgram();
    for (const path of definitions ? this.unresolved.nowResolving(definitions) : []) {
      const sf = this.project.getSourceFile(path);
      if (!sf) continue;
      this.project.removeSourceFile(sf);
      if (inProject.has(path)) this.project.addSourceFileAtPathIfExists(path);
    }

    // 2. Re-glob to reconcile the controller set: add new controllers, drop
    //    removed ones. Re-glob is cheap relative to parsing.
    const globbed = new Set(
      await fg(this.glob, { cwd: this.cwd, absolute: true, onlyFiles: true }),
    );
    let controllersChanged = false;
    for (const f of globbed) {
      if (!this.controllerPaths.has(f)) {
        try {
          this.project.addSourceFileAtPath(f);
          this.controllerPaths.add(f);
          controllersChanged = true;
        } catch {
          /* file vanished between glob and add — ignore */
        }
      }
    }
    for (const f of this.controllerPaths) {
      if (!globbed.has(f)) {
        const sf = this.project.getSourceFile(f);
        if (sf) this.project.removeSourceFile(sf);
        this.controllerPaths.delete(f);
        controllersChanged = true;
      }
    }

    if (controllersChanged || options.filesAddedOrRemoved) {
      clearMixinTypeProject();
      clearSchemaTypeProject(this.project);
    } else {
      invalidateMixinTypeProject();
      invalidateSchemaTypeProject(this.project);
    }
    return this.runExtraction();
  }

  /** Clear stale per-Project caches, then extract over the controller set. */
  private runExtraction(): RouteDescriptor[] {
    clearTypeResolutionCaches(this.project);
    clearEnumCache(this.project);
    return extractRoutesFrom(this.project, this.controllerPaths);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the string value from a decorator argument that is a string literal. */
function decoratorStringArg(decoratorExpr: Node | undefined): string | undefined {
  if (!decoratorExpr) return undefined;
  if (Node.isStringLiteral(decoratorExpr)) return decoratorExpr.getLiteralValue();
  if (Node.isArrayLiteralExpression(decoratorExpr)) {
    const first = decoratorExpr.getElements()[0];
    if (first && Node.isStringLiteral(first)) return first.getLiteralValue();
  }
  return undefined;
}

/**
 * Derive the route name from a controller class name and method name.
 * Strips the `Controller` suffix from the class name and lowercases the first letter.
 * e.g. `UsersController.list` → `users.list`
 */
export function deriveRouteName(className: string, methodName: string): string {
  const noSuffix = className.replace(/Controller$/, '');
  if (!noSuffix) {
    throw new Error(
      `Controller class name "${className}" derives empty route segment after stripping "Controller". Add an @As(...) override.`,
    );
  }
  const segment = noSuffix.charAt(0).toLowerCase() + noSuffix.slice(1);
  return `${segment}.${methodName}`;
}

/**
 * Derive just the class segment (no method) from a controller class name.
 * Strips the `Controller` suffix and lowercases the first letter.
 */
export function deriveClassSegment(className: string): string {
  const noSuffix = className.replace(/Controller$/, '');
  if (!noSuffix) {
    throw new Error(
      `Controller class name "${className}" derives empty route segment after stripping "Controller". Add an @As(...) override at the class level.`,
    );
  }
  return noSuffix.charAt(0).toLowerCase() + noSuffix.slice(1);
}

/**
 * Compose the final route name from class-level and method-level @As decorators.
 * Rule:
 *   classPortion  = class @As value  ?? deriveClassSegment(className)
 *   methodPortion = method @As value ?? methodName
 *   result        = `${classPortion}.${methodPortion}`
 */
export function resolveRouteName(
  className: string,
  methodName: string,
  classAs: string | undefined,
  methodAs: string | undefined,
): string {
  const classPortion = classAs ?? deriveClassSegment(className);
  const methodPortion = methodAs ?? methodName;
  return `${classPortion}.${methodPortion}`;
}

/** Join two URL path segments, normalising duplicate slashes. */
export function joinPaths(prefix: string, suffix: string): string {
  if (!prefix && !suffix) return '/';
  if (!prefix) return suffix.startsWith('/') ? suffix : `/${suffix}`;
  if (!suffix) return prefix.startsWith('/') ? prefix : `/${prefix}`;

  // Leading slash on the prefix too: `@Controller('items')` + `@Post(':id')`
  // otherwise yielded 'items/:id' while `@Controller('items')` alone yielded
  // '/items'. The client's buildUrl() normalises this before requesting, so the
  // inconsistency never broke a URL — but it reached the emitted ROUTES map and
  // the OpenAPI export, where a path without a leading slash is invalid.
  const withLeadingSlash = prefix.startsWith('/') ? prefix : `/${prefix}`;
  const p = withLeadingSlash.endsWith('/') ? withLeadingSlash.slice(0, -1) : withLeadingSlash;
  const s = suffix.startsWith('/') ? suffix : `/${suffix}`;
  const combined = p + s;
  return combined === '' ? '/' : combined;
}

/** Extract path params from a URL pattern string, e.g. `/users/:id` → [{name:'id',source:'path'}] */
function extractParams(
  path: string,
): Array<{ name: string; source: 'path' | 'query' | 'body' | 'header' }> {
  const matches = path.matchAll(/:(\w+)/g);
  return Array.from(matches).map((m) => ({ name: m[1] as string, source: 'path' as const }));
}

// ---------------------------------------------------------------------------
// HTTP method decorator names recognised by the fast path
// ---------------------------------------------------------------------------

const HTTP_METHOD_DECORATORS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};

// ---------------------------------------------------------------------------
// Per-file extraction
// ---------------------------------------------------------------------------

/** Resolved HTTP verb + handler sub-path read from a method's NestJS verb decorator. */
interface ResolvedVerb {
  httpMethod: string;
  handlerPath: string;
}

/**
 * Read the HTTP verb + sub-path from a method's NestJS verb decorator
 * (`@Get`/`@Post`/…). Returns null when the method carries no verb decorator.
 */
function resolveVerb(method: MethodDeclaration): ResolvedVerb | null {
  for (const [decoratorName, verb] of Object.entries(HTTP_METHOD_DECORATORS)) {
    const httpDecorator = method.getDecorator(decoratorName);
    if (httpDecorator) {
      const httpArgs = httpDecorator.getArguments();
      const pathArg = httpArgs[0];
      return { httpMethod: verb, handlerPath: decoratorStringArg(pathArg) ?? '' };
    }
  }
  // `@Sse('path')` is a server-sent-events endpoint — a GET on the wire.
  const sseDecorator = method.getDecorator('Sse');
  if (sseDecorator) {
    const pathArg = sseDecorator.getArguments()[0];
    return { httpMethod: 'GET', handlerPath: decoratorStringArg(pathArg) ?? '' };
  }
  return null;
}

/**
 * Read an `@As(...)` decorator value off a node (class or method).
 * Throws when the decorator is present but its argument is empty — preserving
 * the @ApplyContract arm's strict policy, unified across both route arms.
 * Returns undefined when no `@As` decorator is present.
 */
function readAsDecorator(
  node: ClassDeclaration | MethodDeclaration,
  label: string,
): string | undefined {
  const asDecorator = node.getDecorator('As');
  if (!asDecorator) return undefined;
  const asName = decoratorStringArg(asDecorator.getArguments()[0]);
  if (!asName) {
    throw new Error(`@As decorator on ${label} must have a non-empty string argument.`);
  }
  return asName;
}

/**
 * Build a {@link RouteDescriptor} and register its name for collision detection.
 * Throws on a duplicate route name across the file's contracted/plain routes.
 */
function buildRoute(args: {
  className: string;
  methodName: string;
  resolvedMethod: string;
  combinedPath: string;
  classAs: string | undefined;
  methodAs: string | undefined;
  sourceFile: SourceFile;
  seenNames: Map<string, string>;
  contractSource: ContractSource;
  mixin?: MixinBinding | undefined;
}): RouteDescriptor {
  const {
    className,
    methodName,
    resolvedMethod,
    combinedPath,
    classAs,
    methodAs,
    sourceFile,
    seenNames,
    contractSource,
    mixin,
  } = args;

  const routeName = resolveRouteName(className, methodName, classAs, methodAs);

  // Collision detection across routes in the same file.
  const qualifiedRef = `${className}.${methodName}`;
  const existing = seenNames.get(routeName);
  if (existing !== undefined) {
    throw new Error(
      `Route name collision: "${routeName}" is used by both "${existing}" and "${qualifiedRef}". Use @As(...) to give one of them a unique name.`,
    );
  }
  seenNames.set(routeName, qualifiedRef);

  return {
    method: resolvedMethod,
    path: combinedPath,
    name: routeName,
    params: extractParams(combinedPath),
    controllerRef: {
      className,
      methodName,
      filePath: sourceFile.getFilePath(),
      ...(mixin ? { mixin } : {}),
    },
    contract: { contractSource },
  };
}

/**
 * Build a route from an `@ApplyContract` method. Returns null when the contract
 * cannot be resolved or the method lacks an HTTP verb decorator.
 */
function extractContractRoute(args: {
  cls: ClassDeclaration;
  method: MethodDeclaration;
  applyContractDecorator: import('ts-morph').Decorator;
  verb: ResolvedVerb | null;
  prefix: string;
  className: string;
  sourceFile: SourceFile;
  project: Project;
  seenNames: Map<string, string>;
  mixin?: MixinBinding | undefined;
}): RouteDescriptor | null {
  const {
    cls,
    method,
    applyContractDecorator,
    verb,
    prefix,
    className,
    sourceFile,
    project,
    seenNames,
    mixin,
  } = args;

  const firstDecoratorArg = applyContractDecorator.getArguments()[0];
  if (!firstDecoratorArg) return null;

  // Resolve contract definition from inline call or identifier.
  let contractDef: ParsedContractDef | null = null;
  // When the contract is a named const we can import, re-export its members
  // (`<const>.body` / `<const>.query`) for perfect parity.
  let bodyZodRef: TypeRef | null = null;
  let queryZodRef: TypeRef | null = null;

  if (Node.isCallExpression(firstDecoratorArg)) {
    contractDef = parseDefineContractCall(firstDecoratorArg, project);
  } else if (Node.isIdentifier(firstDecoratorArg)) {
    const identName = firstDecoratorArg.getText();
    // Resolve the const — locally OR by following imports / barrel re-exports to
    // its declaring file (ts-morph walks the import to the declaration).
    const resolvedVar = resolveImportedVariable(identName, sourceFile, project);
    if (!resolvedVar) {
      console.warn(
        `[nestjs-codegen/fast] Cannot resolve contract identifier '${identName}' applied in ${sourceFile.getFilePath()} — the import could not be followed to a declaration; skipping`,
      );
      return null;
    }

    const { decl: varDecl, file: declFile } = resolvedVar;
    const initializer = varDecl.getInitializer();
    if (!initializer) return null;

    contractDef = parseDefineContractCall(initializer, project);
    // Re-export the named contract's schema members (Path A). Only when the
    // const is exported so forms.ts can import it. The ref points at the const's
    // DECLARING file (which may differ from the controller for a cross-file ref),
    // and uses the LOCAL alias the controller imported it under for re-export.
    if (contractDef && varDecl.isExported()) {
      const filePath = declFile.getFilePath();
      if (contractDef.body !== null) {
        bodyZodRef = { name: `${identName}.body`, filePath };
      }
      if (contractDef.query !== null) {
        queryZodRef = { name: `${identName}.query`, filePath };
      }
    }
  } else {
    console.warn(
      `[nestjs-codegen/fast] @ApplyContract arg is not an identifier or call expression in ${sourceFile.getFilePath()} — skipping`,
    );
    return null;
  }

  if (!contractDef) return null;

  // Method + path always come from NestJS decorators — skip if absent.
  if (!verb) return null;
  const resolvedPath = joinPaths(prefix, verb.handlerPath);
  const methodName = method.getName();

  const classAs = readAsDecorator(cls, `class ${className}`);
  const methodAs = readAsDecorator(method, `${className}.${methodName}`);

  return buildRoute({
    className,
    methodName,
    resolvedMethod: verb.httpMethod,
    combinedPath: resolvedPath,
    classAs,
    methodAs,
    sourceFile,
    seenNames,
    mixin,
    contractSource: {
      query: contractDef.query,
      body: contractDef.body,
      response: contractDef.response,
      error: contractDef.error,
      // Path A: capture both the importable ref and the raw text. The emitter
      // prefers inlining the text (client-safe — re-exporting from a controller
      // would drag server-only deps into the client bundle).
      bodyZodRef,
      bodyZodText: contractDef.bodyZodText,
      queryZodRef,
      queryZodText: contractDef.queryZodText,
    },
  });
}

/**
 * Build a route from a plain HTTP-verb method (no `@ApplyContract`), extracting
 * any DTO-based contract info. Returns null when the method lacks a verb.
 */
function extractDtoRoute(args: {
  cls: ClassDeclaration;
  method: MethodDeclaration;
  verb: ResolvedVerb | null;
  prefix: string;
  className: string;
  sourceFile: SourceFile;
  project: Project;
  seenNames: Map<string, string>;
  mixin?: MixinBinding | undefined;
}): RouteDescriptor | null {
  const { cls, method, verb, prefix, className, sourceFile, project, seenNames, mixin } = args;

  if (!verb) return null;

  const combined = joinPaths(prefix, verb.handlerPath);
  const methodName = method.getName();

  const classAs = readAsDecorator(cls, `class ${className}`);
  const methodAs = readAsDecorator(method, `${className}.${methodName}`);

  // Types resolve in the file that DECLARES the handler, which for a route
  // inherited from a factory-produced base is the factory's file, not the
  // controller's. Resolving a `@Body() body: ExportDto` against the controller —
  // where nothing imports `ExportDto` — silently yielded `unknown`, so an
  // inherited route reached the client with an untyped body. The filter pass
  // already resolves from `method.getSourceFile()` for this exact reason. For a
  // route declared on the controller itself the two files are the same.
  const dtoContract = extractDtoContract(method, method.getSourceFile(), project, mixin, cls);

  // An inherited method annotates its return with the factory's type
  // parameters, which only bind at the derived class — resolve those through
  // the checker. Methods declared on the controller itself keep the syntactic
  // path.
  const mixinResponse = mixin ? resolveInstantiatedReturnType(cls, methodName) : undefined;

  return buildRoute({
    className,
    methodName,
    resolvedMethod: verb.httpMethod,
    combinedPath: combined,
    classAs,
    methodAs,
    sourceFile,
    seenNames,
    mixin,
    contractSource: {
      query: dtoContract?.query ?? null,
      body: dtoContract?.body ?? null,
      response: mixinResponse ?? dtoContract?.response ?? 'unknown',
      error: dtoContract?.error ?? null,
      paramTypes: dtoContract?.paramTypes ?? null,
      queryRef: dtoContract?.queryRef ?? null,
      bodyRef: dtoContract?.bodyRef ?? null,
      responseRef: dtoContract?.responseRef ?? null,
      errorRef: dtoContract?.errorRef ?? null,
      filterFields: dtoContract?.filterFields ?? null,
      filterFieldTypes: dtoContract?.filterFieldTypes ?? null,
      filterSource: dtoContract?.filterSource ?? null,
      formWarnings: dtoContract?.formWarnings ?? [],
      bodySchema: dtoContract?.bodySchema ?? null,
      querySchema: dtoContract?.querySchema ?? null,
      ...paramZodRefs(
        dtoContract?.bodyZodRef ?? null,
        dtoContract?.queryZodRef ?? null,
        dtoContract?.paramSchemaSkips ?? [],
      ),
      stream: dtoContract?.stream ?? false,
      multipart: dtoContract?.multipart ?? false,
      multipartBody: dtoContract?.multipartBody ?? null,
      binaryResponse: dtoContract?.binaryResponse ?? false,
      asQuery: dtoContract?.asQuery ?? false,
    },
  });
}

/**
 * The re-exportable zod schemas of a `@Body({ schema })` / `@Query({ schema })`
 * route, as contract-source fields. Empty when there are none, so a route without
 * them carries the same fields it always has.
 */
function paramZodRefs(
  bodyZodRef: TypeRef | null,
  queryZodRef: TypeRef | null,
  paramSchemaSkips: ParamSchemaSkip[],
): Pick<ContractSource, 'bodyZodRef' | 'queryZodRef' | 'zodRefOrigin' | 'paramSchemaSkips'> {
  const skips = paramSchemaSkips.length > 0 ? { paramSchemaSkips } : {};
  if (!bodyZodRef && !queryZodRef) return skips;
  return { bodyZodRef, queryZodRef, zodRefOrigin: 'param', ...skips };
}

function extractFromSourceFile(sourceFile: SourceFile, project: Project): RouteDescriptor[] {
  const routes: RouteDescriptor[] = [];
  // Track derived/assigned names to detect collisions: name → fully-qualified method ref
  const seenNames = new Map<string, string>();

  for (const cls of sourceFile.getClasses()) {
    // Find @Controller(...) decorator
    const controllerDecorator = cls.getDecorator('Controller');
    if (!controllerDecorator) continue;

    // Determine controller path prefix
    const firstArg = controllerDecorator.getArguments()[0];
    const prefix = decoratorStringArg(firstArg) ?? '';

    const className = cls.getName() ?? 'Unknown';

    // A controller may inherit its routes from a base class produced by a
    // factory (`class X extends createTableController(Entity) {}`). Nest routes
    // those at runtime via the prototype chain; follow the same link statically.
    const inherited = resolveInheritedMethods(cls);
    const mixinBinding: MixinBinding | undefined = inherited
      ? {
          factoryName: inherited.factoryName,
          factoryFilePath: inherited.factoryFilePath,
          classArgs: inherited.classArgs,
          namedClassArgs: inherited.namedClassArgs,
        }
      : undefined;
    // A derived class may OVERRIDE an inherited route (to add route-param
    // scoping, a richer populate, a custom mapper). Its own declaration wins:
    // including both would emit two routes with the same name and trip the
    // collision check, while dropping the inherited siblings would silently lose
    // every route the subclass did not override.
    const ownMethods = cls.getMethods();
    const ownNames = new Set(ownMethods.map((m) => m.getName()));
    const methods: Array<{ method: MethodDeclaration; mixin?: MixinBinding | undefined }> = [
      ...ownMethods.map((method) => ({ method, mixin: mixinBinding })),
      ...(inherited?.methods ?? [])
        .filter((method) => !ownNames.has(method.getName()))
        .map((method) => ({ method, mixin: mixinBinding })),
    ];

    for (const { method, mixin } of methods) {
      const verb = resolveVerb(method);
      const applyContractDecorator = method.getDecorator('ApplyContract');

      const route = applyContractDecorator
        ? extractContractRoute({
            cls,
            method,
            applyContractDecorator,
            verb,
            prefix,
            className,
            sourceFile,
            project,
            seenNames,
            mixin,
          })
        : extractDtoRoute({
            cls,
            method,
            verb,
            prefix,
            className,
            sourceFile,
            project,
            seenNames,
            mixin,
          });

      if (route) routes.push(route);
    }
  }

  return routes;
}
