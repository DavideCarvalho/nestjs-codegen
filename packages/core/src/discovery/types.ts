/** A param schema forms.ts leaves out, and the warning line that says why. */
export interface ParamSchemaSkip {
  part: 'body' | 'query';
  reason: string;
}

export interface TypeRef {
  name: string;
  filePath: string;
  isArray?: boolean;
}

export type FieldTypeKind = 'string' | 'number' | 'boolean' | 'date' | 'json' | 'unknown';

/**
 * A classified filter field.
 *
 * INVARIANT — `typeRef` precedence: when `typeRef` is set it is the SOLE source
 * of truth for the emitted type; `kind`/`enumValues`/`numericEnum` are then only
 * a best-effort fallback recorded for non-emit consumers (tests/introspection),
 * NOT something the emitter reads. A discriminated union would make "carries both
 * a ref AND a literal kind" unrepresentable, but the producers and tests read
 * `kind` and `typeRef` off the same object freely, so the union ripples too
 * widely and fights the existing nullable handling. Instead this invariant is
 * concentrated in the single normalizing constructor {@link toFilterFieldType}
 * (the only place a `FilterFieldType` is built from a classification) and honored
 * by the single emit-side reader (`emitFieldTypesLiteral`). Do not branch on
 * `typeRef` vs `kind` anywhere else.
 */
export interface FilterFieldType {
  /** Field name, e.g. 'age' or 'tasks.id' (dot-notation for relations). */
  name: string;
  /**
   * What the COLUMN is — the semantics an operator set is derived from. A DATE
   * column is `date` here even when its value arrives as a string.
   */
  kind: FieldTypeKind;
  /**
   * What the VALUE is, when that differs from {@link kind}.
   *
   * A mapped column declares two things that can both be true and disagree:
   * `@Property({ columnType: 'date', type: DateType }) x?: Opt<string>` is a
   * DATE column whose JS value is `'YYYY-MM-DD'`. Collapsing them loses one or
   * the other — answer `string` and the field stops accepting the ordering and
   * range operators the column supports; answer `date` and the emitted type
   * promises a `Date` the value never holds, which a type-preserving wire
   * format like superjson then contradicts at runtime.
   *
   * So the two travel separately: `kind` gates operators, this types the value.
   * Absent when they agree, which is the overwhelming majority of columns.
   */
  valueKind?: FieldTypeKind;
  /** String/number-literal union members (enums), if any. */
  enumValues?: string[];
  /** Whether the field's TS type includes null/undefined. */
  nullable?: boolean;
  /** True when enumValues are numeric literals (emit unquoted). */
  numericEnum?: boolean;
  /**
   * When the field's type is a named enum / type alias / interface inferred from
   * a `@FilterFor` method parameter, the importable reference to that symbol.
   * The emitter references `typeRef.name` in the type map M and emits a real
   * `import type { <name> } from '<path>'` at the top of the generated file.
   * Takes precedence over `kind`/`enumValues` when present (see invariant above).
   */
  typeRef?: TypeRef;
}

