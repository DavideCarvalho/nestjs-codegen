# @dudousxd/nestjs-codegen-tanstack

## 1.0.0

### Major Changes

- [#155](https://github.com/DavideCarvalho/nestjs-codegen/pull/155) [`c483030`](https://github.com/DavideCarvalho/nestjs-codegen/commit/c4830305c8cff763e576251de2bb25f503cd2dfb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.7.0

### Minor Changes

- [#136](https://github.com/DavideCarvalho/nestjs-codegen/pull/136) [`27a396e`](https://github.com/DavideCarvalho/nestjs-codegen/commit/27a396ee4405d1bb96d6c431b878abec7c8b6f63) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - The default `infiniteQueryOptions()` next-page selector reads `meta.currentPage` (the Aviary list envelope `{ data, meta: { total, perPage, currentPage, lastPage, firstPage } }`) and still falls back to `meta.page`, so generated infinite queries page through every Aviary offset list without a custom `getNextPageParam`.

## 0.6.0

### Minor Changes

- [#135](https://github.com/DavideCarvalho/nestjs-codegen/pull/135) [`62c0e52`](https://github.com/DavideCarvalho/nestjs-codegen/commit/62c0e528c28f141f7b60315b2615fd0ab629f0eb) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - **Breaking:** require Node.js 24 or newer (`engines.node` is now `>=24`, was `>=20`). CI tests on Node 24 and 26.

  Also removed (see the Upgrading page in the docs):

  - `@dudousxd/nestjs-codegen`: the deprecated top-level `scopes` config option, which had no effect, and its `ScopeConfig` type. Use `pages.scopes` for several Inertia apps, or one brace glob in `contracts.glob` for several controller sets.
  - `@dudousxd/nestjs-codegen`: `genuiSandboxKit()` no longer throws a migration error for its pre-0.28 option names (`include`/`entry` → `components`, `css` → `styles`). TypeScript reports them as unknown options.
  - `@dudousxd/nestjs-client`: `TransportResponse.headers` is required. A custom `Transport` returns every response header, with lower-cased keys (`Object.fromEntries(res.headers)` with `fetch`).

  Fixed: `watch()` (and so `NestjsCodegenModule`'s dev watcher) resolves only after its file watchers finish their initial scan, so an edit made right after it starts is no longer missed.

  - The CLI/module drift guard no longer fires against a manifest written by another lib version: an upgrade that drops a config key (like `scopes`) is not drift.

## 0.5.3

### Patch Changes

- [#107](https://github.com/DavideCarvalho/nestjs-codegen/pull/107) [`35980a7`](https://github.com/DavideCarvalho/nestjs-codegen/commit/35980a70f8ba142328fd601983c9551258d512a8) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Two fixes for apps that type-check the generated client.

  - **`@dudousxd/nestjs-client`**: `Jsonify<T>` keeps an optional property whose only value is `undefined` (`error?: undefined`). TypeScript adds those to the members of an inferred union — the return type of a handler with two `return` branches is `{ ok: true; error?: undefined } | { ok: false; error: string }` — so the property can be read on the union. `Jsonify` dropped them as non-serializable, and `result.error` on the client became "Property 'error' does not exist on type …". A required `undefined`-only property and function-valued properties are still dropped.
  - **`@dudousxd/nestjs-codegen-tanstack`**: `mutationOptions()` of a route without params, query or body names its unused `mutationFn` parameter `_input`, so `api.ts` compiles under `noUnusedParameters` with the TanStack layer too (it already did without it).

## 0.5.2

### Patch Changes

- [#100](https://github.com/DavideCarvalho/nestjs-codegen/pull/100) [`1cc8944`](https://github.com/DavideCarvalho/nestjs-codegen/commit/1cc8944126b794cdd5748e2417f448cd1e157395) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Request handles are real Promises, and `api.ts` compiles under strict compiler flags.

  - A generated leaf call (`api.users.create({ body })`) now returns a `RequestHandle<R>`: a
    lazy, memoized `Promise<R>` that also carries `fetch()` and the extension members
    (`queryKey`, `queryOptions`, `mutationOptions`, …). It can be returned from a TanStack
    `mutationFn`/`queryFn`, passed to `Promise.all` or assigned to `Promise<T>` without calling
    `.fetch()` first. Nothing is sent until it is awaited, so building `queryOptions()` or
    reading `queryKey()` never fires a request. `.fetch()` keeps working.
  - `api.ts` imports from `routes.ts` only the names it uses (no unused `ROUTES`/`RouteName`/…),
    a leaf with no input to read takes no parameter, and `infiniteQueryOptions()` no longer
    passes `getPreviousPageParam: undefined`. The output is clean under `noUnusedLocals`,
    `noUnusedParameters`, `exactOptionalPropertyTypes`, `noImplicitOverride`,
    `noUncheckedIndexedAccess` and `noPropertyAccessFromIndexSignature`; a fixture test compiles
    it with all of them.

## 0.5.1

### Patch Changes

- [#98](https://github.com/DavideCarvalho/nestjs-codegen/pull/98) [`12a698e`](https://github.com/DavideCarvalho/nestjs-codegen/commit/12a698ee345f26365f6146cbd3065b2c72c8b26a) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Make the generated client type-check for controllers with `@Head()`, `@Options()` and `@All()` routes.

  Discovery recognized all three decorators, and `api.ts` called `fetcher.head`, `fetcher.options` and `fetcher.all` for them — none of which the `Fetcher` had, so one such route anywhere in the app broke the generated file's type-check. Apps worked around it by augmenting `Fetcher` with stubs that throw.

  - **`@dudousxd/nestjs-client`**: the `Fetcher` gains `head()` and `options()`. `head()` resolves to `undefined` on a 2xx (a HEAD response has no body) and still rejects a non-2xx with `ApiHttpError`; `options()` parses its body like any verb. A response with an empty body labelled `application/json` now resolves to `undefined` instead of throwing in `JSON.parse`.
  - **`@dudousxd/nestjs-codegen`**: an `@All()` route gets no client method. It answers every verb, so there is no single request a typed method could issue, and in practice it is a protocol endpoint (an MCP transport, a proxy, a webhook sink) driven by a dedicated client rather than by the app's UI. Mapping it onto one verb would type a request the handler may not mean, and a method-parameterized call would be an untyped escape hatch the fetcher already has (`fetchRaw`). It keeps its `routes.ts` entry, so `route('mcp.handle')` still builds its URL, and it is left out of `openapi.json`, where "any method" is not a valid operation. `RequestModel['method']` (read by client-layer extensions) now includes `'head'` and `'options'`.
  - **`@dudousxd/nestjs-codegen-tanstack`**: import decisions ignore `@All()` routes, matching the leaves core emits.

  A `@Head()`/`@Options()` route now needs `@dudousxd/nestjs-client` 0.9 or later, or a custom fetcher (`fetcherImportPath`) that has both methods.

## 0.5.0

### Minor Changes

- fc78a39: feat: binary (blob) response mode, `@AsQuery()` marker, CLI↔module config-drift guard, and a `handleQuery` TanStack helper.

  - **Binary (blob) response mode.** A handler returning NestJS `StreamableFile` or Node `Buffer`
    (including `Promise<StreamableFile>`) is now discovered as `binaryResponse: true` and emitted
    with `response: RawResponse<Blob>` (never `Jsonify<...>`) — the leaf issues its request via
    `fetcher.fetchBlob(...)` instead of the verb method, so callers get `{ data, status, headers }`
    and can read `content-disposition` etc. Works on any HTTP method (`fetchBlob` already accepted
    a `method` opt); a non-GET binary route passes it explicitly since `fetchBlob` defaults to GET.
    `Observable`/`ReadableStream` handlers are unaffected — they stay on the existing SSE/stream
    path. Each `ApiRouter` leaf now also carries a `binary` flag (`Route.Binary<K>` /
    `Path.Binary<M, U>` type helpers), mirroring `stream`.
  - **`@AsQuery()` marker** (new `@dudousxd/nestjs-codegen/markers` subpath — zero-import, runtime
    no-op). Marks a non-GET route whose semantics are a read (e.g. a POST with a query-shaped
    payload) so codegen emits `queryOptions` for it, exactly like a GET or a filter-search route.
  - **CLI↔module config-drift guard.** The CLI (`nestjs-codegen.config.ts`) and the Nest module
    (`NestjsCodegenModule.forRoot()`) can target the same `outDir` from independently-resolved
    configs; if they genuinely differ (e.g. `serialization` `'json'` vs `'superjson'`), each run
    used to silently overwrite the other's `api.ts` shape. `generate()` now throws a
    `DriftGuardError` _before writing anything_ when the manifest's `entryPoint` differs from the
    current run's AND the resolved configs' hashes differ — naming both entry points and
    instructing how to fix it (share one config object, or set `driftGuard: false`). Same entry
    point (a normal config edit) or same config across entry points both proceed as before.
  - **TanStack: `handleQuery` helper**, emitted into `api.ts` whenever the TanStack layer is
    active. Wraps any `{ queryKey, fetch }`-shaped handle (a POST-as-query handle, or a runtime
    pick between two different handles) into a plain `{ queryKey, queryFn }` pair — solves the
    useQuery-overload break from spreading a ternary of `queryOptions()` calls. Also: binary GET
    routes get `queryOptions` but never `infiniteQueryOptions` (a download isn't paginated data).

## 0.4.2

### Patch Changes

- 81ba774: Ship TanStack Intent agent skills (SKILL.md) inside the package.

## 0.4.1

### Patch Changes

- 367f2dc: Fix: type the generated `infiniteQueryOptions` overrides' `getNextPageParam`/`getPreviousPageParam` as returning `number | null | undefined` (the page param type) instead of `unknown`. `unknown` failed to satisfy TanStack Query's `GetNextPageParamFunction<number, T>` overload, producing TS2769 errors at the call site in strict consumers. Runtime behavior is unchanged — only the emitted type annotation is corrected.

## 0.4.0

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

- 03b3d65: feat(tanstack): configurable pagination/cursor selector for `infiniteQueryOptions()`. The emitted member now takes an optional overrides object (`getNextPageParam` / `getPreviousPageParam` / `initialPageParam`, plus any other TanStack infinite-query option), mirroring Orval/tRPC, so non-`meta.{page,lastPage}` response shapes no longer silently stop at page one. Adds a generation-time `pageParamName` option (default `page`) for cursor-style query-string keys. Fully backward-compatible — a no-arg `infiniteQueryOptions()` call keeps the previous `meta.page`/`meta.lastPage` + `page` behavior.

## 0.3.1

### Patch Changes

- d14fa68: Widen the `@dudousxd/nestjs-codegen` peer dependency range to `>=0.3.0 <1` so a core
  minor bump (e.g. 0.3.0 → 0.4.0) no longer falls out of the adapters' caret range and
  triggers a spurious **major** bump for every adapter. The codegen family versions in 0.x
  lockstep; the peer range now tolerates the whole 0.x line.

## 0.3.0

### Patch Changes

- Updated dependencies [b0fcd58]
  - @dudousxd/nestjs-codegen@0.3.0

## 0.2.1

### Patch Changes

- 0207fcc: docs: add a README to every published package and update the docs site to the extension architecture

  Each package now ships a README (npm package pages were previously blank), and the
  docs site documents integrations as registered `extensions: [...]` (the obsolete
  `mutationClient` option is gone) with a new "Extensions" page covering the
  `@dudousxd/nestjs-codegen/extension` contract.

## 0.2.0

### Minor Changes

- 0fe7439: Unified, awaitable leaf handles (Tuyau-style) + `infiniteQueryOptions`.

  Every generated `api.ts` leaf is now an **awaitable handle**: `await api.users.show({ params })`
  performs the request and resolves to the typed response (memoized, so repeated awaits hit the
  network once), exposing `.fetch()`/`.then`/`.catch`/`.finally` via a small `__req` runtime helper.
  When the TanStack extension is registered, the **same** handle additionally carries
  `.queryKey()`, `.queryOptions()` / `.mutationOptions()`, and now `.infiniteQueryOptions()`
  (GET routes, cursor/page pagination). No more "plain fetch OR handle" split — one call shape
  supports both `await` and the TanStack helpers.

  ```ts
  const user = await api.users.show({ params: { id } }); // request
  useQuery(api.users.show({ params: { id } }).queryOptions()); // tanstack
  useInfiniteQuery(api.users.list().infiniteQueryOptions()); // pagination
  ```

- ad80b18: Filter-search routes are treated as queries. `RequestModel.isQuery` is `true` for GET **or**
  any route carrying `filterFields` (a filtered search is a read even when POST). The TanStack
  layer now emits `.queryOptions()` for `isQuery` routes and `.mutationOptions()` for any non-GET
  — so a filter-search POST gets **both** `.queryOptions()`/`.filterQuery()` and
  `.mutationOptions()`. `.infiniteQueryOptions()` stays GET-only (page goes in the query string).
- fd032c4: TanStack Query is now an extension, not a core flag (extension system Phase 3).

  - New package `@dudousxd/nestjs-codegen-tanstack` exporting `tanstackQuery({ import? })`,
    a `CodegenExtension` whose `apiClientLayer` turns `api.ts` leaves into handles with
    `fetch`/`queryKey`/`queryOptions`|`mutationOptions`. Register it via
    `forRoot({ extensions: [tanstackQuery()] })`.
  - **Breaking (core):** the `query` and `queryImport` config options are removed. Replace
    `query: true` with `extensions: [tanstackQuery()]`, and `queryImport: '@tanstack/vue-query'`
    with `tanstackQuery({ import: '@tanstack/vue-query' })`. The default client is unchanged
    (plain typed fetch). `emitApi` now resolves the api.ts transport/layer/members from the
    registered extensions; output is byte-identical to the old flag (verified by a golden snapshot).

### Patch Changes

- 9c86e57: Move the runtime `filterQuery()` helper out of core into the new
  `@dudousxd/nestjs-filter-codegen` extension. Core no longer emits the `filterQuery`
  member or the `@dudousxd/nestjs-filter-client` value import in `api.ts` — register
  `nestjsFilterCodegen()` to get it. Core still discovers `filterFields`/`filterFieldTypes`
  and renders the type-level `TypedFilterQuery<…>` (query-source filters). Also decouples the
  TanStack layer from filter (it no longer imports `queryOptions` for filter-only routes).
- Updated dependencies [0fe7439]
- Updated dependencies [ad80b18]
- Updated dependencies [9c86e57]
- Updated dependencies [5f52ecf]
- Updated dependencies [3ff3199]
- Updated dependencies [5a9b90e]
- Updated dependencies [fd032c4]
  - @dudousxd/nestjs-codegen@0.2.0
