import { dirname, resolve } from 'node:path';
import {
  type ClassDeclaration,
  type EnumDeclaration,
  type InterfaceDeclaration,
  Node,
  type Project,
  type SourceFile,
  type TypeNode,
  type VariableDeclaration,
} from 'ts-morph';
import type { TypeRef } from './types.js';

/**
 * Type-reference resolution: the leaf module of the discovery DAG. Owns the
 * per-invocation discovery context (project root + tsconfig path aliases) and
 * the "follow a name/TypeNode to its declaring file" machinery shared by every
 * other discovery module.
 */

// ---------------------------------------------------------------------------
// Discovery context — scoped per `discoverContractsFast` invocation.
// Keyed off the per-invocation ts-morph `Project` (every resolution entry point
// already threads it), so concurrent invocations each get an isolated context
// with no shared mutable global to corrupt.
// ---------------------------------------------------------------------------

export interface DiscoveryContext {
  projectRoot: string;
  tsconfigPaths: Record<string, string[]> | null;
  /**
   * Directory the {@link tsconfigPaths} mappings resolve against — TypeScript's
   * `baseUrl ?? pathsBasePath`, which is NOT the project root in general (a
   * `paths` block inherited from `config/base.json` resolves against `config/`).
   * Defaults to {@link projectRoot} when absent.
   */
  pathsBase?: string;
}

const _EMPTY_CTX: DiscoveryContext = { projectRoot: '', tsconfigPaths: null };

/** Per-`Project` discovery context. WeakMap so contexts die with their project. */
const _ctxByProject = new WeakMap<Project, DiscoveryContext>();

/** Associate a discovery context with a `Project` for the duration of a run. */
export function setDiscoveryContext(project: Project, ctx: DiscoveryContext): void {
  _ctxByProject.set(project, ctx);
}

function _ctxFor(project: Project): DiscoveryContext {
  return _ctxByProject.get(project) ?? _EMPTY_CTX;
}

const _debug = process.env.NESTJS_INERTIA_DEBUG === '1';
export function dbg(...args: unknown[]) {
  if (_debug) console.log('[codegen:debug]', ...args);
}

// `paths` now come from the one tsconfig load in `contracts-fast.ts`
// (`loadDiscoveryTsconfig`). The reader that used to live here parsed the raw
// JSON itself, so it saw neither `extends` (a consumer whose `paths` live in a
// base tsconfig got none) nor block comments, and it silently disagreed with the
// options the Project was built from.

// ---------------------------------------------------------------------------
// Type-declaration lookup
// ---------------------------------------------------------------------------

export type TypeDeclResult =
  | { kind: 'class'; decl: ClassDeclaration; file: SourceFile }
  | { kind: 'interface'; decl: InterfaceDeclaration; file: SourceFile }
  | { kind: 'typeAlias'; typeNode: TypeNode | undefined; file: SourceFile; text: string }
  | { kind: 'enum'; members: string[] };

/**
 * The value of each member of `decl`, undefined where it is not static.
 *
 * Read off the syntax when that settles it, which is a literal or the number
 * after the last one. The checker gives the same answer, but asking it builds a
 * program over everything the loaded files import — in an app whose controllers
 * reach its services, all of it. It is asked only about what is left: a member
 * computed from others, or one after it.
 */
function enumValues(decl: EnumDeclaration): Array<string | number | undefined> {
  const values: Array<string | number | undefined> = [];
  // An ambient enum's members have no value unless they state one.
  const counts = !decl.isAmbient();
  let next: number | undefined = 0;
  for (const member of decl.getMembers()) {
    const init = member.getInitializer();
    const literal: string | number | undefined = init
      ? literalValue(init)
      : counts
        ? next
        : undefined;
    const value: string | number | undefined = literal ?? member.getValue();
    values.push(value);
    next = typeof value === 'number' ? value + 1 : undefined;
  }
  return values;
}

function literalValue(node: Node): string | number | undefined {
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralValue();
  }
  if (Node.isNumericLiteral(node)) return Number(node.compilerNode.text);
  return undefined;
}