export interface ContractSource {
  query: string | null;
  body: string | null;
  response: string;
  /**
   * The route's error response body type, as a TS type-source string. Discovered
   * from a `defineContract({ error })` zod schema, or an `@ApiResponse({ status,
   * type })` decorator whose `status` is a 4xx/5xx code. Absent/null means the
   * error body is untyped and resolves to `unknown` in `Route.Error<K>` (never
   * `never` — an HTTP error always carries some body).
   */
  error?: string | null;
  /**
   * Path-param types declared by schema pipes (`@Param('id', new ZodPipe(z.string().uuid()))`
   * or a whole `@Param(new ZodPipe(schema))`), keyed by param name. A path param
   * absent here is typed `string`, which every URL segment is.
   */
  paramTypes?: Record<string, string> | null;
  queryRef?: TypeRef | null;
  bodyRef?: TypeRef | null;
  responseRef?: TypeRef | null;
  /** Importable named ref for the error type (parallel to {@link responseRef}). */
  errorRef?: TypeRef | null;
  filterFields?: string[] | null;
  filterFieldTypes?: FilterFieldType[] | null;
  filterSource?: 'body' | 'query' | null;
  /** Raw zod source for the body schema (Path A inline, or Path B synthesized). */
  bodyZodText?: string | null;
  /** Importable named schema to re-export for the body (Path A). */
  bodyZodRef?: TypeRef | null;
  /** Raw zod source for the query schema (Path A inline, or Path B synthesized). */
  queryZodText?: string | null;
  /** Importable named schema to re-export for the query (Path A). */
  queryZodRef?: TypeRef | null;
  /**
   * Where `bodyZodRef`/`queryZodRef` come from: a `defineContract` const
   * (`'contract'`, the default when absent), or the zod schema of a
   * `@Body({ schema })` / `@Query({ schema })` parameter or schema pipe (`'param'`).
   */
  zodRefOrigin?: 'contract' | 'param';
  /**
   * Named zod schemas on `@Body({ schema })` / `@Query({ schema })` that forms.ts
   * cannot import (not exported, declared in a controller file, …), each with why.
   */
  paramSchemaSkips?: ParamSchemaSkip[];
  /** Hoisted nested schemas (name → zod text) referenced by body/query (Path B). */
  formNestedSchemas?: Record<string, string> | null;
  /** Unmappable-decorator warnings surfaced to console + a header comment. */
  formWarnings?: string[];
  /**
   * Neutral validation IR for the body, when synthesized from a class-validator
   * DTO. Lets `emit-forms` render via the configured adapter (valibot/arktype),
   * not only zod. `null`/absent for `defineContract` (hand-written zod) bodies.
   */
  bodySchema?: import('../ir/schema-node.js').SchemaModule | null;
  /** Neutral validation IR for the query (class-validator DTO only). */
  querySchema?: import('../ir/schema-node.js').SchemaModule | null;
  /**
   * Neutral validation IR for the success RESPONSE body, when it can be derived
   * from a class-validator-decorated response DTO. Consumed by the OpenAPI export
   * (richer `responses` schemas) and the MSW+faker mock generator (schema-shaped
   * mock data). Optional/additive: when absent the response degrades to the TS
   * type string (`response`) and mocks fall back to a permissive shape.
   */
  responseSchema?: import('../ir/schema-node.js').SchemaModule | null;
  /**
   * True when the route is a server-sent-events / streaming endpoint: it carries
   * a `@Sse()` decorator, or its handler returns `Observable<T>` /
   * `AsyncIterable<T>` / `AsyncGenerator<T>`. When set, `response` (and
   * `responseRef`) describe the streamed ELEMENT type `T` (NestJS `MessageEvent<T>`
   * wrappers are unwrapped to `T`), and the client surfaces the route as an
   * `AsyncIterable<T>` stream rather than a single awaited value.
   */
  stream?: boolean;
  /**
   * True when the route consumes `multipart/form-data` — its handler takes an
   * `@UploadedFile()` / `@UploadedFiles()` (via a Multer interceptor). The
   * uploaded-file field(s) are carried in `multipartBody` (typed `File | Blob`)
   * and intersected onto `body` at emit time, and the generated client
   * serializes the body to a `FormData` instead of JSON.
   */
  multipart?: boolean;
  /**
   * The uploaded-file field(s) for a multipart route, as an object-type string
   * (e.g. `{ file: File | Blob }`). Kept separate from `body` so the emitter can
   * intersect it onto whichever body representation it picks — a named `bodyRef`
   * or the inline `body` text — preserving the import when there is one.
   */
  multipartBody?: string | null;
  /**
   * True when the route's (Promise-unwrapped) handler return type is a binary
   * download — NestJS `StreamableFile` or Node `Buffer`. The emitted `response`
   * becomes `RawResponse<Blob>` (never `Jsonify<...>`) and the generated leaf
   * issues its request via `fetcher.fetchBlob(...)` instead of the verb method,
   * so callers get `{ data, status, headers }` — the headers carry
   * `content-disposition` (download filename) etc. Mutually exclusive with
   * {@link stream}: `Observable`/`ReadableStream` handlers stay on the SSE path.
   */
  binaryResponse?: boolean;
  /**
   * True when the handler carries the `@AsQuery()` marker decorator
   * (`@dudousxd/nestjs-codegen/markers`) — an explicit per-route opt-in marking
   * a non-GET route (e.g. a POST with a query-shaped payload) as a READ, so
   * {@link import('../extension/types.js').requestShape} emits `queryOptions`
   * for it the same way a GET or a filter-search route does.
   */
  asQuery?: boolean;
}

export interface ContractDescriptor {
  contractSource: ContractSource;
}

/**
 * Set when a route was contributed by a base class produced by a factory call
 * (`class X extends createTableController(Entity) {}`). Carries the call-site
 * arguments so downstream consumers (e.g. `@dudousxd/nestjs-filter-codegen`) can
 * resolve what the factory was parameterised with — the decorator arguments
 * inside the factory reference its own parameters, not literal identifiers.
 */
export interface MixinBinding {
  factoryName: string;
  factoryFilePath: string;
  /**
   * POSITIONAL call-site arguments that resolve to a class declaration, in
   * argument order — `createTableController(Entity, { dto })` yields one entry.
   */
  classArgs: Array<{ name: string; filePath: string }>;
  /**
   * Class-valued properties of an OPTIONS-OBJECT call-site argument, keyed by
   * property name — `createTableController({ entity: Entity, filter: Filter })`
   * yields `entity` and `filter`.
   *
   * Keyed by name rather than flattened into {@link classArgs} because the key
   * is what identifies the argument's role: with a single object argument there
   * is no positional order to read a role out of, and consumers want different
   * properties. This package resolves `entity` (to derive the filter fields of a
   * factory-generated `@Filterable({ entity })`, whose `entity` names the
   * factory's own parameter and resolves to nothing on its own);
   * `@dudousxd/nestjs-filter-codegen` reads `filter` off this same binding to
   * resolve a call-site-supplied filter class. Empty for a purely positional
   * call; both maps are populated independently, so a factory may be called
   * either way.
   */
  namedClassArgs: Record<string, { name: string; filePath: string }>;
}

export interface ControllerRef {
  className: string;
  methodName: string;
  filePath: string;
  /**
   * Present only for routes inherited from a factory-produced base class.
   * `className`/`filePath` still point at the DERIVED class (the call site);
   * `methodName` names a method that exists only on the base, so consumers must
   * branch on this before attempting `controllerClass.getMethod(methodName)`.
   */
  mixin?: MixinBinding;
}

export interface RouteDescriptor {
  method: string;
  path: string;
  name: string;
  params: Array<{ name: string; source: 'path' | 'query' | 'body' | 'header' }>;
  contract?: ContractDescriptor;
  controllerRef?: ControllerRef;
}
