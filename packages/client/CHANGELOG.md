# @dudousxd/nestjs-client

## 1.0.0

### Major Changes

- [#155](https://github.com/DavideCarvalho/nestjs-codegen/pull/155) [`c483030`](https://github.com/DavideCarvalho/nestjs-codegen/commit/c4830305c8cff763e576251de2bb25f503cd2dfb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.10.0

### Minor Changes

- [#135](https://github.com/DavideCarvalho/nestjs-codegen/pull/135) [`62c0e52`](https://github.com/DavideCarvalho/nestjs-codegen/commit/62c0e528c28f141f7b60315b2615fd0ab629f0eb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - **Breaking:** require Node.js 24 or newer (`engines.node` is now `>=24`, was `>=20`). CI tests on Node 24 and 26.

  Also removed (see the Upgrading page in the docs):

  - `@dudousxd/nestjs-codegen`: the deprecated top-level `scopes` config option, which had no effect, and its `ScopeConfig` type. Use `pages.scopes` for several Inertia apps, or one brace glob in `contracts.glob` for several controller sets.
  - `@dudousxd/nestjs-codegen`: `genuiSandboxKit()` no longer throws a migration error for its pre-0.28 option names (`include`/`entry` → `components`, `css` → `styles`). TypeScript reports them as unknown options.
  - `@dudousxd/nestjs-client`: `TransportResponse.headers` is required. A custom `Transport` returns every response header, with lower-cased keys (`Object.fromEntries(res.headers)` with `fetch`).

  Fixed: `watch()` (and so `NestjsCodegenModule`'s dev watcher) resolves only after its file watchers finish their initial scan, so an edit made right after it starts is no longer missed.

  - The CLI/module drift guard no longer fires against a manifest written by another lib version: an upgrade that drops a config key (like `scopes`) is not drift.

## 0.9.2

### Patch Changes

- [#109](https://github.com/DavideCarvalho/nestjs-codegen/pull/109) [`1f47a4f`](https://github.com/DavideCarvalho/nestjs-codegen/commit/1f47a4fcf32f63e9e43d7e41b9d1f07d170eb7d8) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `Jsonify<T>` keeps an `any`-valued property `any` again. 0.9.1 typed it `undefined` (`{ id: any }` became `{ id: undefined }`): the check that keeps `x?: undefined` also matched `any`. The type-level specs of `Jsonify` are now compiled by the test run (`vitest` typecheck), which would have caught it.

## 0.9.1

### Patch Changes

- [#107](https://github.com/DavideCarvalho/nestjs-codegen/pull/107) [`35980a7`](https://github.com/DavideCarvalho/nestjs-codegen/commit/35980a70f8ba142328fd601983c9551258d512a8) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Two fixes for apps that type-check the generated client.

  - **`@dudousxd/nestjs-client`**: `Jsonify<T>` keeps an optional property whose only value is `undefined` (`error?: undefined`). TypeScript adds those to the members of an inferred union — the return type of a handler with two `return` branches is `{ ok: true; error?: undefined } | { ok: false; error: string }` — so the property can be read on the union. `Jsonify` dropped them as non-serializable, and `result.error` on the client became "Property 'error' does not exist on type …". A required `undefined`-only property and function-valued properties are still dropped.
  - **`@dudousxd/nestjs-codegen-tanstack`**: `mutationOptions()` of a route without params, query or body names its unused `mutationFn` parameter `_input`, so `api.ts` compiles under `noUnusedParameters` with the TanStack layer too (it already did without it).

## 0.9.0

### Minor Changes

- [#98](https://github.com/DavideCarvalho/nestjs-codegen/pull/98) [`12a698e`](https://github.com/DavideCarvalho/nestjs-codegen/commit/12a698ee345f26365f6146cbd3065b2c72c8b26a) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Make the generated client type-check for controllers with `@Head()`, `@Options()` and `@All()` routes.

  Discovery recognized all three decorators, and `api.ts` called `fetcher.head`, `fetcher.options` and `fetcher.all` for them — none of which the `Fetcher` had, so one such route anywhere in the app broke the generated file's type-check. Apps worked around it by augmenting `Fetcher` with stubs that throw.

  - **`@dudousxd/nestjs-client`**: the `Fetcher` gains `head()` and `options()`. `head()` resolves to `undefined` on a 2xx (a HEAD response has no body) and still rejects a non-2xx with `ApiHttpError`; `options()` parses its body like any verb. A response with an empty body labelled `application/json` now resolves to `undefined` instead of throwing in `JSON.parse`.
  - **`@dudousxd/nestjs-codegen`**: an `@All()` route gets no client method. It answers every verb, so there is no single request a typed method could issue, and in practice it is a protocol endpoint (an MCP transport, a proxy, a webhook sink) driven by a dedicated client rather than by the app's UI. Mapping it onto one verb would type a request the handler may not mean, and a method-parameterized call would be an untyped escape hatch the fetcher already has (`fetchRaw`). It keeps its `routes.ts` entry, so `route('mcp.handle')` still builds its URL, and it is left out of `openapi.json`, where "any method" is not a valid operation. `RequestModel['method']` (read by client-layer extensions) now includes `'head'` and `'options'`.
  - **`@dudousxd/nestjs-codegen-tanstack`**: import decisions ignore `@All()` routes, matching the leaves core emits.

  A `@Head()`/`@Options()` route now needs `@dudousxd/nestjs-client` 0.9 or later, or a custom fetcher (`fetcherImportPath`) that has both methods.

## 0.8.1

### Patch Changes

- 0379b5a: Add NestJS 12 to the supported peer range.

  `@dudousxd/nestjs-client`'s `@nestjs/common` peer read `^10.0.0 || ^11.0.0` and now also admits
  `^12.0.0`. `@dudousxd/nestjs-codegen`'s peer already read `>=9.0.0`, so it admitted 12 unchanged;
  its dev dependencies move onto the 12.x line so the suite runs against NestJS 12.

  No source change was needed. NestJS 12 ships its core packages as pure ESM and these packages are
  already `"type": "module"`; neither implements a `PipeTransform`, so the `ArgumentMetadata` generic
  added in v12 does not reach this code, and neither subclasses `ConsoleLogger`.

  The AST discovery path was exercised end-to-end against a real NestJS 12 application: the generated
  client is byte-identical to the one produced before the bump, so v12's decorator and metadata
  changes leave route and field discovery intact.

## 0.8.0

### Minor Changes

- ce23aca: Add an `arrayFormat` option so array-valued query params can serialize as repeated params (`?ids=a&ids=b`) instead of a single comma-joined value (`?ids=a,b`). Previously `buildUrl` always ran `String(value)` on the query value, which for an array joins with commas — silently degrading the codegen's `Array<string>` query contract into one comma-joined string on the wire, so a Nest `@Query()` handler received one bogus value instead of the array. `arrayFormat` is threaded through `createFetcher` (instance default) and each request/SSE call (per-request override), and is also accepted directly by `buildUrl`. `'repeat'` appends one param per element — the form Express's default `qs` parser revives as a `string[]`, matching what the generated type claims. The default stays `'comma'` (byte-identical to the previous behavior), so upgrading is non-breaking; opt into `'repeat'` when your server relies on Nest's native array-query parsing. Exports a new `ArrayQueryFormat` type.

## 0.7.0

### Minor Changes

- a044e73: feat: typed `multipart/form-data` upload routes (`@UploadedFile()` / Multer interceptors).

  The codegen now understands handlers that accept uploaded files, so multipart uploads
  become first-class typed routes (`api.X({ body: { ...fields, file } })`) instead of
  needing the `fetchRaw` escape hatch.

  **core (`@dudousxd/nestjs-codegen`):**

  - Discovery detects `@UploadedFile()` / `@UploadedFiles()` handlers and reads the HTTP
    field name(s) + arity from the Multer interceptor in `@UseInterceptors(...)`:
    - `FileInterceptor('file')` → `file: File | Blob`
    - `FilesInterceptor('files')` → `files: Array<File | Blob>`
    - `FileFieldsInterceptor([{ name: 'a' }, { name: 'b' }])` → `a: Array<File | Blob>; b: Array<File | Blob>`
    - `AnyFilesInterceptor()` → flagged multipart (no statically known field names)
  - The uploaded-file field(s) are merged into the route `body` as an intersection with the
    `@Body` DTO (`SomeDto & { file: File | Blob }`), typed for the browser as `File | Blob`
    (never the server-side `Express.Multer.File`).
  - The route carries a new `multipart` flag, emitted into the generated client so the call
    passes `multipart: true` to the fetcher.

  **client (`@dudousxd/nestjs-client`):**

  - `RequestOpts` gains `multipart?: boolean`. When set, the fetcher serializes the body
    object to a `FormData` (scalars as strings, `Date` as ISO, `File`/`Blob` as file parts,
    arrays as repeated parts) instead of JSON, letting the runtime set the multipart
    boundary. `onUploadProgress` already rides the same path.

## 0.6.1

### Patch Changes

- 81ba774: Ship TanStack Intent agent skills (SKILL.md) inside the package.

## 0.6.0

### Minor Changes

- df603e5: feat(client): binary downloads, response-header access, and multipart upload progress.

  The transport contract now carries a per-request `responseType` (`'json' | 'text' | 'blob' | 'arrayBuffer'`) and an `onUploadProgress` callback, and a `TransportResponse` may expose all response `headers` (lower-cased keys) plus `blob()`/`arrayBuffer()` body readers. All new fields are optional, so the JSON path and any pre-existing custom transport are unchanged.

  Two escape-hatch methods are added to `Fetcher`:

  - `fetchBlob(path, opts?)` → `Promise<RawResponse<Blob>>` — file/PDF/CSV downloads. Returns `{ data: Blob, status, headers }`; read `headers['content-disposition']` for the original filename or `headers['x-auth-token']` for a rotated token. `superjson`/`deserialize` never runs on the blob.
  - `fetchRaw<T>(path, opts?)` → `Promise<RawResponse<T>>` — general raw access with `responseType` (default `'json'`) and `onUploadProgress` for FormData uploads.

  The bundled `axiosTransport` now maps `responseType` onto axios (`blob`/`arraybuffer`), forwards `onUploadProgress`, and surfaces all response headers (including `AxiosHeaders` via `.toJSON()`/`.get()`). The native-`fetch` transport supports blob/arrayBuffer + headers and no-ops on upload progress (the WHATWG fetch transport cannot observe it).

  New exported types: `ResponseType`, `UploadProgressHandler`, `RawResponse`.

## 0.5.1

### Patch Changes

- 63a6e93: fix(client/superjson): SuperjsonInterceptor passes SSE handlers, StreamableFile, Node streams and Buffers through untouched instead of serializing them — only plain JSON payloads get the superjson envelope

## 0.5.0

### Minor Changes

- c72efdd: Add an opt-in superjson runtime, content-negotiated via the `x-superjson` header.

  - **`FetcherOptions.deserialize?`** — a new generic `(raw: unknown) => unknown` hook applied to the parsed body of `application/json` responses only (never the text fallback or SSE). It's a no-op when absent, so plain-JSON consumers are unaffected.
  - **New `@dudousxd/nestjs-client/superjson` subpath** isolating the optional `superjson`/`rxjs`/`@nestjs/common` peers:
    - `SUPERJSON_HEADER` (`'x-superjson'`).
    - `superjsonFetcherOptions()` — returns `{ headers, deserialize }` that sends the `x-superjson: 1` opt-in header and revives the response via `superjson.deserialize`.
    - `withSuperjson(opts)` — merges the superjson options into existing `FetcherOptions`, composing any caller `headers()`.
    - `SuperjsonInterceptor` — a NestJS interceptor that superjson-serializes the response into the `{ json, meta }` envelope ONLY when the request carries `x-superjson: 1`, otherwise passes through untouched. This makes superjson adoptable per-consumer with no atomic cross-app flip.
  - `superjson` and `rxjs` are declared as optional peer dependencies.

## 0.4.0

### Minor Changes

- ff8ad8b: Jsonify-by-default serialized response types, with an opt-out `serialization` config option.

  The generated `api.ts` now reflects the **JSON wire shape** of each route's response rather than the in-process server return type. A controller returning `{ createdAt: Date }` now generates `response: Jsonify<{ createdAt: string }>` — because `Date.prototype.toJSON()` emits an ISO string. `Jsonify<T>` recurses arrays/objects, follows any `toJSON()` holder to its returned shape, drops non-serializable properties (functions/symbols), keeps optional properties optional, and passes `any`/`unknown` through untouched. It is a hand-rolled, type-only utility with no runtime footprint.

  - **`@dudousxd/nestjs-client`** exports the new `Jsonify<T>` type.
  - **`@dudousxd/nestjs-codegen`** wraps each route `response` field in `Jsonify<...>` by default and emits `import type { Jsonify } from '<runtime>'` (tracking `fetcher.importPath`) when at least one route is wrapped. Only the `response` field is wrapped — never `error`, `body`, or `query`.
  - New config option `serialization?: 'json' | 'superjson'` (default `'json'`). In `'superjson'` mode the raw controller return type is emitted unchanged (Dates/Maps/Sets are revived on the client), and no `Jsonify` import is emitted.

## 0.3.0

### Minor Changes

- 03b3d65: feat: ecosystem improvements across the codegen toolchain.

  - **Typed per-route errors (`Route.Error<K>` now real).** Each emitted leaf route carries a real `error` type, discovered statically from a `defineContract({ error })` schema or a 4xx/5xx `@ApiResponse({ status, type })` decorator. `ApiHttpError` is generic so `err.body` can be narrowed to a route's `Route.Error<K>`.
  - **Discriminated-union DTO support (zod / valibot / arktype).** class-transformer's `@Type(() => Base, { discriminator })` is detected and emitted as a proper tagged union (`z.discriminatedUnion`, `v.variant`, arktype alternation), with each subtype hoisted as a named schema.
  - **Generic wrapper type fidelity (e.g. `PaginatedDto<T>`).** Generic wrapper DTOs substitute their type parameters when resolving both the validation IR and the inline TS type strings, so `PaginatedDto<Item>` resolves to its real shape instead of degrading to `unknown`.
  - **SSE / streaming response typing.** Server-sent-event and streaming endpoints are recognized and emitted with accurate response types.
  - **Cross-file `@ApplyContract` identifier resolution.** Contract identifiers referenced from other files are resolved across the project, including unresolvable-reference handling.
  - **Configurable infinite-query pagination / cursor selector.** TanStack infinite-query generation supports a configurable pagination and cursor selector.
  - **OpenAPI 3.1 export.** The IR can be exported to an OpenAPI 3.1 document.
  - **MSW + mock generation.** Generates MSW handlers and mock data from the discovered IR.
  - **Dual ESM/CJS packaging + exports/types fixes.** Packages ship dual ESM/CJS builds with corrected `exports` and `types` resolution.

- 03b3d65: feat(codegen): SSE/streaming response typing + cross-file `@ApplyContract` refs.

  - **SSE / streaming response typing.** NestJS streaming endpoints are now discovered and typed. The least-magic, fully-static signal: a `@Sse()` decorator, OR a handler whose return type is `Observable<T>` / `AsyncIterable<T>` / `AsyncGenerator<T>`. `@Sse('path')` is treated as a `GET` route. The streamed element type `T` is carried through the IR/`RouteDescriptor` (`contractSource.stream` + the element as `response`/`responseRef`), unwrapping any `Promise<>` and the NestJS `MessageEvent<T>` envelope to the real payload. The emitted leaf gains a typed `stream()` member returning `AsyncIterable<T>`, the ApiRouter type block carries `stream: true|false`, and a new `Route.Stream<K>` / `Path.Stream<M, U>` type helper resolves the streamed element. A runtime SSE consumer is added to the client (`fetcher.sse<T>(path, opts)` + the exported `consumeSse` helper) that parses the `text/event-stream` wire format into a typed async iterable.
  - **Cross-file `@ApplyContract` identifier refs.** `@ApplyContract(importedConst)` where the contract is an imported identifier is now resolved across files: ts-morph follows the import (and barrel `export { X } from './mod'` / `export *` re-exports) to the declaring `defineContract` const, so a contract declared in another file is discovered and emitted. The Path A schema re-export ref now points at the const's declaring file. An identifier that genuinely cannot be resolved still warns and is skipped (prior behavior preserved).

  Backward-compatible. Golden snapshots gain the new `stream` leaf field and `Stream` namespace members. Note: a bare `Observable<T>` return type (previously mapped to `unknown` as server-only) is now a stream of `T`.

- 03b3d65: feat(codegen): type-fidelity improvements.

  - **Typed errors per route (`Route.Error<K>` / `Path.Error<M, U>`).** The emitted leaf type block now carries an `error` field, so the previously-dead `Route.Error<K>` resolves to a real type. The error type is discovered statically from either a `defineContract({ error })` zod schema or an `@ApiResponse({ status, type })` decorator whose `status` is a 4xx/5xx code (the least-magic signal — it reuses the Swagger decorator NestJS apps already write). Routes without a declared error type resolve to `unknown` (an HTTP error always carries some body). `ApiHttpError` is now generic (`ApiHttpError<TBody = unknown>`) so `err.body` can be narrowed to a route's `Route.Error<K>`.
  - **Discriminated-union DTOs.** class-transformer's `@Type(() => Base, { discriminator: { property, subTypes } })` is now detected and emitted as a proper tagged union: zod `z.discriminatedUnion`, valibot `v.variant`, arktype tuple alternation (`[a, "|", b]`). Each subtype is hoisted as a named schema.
  - **Generic wrapper fidelity (`PaginatedDto<T>`).** Generic wrapper DTOs now substitute their type parameters when resolving both the neutral validation IR (so a field typed `T`/`T[]` resolves faithfully instead of degrading to `unknown`) and the inline TS type strings used for body/query/response. `PaginatedDto<Item>` now resolves to its real shape rather than `{ data: Array<unknown> }`.

  Backward-compatible: the only golden change is the new `error` field on each emitted leaf type.

## 0.2.1

### Patch Changes

- 0207fcc: docs: add a README to every published package and update the docs site to the extension architecture

  Each package now ships a README (npm package pages were previously blank), and the
  docs site documents integrations as registered `extensions: [...]` (the obsolete
  `mutationClient` option is gone) with a new "Extensions" page covering the
  `@dudousxd/nestjs-codegen/extension` contract.

## 0.2.0

### Minor Changes

- 3ff3199: Initial release: typed-client codegen for NestJS.

  - `@dudousxd/nestjs-codegen` — discovery (controllers, `defineContract`, DTOs, pages,
    shared props, filters), emitters (`routes.ts`/`api.ts`/`forms.ts`/`pages.d.ts`),
    config loader, watch mode, and the `codegen`/`init`/`doctor` CLI. Bundles the neutral
    validation IR + zod adapter.
  - `@dudousxd/nestjs-codegen-valibot`, `@dudousxd/nestjs-codegen-arktype` — validation
    adapters rendering the shared IR.
  - `@dudousxd/nestjs-client` — framework-neutral runtime: typed fetcher with a pluggable
    transport (axios via `axiosTransport`) and a superjson transformer hook.

  Highlights: pluggable validation, Tuyau-style `createApi(fetcher)` factory, optional
  TanStack Query (configurable adapter import), and nestjs-inertia + nestjs-filter
  integrations.

### Patch Changes

- d49abf9: Allow explicit `undefined` on `RequestOpts`/`BuildUrlOptions` `params`/`query`. The
  generated client passes `{ query: input?.query }` (possibly `undefined`); the fetcher
  types now accept that under `exactOptionalPropertyTypes: true`, so the generated `api.ts`
  type-checks in strict consumers.