/**
 * Try to find a type declaration (class, interface, type alias, enum) in a source file.
 */
export function findTypeInFile(name: string, file: SourceFile): TypeDeclResult | null {
  const cls = file.getClass(name);
  if (cls) return { kind: 'class', decl: cls, file };

  const iface = file.getInterface(name);
  if (iface) return { kind: 'interface', decl: iface, file };

  const alias = file.getTypeAlias(name);
  if (alias) {
    const typeNode = alias.getTypeNode();
    return {
      kind: 'typeAlias',
      typeNode,
      file,
      text: typeNode ? typeNode.getText() : 'unknown',
    };
  }

  const enumDecl = file.getEnum(name);
  if (enumDecl) {
    const values = enumValues(enumDecl);
    const members = enumDecl.getMembers().map((m, index) => {
      const val = values[index];
      // String value → quoted literal ("active"); numeric value → numeric
      // literal (1). Fall back to the member NAME only when the value can't be
      // resolved statically (e.g. a computed member).
      if (typeof val === 'string' || typeof val === 'number') return JSON.stringify(val);
      return JSON.stringify(m.getName());
    });
    return { kind: 'enum', members };
  }

  return null;
}

/**
 * Follow import declarations to find a type in another file.
 */
export function resolveModuleSpecifier(
  moduleSpecifier: string,
  sourceFile: SourceFile,
  project: Project,
): string[] {
  if (moduleSpecifier.startsWith('.')) {
    const dir = dirname(sourceFile.getFilePath());
    // A specifier names the RUNTIME file (`./x.dto.js`, NodeNext style); its types
    // live in the matching source or declaration file. Bundled package declarations
    // import their chunks this way too — `./tool-X.cjs` from `index.d.cts` has its
    // types in `tool-X.d.cts` — so each runtime extension maps to its declaration
    // counterparts, after the source ones.
    const ext = /\.(c|m)?(j|t)sx?$/.exec(moduleSpecifier)?.[0];
    const base = ext ? moduleSpecifier.slice(0, -ext.length) : moduleSpecifier;
    const flavour = ext?.startsWith('.c') ? 'c' : ext?.startsWith('.m') ? 'm' : '';
    const candidates = [
      resolve(dir, `${base}.${flavour}ts`),
      ...(flavour === '' ? [resolve(dir, `${base}.tsx`)] : []),
      resolve(dir, `${moduleSpecifier}.ts`),
      resolve(dir, moduleSpecifier, 'index.ts'),
      resolve(dir, `${base}.d.${flavour}ts`),
      ...(ext === undefined ? [resolve(dir, moduleSpecifier, 'index.d.ts')] : []),
    ];
    return [...new Set(candidates)];
  }

  // Try to resolve path aliases via the tsconfig's `paths`.
  const ctx = _ctxFor(project);
  const baseUrl = ctx.pathsBase ?? ctx.projectRoot;
  const tsconfigPaths = ctx.tsconfigPaths;

  dbg(
    'resolveModuleSpecifier',
    moduleSpecifier,
    'paths:',
    JSON.stringify(tsconfigPaths),
    'baseUrl:',
    baseUrl,
  );

  if (tsconfigPaths) {
    for (const [pattern, mappings] of Object.entries(tsconfigPaths)) {
      const prefix = pattern.replace('*', '');
      if (moduleSpecifier.startsWith(prefix)) {
        const rest = moduleSpecifier.slice(prefix.length);
        const candidates: string[] = [];
        for (const mapping of mappings) {
          const resolved = resolve(baseUrl, mapping.replace('*', rest));
          candidates.push(`${resolved}.ts`, resolve(resolved, 'index.ts'));
        }
        dbg('  resolved candidates:', candidates);
        return candidates;
      }
    }
  }

  return [];
}

export function resolveImportedType(
  name: string,
  sourceFile: SourceFile,
  project: Project,
  seen: Set<string> = new Set(),
): TypeDeclResult | null {
  for (const importDecl of sourceFile.getImportDeclarations()) {
    // Match on the LOCAL name: bundled declaration files import under an alias
    // (`import { p as ToolKind } from './chunk'`), and the local name is what the
    // file's own `export { ToolKind }` and its type references use.
    const namedImport = importDecl
      .getNamedImports()
      .find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name);
    if (!namedImport) continue;
    // The source-side (pre-alias) name to look up in the target module.
    const sourceName = namedImport.getName();

    const moduleSpecifier = importDecl.getModuleSpecifierValue();
    const candidates = resolveModuleSpecifier(moduleSpecifier, sourceFile, project);

    for (const candidate of candidates) {
      let importedFile = project.getSourceFile(candidate);
      if (!importedFile) {
        try {
          importedFile = project.addSourceFileAtPath(candidate);
        } catch {
          continue;
        }
      }
      const result = findTypeInFile(sourceName, importedFile);
      if (result) return result;
      // The target module may itself re-export the symbol from elsewhere
      // (`export { X } from './mod'` or `import { X } ...; export { X }`).
      const viaReExport = resolveReExportedType(sourceName, importedFile, project, new Set());
      if (viaReExport) return viaReExport;
    }

    // Bare node_modules specifier (e.g. `@scope/pkg`): our manual relative /
    // tsconfig-paths resolver yields no candidates. Fall back to the TS
    // compiler's own module resolution, which locates the package's `.d.ts`
    // declaration file. This is what lets a `@Filterable({ entity: X })` whose
    // entity lives in an external package still be resolved (and its columns
    // enumerated from the declaration file), rather than silently degrading the
    // route to a non-filter route.
    if (candidates.length === 0) {
      const viaCompiler = resolveBareSpecifierType(sourceName, importDecl, project);
      if (viaCompiler) return viaCompiler;
    }
  }
  // The current file may re-export the symbol from another module. `seen` is the
  // caller's walk when there is one: `resolveReExportedType` reaches here for a bare
  // `export { X }`, and a fresh set would let a symbol that resolves to no type
  // (an unmatched import, a value) re-enter the same file forever.
  return resolveReExportedType(name, sourceFile, project, seen);
}

/**
 * Resolve `name` against a bare (node_modules) import specifier using the TS
 * compiler's module resolution. `getModuleSpecifierSourceFile()` returns the
 * declaration (`.d.ts`) or source file the package resolves to; we then look up
 * the type there (and follow that file's own re-exports / barrels).
 */
function resolveBareSpecifierType(
  name: string,
  importDecl: import('ts-morph').ImportDeclaration,
  project: Project,
): TypeDeclResult | null {
  let target: SourceFile | undefined;
  try {
    target = importDecl.getModuleSpecifierSourceFile();
  } catch {
    return null;
  }
  if (!target) return null;
  const direct = findTypeInFile(name, target);
  if (direct) return direct;
  return resolveReExportedType(name, target, project, new Set());
}

/**
 * Follow `export { X } from './mod'` / `export * from './mod'` re-exports, and
 * bare `export { X }` statements that re-publish a previously-imported symbol,
 * to find a type declaration in a sibling module. Guards against import cycles
 * via `seen`, keyed by file AND name: one file may legitimately be walked for two
 * names (`export { A } from './a'; export { A as B }` reaches it for `B`, then `A`).
 */
function resolveReExportedType(
  name: string,
  file: SourceFile,
  project: Project,
  seen: Set<string>,
): TypeDeclResult | null {
  const visit = `${file.getFilePath()}#${name}`;
  if (seen.has(visit)) return null;
  seen.add(visit);

  for (const exportDecl of file.getExportDeclarations()) {
    const moduleSpecifier = exportDecl.getModuleSpecifierValue();
    const namedExports = exportDecl.getNamedExports();

    // `export { X } from './mod'` — only follow when X (or its alias source) matches.
    if (moduleSpecifier) {
      const hasStar = namedExports.length === 0; // `export * from './mod'`
      const reExportsName = namedExports.some(
        (n) => (n.getAliasNode()?.getText() ?? n.getName()) === name,
      );
      if (!hasStar && !reExportsName) continue;
      // The source-side name (before any alias rename).
      const sourceName = hasStar
        ? name
        : (namedExports
            .find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name)
            ?.getName() ?? name);
      const target = followModuleForType(sourceName, moduleSpecifier, file, project, seen);
      if (target) return target;
      continue;
    }

    // `export { X }` (no module specifier) — X was imported above into this file.
    const reExportsName = namedExports.some(
      (n) => (n.getAliasNode()?.getText() ?? n.getName()) === name,
    );
    if (!reExportsName) continue;
    const sourceName =
      namedExports.find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name)?.getName() ??
      name;
    const local = findTypeInFile(sourceName, file);
    if (local) return local;
    const imported = resolveImportedType(sourceName, file, project, seen);
    if (imported) return imported;
  }
  return null;
}

function followModuleForType(
  name: string,
  moduleSpecifier: string,
  fromFile: SourceFile,
  project: Project,
  seen: Set<string>,
): TypeDeclResult | null {
  const candidates = resolveModuleSpecifier(moduleSpecifier, fromFile, project);
  for (const candidate of candidates) {
    let importedFile = project.getSourceFile(candidate);
    if (!importedFile) {
      try {
        importedFile = project.addSourceFileAtPath(candidate);
      } catch {
        continue;
      }
    }
    const result = findTypeInFile(name, importedFile);
    if (result) return result;
    const viaReExport = resolveReExportedType(name, importedFile, project, seen);
    if (viaReExport) return viaReExport;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Variable-declaration (const) lookup — for cross-file @ApplyContract refs
// ---------------------------------------------------------------------------

/** A resolved value-level `const`/variable declaration plus its declaring file. */
export interface VariableDeclResult {
  decl: VariableDeclaration;
  file: SourceFile;
}

/**
 * Resolve an identifier that names a value-level `const` (e.g. an imported
 * `defineContract(...)` result applied via `@ApplyContract(thatConst)`) to its
 * variable declaration and declaring file. Resolution order:
 *   1. local declaration in the current file;
 *   2. follow the file's import declarations to the declaring module;
 *   3. follow `export { X } from './mod'` / `export *` re-exports (barrels).
 *
 * Returns null when the identifier cannot be resolved to a variable declaration
 * (the caller then warns + skips, preserving the prior behavior).
 */
export function resolveImportedVariable(
  name: string,
  sourceFile: SourceFile,
  project: Project,
): VariableDeclResult | null {
  const local = sourceFile.getVariableDeclaration(name);
  if (local) return { decl: local, file: sourceFile };
  return resolveVariableViaImports(name, sourceFile, project, new Set());
}

/** Follow the file's import declarations to a variable declaration in another module. */
function resolveVariableViaImports(
  name: string,
  sourceFile: SourceFile,
  project: Project,
  seen: Set<string>,
): VariableDeclResult | null {
  for (const importDecl of sourceFile.getImportDeclarations()) {
    const namedImport = importDecl
      .getNamedImports()
      .find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name);
    if (!namedImport) continue;
    // The source-side (pre-alias) name to look up in the target module.
    const sourceName = namedImport.getName();
    const moduleSpecifier = importDecl.getModuleSpecifierValue();
    const found = followModuleForVariable(sourceName, moduleSpecifier, sourceFile, project, seen);
    if (found) return found;
  }
  return null;
}

/** Resolve `name` to a variable declaration inside the module at `moduleSpecifier`. */
function followModuleForVariable(
  name: string,
  moduleSpecifier: string,
  fromFile: SourceFile,
  project: Project,
  seen: Set<string>,
): VariableDeclResult | null {
  const candidates = resolveModuleSpecifier(moduleSpecifier, fromFile, project);
  for (const candidate of candidates) {
    let importedFile = project.getSourceFile(candidate);
    if (!importedFile) {
      try {
        importedFile = project.addSourceFileAtPath(candidate);
      } catch {
        continue;
      }
    }
    const found = resolveVariableInFile(name, importedFile, project, seen);
    if (found) return found;
  }
  return null;
}

/**
 * Find a variable declaration `name` in `file`: directly, then via re-exports
 * (`export { X } from './mod'`, `export *`, bare `export { X }`) and that file's
 * own imports. Guards against import/re-export cycles via `seen`.
 */
function resolveVariableInFile(
  name: string,
  file: SourceFile,
  project: Project,
  seen: Set<string>,
): VariableDeclResult | null {
  const filePath = file.getFilePath();
  if (seen.has(filePath)) return null;
  seen.add(filePath);

  const local = file.getVariableDeclaration(name);
  if (local) return { decl: local, file };

  for (const exportDecl of file.getExportDeclarations()) {
    const moduleSpecifier = exportDecl.getModuleSpecifierValue();
    const namedExports = exportDecl.getNamedExports();

    if (moduleSpecifier) {
      const hasStar = namedExports.length === 0; // `export * from './mod'`
      const reExport = namedExports.find(
        (n) => (n.getAliasNode()?.getText() ?? n.getName()) === name,
      );
      if (!hasStar && !reExport) continue;
      const sourceName = hasStar ? name : (reExport?.getName() ?? name);
      const found = followModuleForVariable(sourceName, moduleSpecifier, file, project, seen);
      if (found) return found;
      continue;
    }

    // Bare `export { X }` — X was imported into this file above.
    const reExport = namedExports.find(
      (n) => (n.getAliasNode()?.getText() ?? n.getName()) === name,
    );
    if (!reExport) continue;
    const sourceName = reExport.getName();
    const viaImports = resolveVariableViaImports(sourceName, file, project, seen);
    if (viaImports) return viaImports;
  }
  return null;
}

/**
 * Per-`Project` memoization of {@link findType}. Within one discovery run the
 * `Project` is effectively immutable (`addSourceFileAtPath` is idempotent and
 * `getSourceFile` returns the existing instance), so the same `(file, name)`
 * pair always resolves to the same declaration. The same type/enum would
 * otherwise be fully re-resolved on every reference — O(routes × DTOs × imports).
 *
 * Keyed by `Project` via a WeakMap so the cache dies with its project and there
 * is no cross-run staleness: every `discoverContractsFast` call (and every watch
 * change) builds a fresh `Project`, hence a fresh cache. Null results are cached
 * too (use `.has` to distinguish "cached null" from "not yet computed").
 */
const _findTypeCache = new WeakMap<Project, Map<string, TypeDeclResult | null>>();

/**
 * Evict the per-`Project` resolution caches for a Project. Required by the watch
 * mode, which reuses ONE persistent `Project` across file changes: without a
 * fresh Project per run the WeakMap entries would otherwise never auto-invalidate,
 * so a changed file would resolve against stale, pre-change declarations. Clearing
 * the whole per-Project map on each change is the simple, always-correct choice
 * (the cold one-shot path keeps building a fresh Project and never calls this).
 */
export function clearTypeResolutionCaches(project: Project): void {
  _findTypeCache.delete(project);
  _resolveNamedRefCache.delete(project);
}

/**
 * Find a type declaration by name: first in the current file, then by following imports.
 */
export function findType(
  name: string,
  sourceFile: SourceFile,
  project: Project,
): TypeDeclResult | null {
  let byKey = _findTypeCache.get(project);
  if (byKey === undefined) {
    byKey = new Map();
    _findTypeCache.set(project, byKey);
  }
  const key = `${sourceFile.getFilePath()} ${name}`;
  if (byKey.has(key)) return byKey.get(key) ?? null;
  const local = findTypeInFile(name, sourceFile);
  const result = local ?? resolveImportedType(name, sourceFile, project);
  byKey.set(key, result);
  return result;
}

// ---------------------------------------------------------------------------
// Importable named-ref resolution
// ---------------------------------------------------------------------------

/** The declaration kinds a `resolveTypeRef` call will accept as an importable ref. */
export type TypeRefKind = 'class' | 'interface' | 'typeAlias' | 'enum';

export interface ResolveTypeRefOptions {
  /**
   * Declaration kinds accepted as an importable named ref (applied identically
   * to local and imported declarations). The two call sites differ only here:
   *   - body/query/response refs accept class + interface;
   *   - `@FilterFor` param refs also accept enum + type alias.
   */
  kinds: TypeRefKind[];
  /**
   * Honour a bare (node_modules) import specifier — emit `{ name, filePath: spec }`
   * so the emitter imports straight from the package. tsconfig path aliases are
   * excluded (they resolve to files instead). Off for the body/query/response
   * path (which only ever points at project source files).
   */
  allowBareSpecifier?: boolean;
  /**
   * Unwrap `Promise<T>`, `Array<T>` and `T[]` to the inner named type (marking
   * array forms with `isArray`). Used for the body/query/response path which
   * receives a raw return/param `TypeNode`; the `@FilterFor` path passes a bare
   * symbol name and needs no unwrapping.
   */
  unwrapContainers?: boolean;
}

/** Skip-list of primitive / well-known names that never resolve to a named ref. */
const _NON_REF_NAMES = new Set(['string', 'number', 'boolean', 'void', 'unknown', 'any', 'Date']);

/** Does an exported declaration found by `findTypeInFile` match the accepted kinds? */
function _localDeclForKinds(name: string, file: SourceFile, kinds: TypeRefKind[]): boolean {
  if (kinds.includes('class') && file.getClass(name)?.isExported()) return true;
  if (kinds.includes('interface') && file.getInterface(name)?.isExported()) return true;
  if (kinds.includes('typeAlias') && file.getTypeAlias(name)?.isExported()) return true;
  if (kinds.includes('enum') && file.getEnum(name)?.isExported()) return true;
  return false;
}

/**
 * Resolve a type reference to an importable `TypeRef` — the symbol name plus the
 * absolute path of its declaring source file (for a relative import) OR the bare
 * module specifier (for a node_modules package). Accepts either a raw `TypeNode`
 * (with `unwrapContainers` to peel `Promise`/`Array`) or a bare symbol name.
 *
 * Walks: local exported decl → `{ name, thisFile }`; else the file's import
 * declarations to a matching exported decl → `{ name, importedFile }`. The
 * accepted declaration kinds (and bare-specifier / container-unwrap support) are
 * controlled by `opts`, letting both former resolvers share this one body.
 * Returns null when the symbol is not exported, not resolvable, or its import
 * path cannot be safely computed.
 */
export function resolveTypeRef(
  nodeOrName: TypeNode | string,
  sourceFile: SourceFile,
  project: Project,
  opts: ResolveTypeRefOptions,
): TypeRef | null {
  // ── Resolve the bare symbol name (peeling containers for the TypeNode form) ──
  let name: string;
  if (typeof nodeOrName === 'string') {
    name = nodeOrName;
  } else {
    const typeNode = nodeOrName;

    if (opts.unwrapContainers && Node.isArrayTypeNode(typeNode)) {
      const inner = resolveTypeRef(typeNode.getElementTypeNode(), sourceFile, project, opts);
      return inner ? { ...inner, isArray: true } : null;
    }

    if (!Node.isTypeReference(typeNode)) return null;
    const typeName = typeNode.getTypeName();
    const refName = Node.isIdentifier(typeName) ? typeName.getText() : null;
    if (!refName) return null;

    if (opts.unwrapContainers && refName === 'Promise') {
      const first = typeNode.getTypeArguments()[0];
      return first ? resolveTypeRef(first, sourceFile, project, opts) : null;
    }
    if (opts.unwrapContainers && refName === 'Array') {
      const first = typeNode.getTypeArguments()[0];
      if (!first) return null;
      const inner = resolveTypeRef(first, sourceFile, project, opts);
      return inner ? { ...inner, isArray: true } : null;
    }

    if (_NON_REF_NAMES.has(refName)) return null;
    name = refName;
  }

  // The bare-symbol resolution below is deterministic in (file, name, kinds,
  // allowBareSpecifier) within a run, so it is memoized per-Project.
  return _resolveNamedRef(name, sourceFile, project, opts);
}

/**
 * Per-`Project` memoization of the bare-symbol resolution arm of
 * {@link resolveTypeRef} (steps 1 & 2). Keyed by `(file, name, kinds,
 * allowBareSpecifier)` — the only inputs the import-following walk depends on.
 * `unwrapContainers` is excluded because container peeling happens in the caller
 * before this point. Same WeakMap-by-Project safety as {@link findType}: fresh
 * Project per run ⇒ fresh cache, no cross-run staleness. Null results cached too.
 *
 * Returns a fresh object copy on a cache hit so callers (which may spread
 * `{ ...ref, isArray: true }` or otherwise treat the ref as owned) never share a
 * mutable cached instance.
 */
const _resolveNamedRefCache = new WeakMap<Project, Map<string, TypeRef | null>>();

function _resolveNamedRef(
  name: string,
  sourceFile: SourceFile,
  project: Project,
  opts: ResolveTypeRefOptions,
): TypeRef | null {
  let byKey = _resolveNamedRefCache.get(project);
  if (byKey === undefined) {
    byKey = new Map();
    _resolveNamedRefCache.set(project, byKey);
  }
  const kindsKey = [...opts.kinds].sort().join(',');
  const key = `${sourceFile.getFilePath()}\0${name}\0${kindsKey}\0${opts.allowBareSpecifier ? 1 : 0}`;
  if (byKey.has(key)) {
    const cached = byKey.get(key) ?? null;
    return cached ? { ...cached } : null;
  }
  const computed = _computeNamedRef(name, sourceFile, project, opts);
  byKey.set(key, computed);
  return computed ? { ...computed } : null;
}

function _computeNamedRef(
  name: string,
  sourceFile: SourceFile,
  project: Project,
  opts: ResolveTypeRefOptions,
): TypeRef | null {
  // 1. Declared (and exported) in the current file → relative import to it.
  if (_localDeclForKinds(name, sourceFile, opts.kinds)) {
    return { name, filePath: sourceFile.getFilePath() };
  }

  // 2. Imported from another module — follow the import declaration.
  for (const importDecl of sourceFile.getImportDeclarations()) {
    const namedImport = importDecl.getNamedImports().find((n) => n.getName() === name);
    if (!namedImport) continue;
    const moduleSpecifier = importDecl.getModuleSpecifierValue();

    // Bare specifier (node_modules package) → import directly by specifier.
    if (
      opts.allowBareSpecifier &&
      !moduleSpecifier.startsWith('.') &&
      !moduleSpecifier.startsWith('/')
    ) {
      // Only honour it if not a tsconfig path alias (those resolve to files).
      const tsconfigPaths = _ctxFor(project).tsconfigPaths;
      const isAlias =
        tsconfigPaths != null &&
        Object.keys(tsconfigPaths).some((p) => {
          const prefix = p.replace('*', '');
          return moduleSpecifier.startsWith(prefix);
        });
      if (!isAlias) {
        return { name, filePath: moduleSpecifier };
      }
    }

    // Local / aliased source file → resolve to its absolute path so the emitter
    // can compute a relative import from the generated output dir.
    const candidates = resolveModuleSpecifier(moduleSpecifier, sourceFile, project);
    for (const candidate of candidates) {
      let importedFile = project.getSourceFile(candidate);
      if (!importedFile) {
        try {
          importedFile = project.addSourceFileAtPath(candidate);
        } catch {
          continue;
        }
      }
      if (_localDeclForKinds(name, importedFile, opts.kinds)) {
        return { name, filePath: importedFile.getFilePath() };
      }
    }
  }

  return null;
}
