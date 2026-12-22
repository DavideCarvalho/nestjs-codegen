# Performance sweep, December 2026

Baseline: `aab39ef` (origin/main). Node 24, 8 shared cores. The app is synthetic, at the size of a large real one: 277 controllers (every tenth built by a factory), 100 class-validator DTOs, 50 zod schema modules, 175 pages, 1,024 routes. OpenAPI and mocks are on. Baseline and branch run in turn, alternating which goes first; times are median [min-max].

| 9 rounds | baseline | branch | change |
|---|---|---|---|
| Cold pass (discovery and generate): time | 4456 ms [4153-5142] | 2638 ms [2313-3362] | -41% |
| Cold pass: CPU | 6924 ms [6579-7305] | 4872 ms [4454-5059] | -30% |
| Watch pass after adding a controller file: time | 3487 ms [3246-3941] | 1696 ms [1568-2004] | -51% |
| Watch pass after an ordinary edit, median of six edits: time | 446 ms [413-550] | 471 ms [431-601] | no better |
| First edit to a DTO that factory-built controllers use: discovery time | 326 ms [303-437] | 406 ms [354-508] | +25%, once |
| Pass with nothing changed: time | 20 ms [12-35] | 19 ms [12-31] | no better |

An earlier 7-round run on a busier machine gave -14% cold time and -30% cold CPU, so read the CPU figure as the steadier one.

Same app with no factory-built controllers (`FACTORIES=0`, 7 rounds): cold time 1869 ms [1580-2442] to 1530 ms [1374-2032], cold CPU 3593 ms [3235-3928] to 3038 ms [2777-3309]. The time ranges overlap. Edits and added files did not improve.

File system checks per extra factory-built controller, on a 12-controller app: 1,374 before, 53 after. The cost of each no longer grows with the number of the others.

## Output is identical

Byte for byte, manifests included, against the baseline build:

- `fixtures.mjs`: every fixture app of the test suite with the zod, valibot and arktype adapters, cold; and with zod after one edit to each controller in turn. 72 trees, 599 files. Two fixtures that exist to be refused are left out.
- `passes.mjs`: the synthetic app, cold and after seven edits (controllers, DTOs, a schema module, a comment, an added file), with and without factories. 8 trees, 72 files each.

## What changed

- **One program for all factory-built controllers.** Their response types need a type-checked program. Controllers were added to it one at a time, and each addition threw the program away. They now all go in first. In a cold pass each controller still gets a type checker of its own, because the order of a union's members depends on what a checker saw before. After an edit to a file they read, one checker serves them all, as it did before: union order can then differ from a cold run.
- **Their printed types are kept between watch passes** while nothing they read has changed.
- **Enum values are read from the source** when they are literals or count up from one. Asking the type checker built a program over everything the controllers import.

## Not done

An edit still extracts every controller again (about 250 ms here). Reusing the routes of unchanged controllers needs a record of every file each route was read from, and a gap in it would mean stale output. That is not worth the risk for the time it saves.

## Reproduce

```sh
pnpm build   # in both checkouts
node bench/compare.mjs <baseline> <branch> 9 passes.mjs
OUT=/tmp/a BENCH_ROOT=<baseline> node bench/fixtures.mjs
OUT=/tmp/b BENCH_ROOT=<branch> node bench/fixtures.mjs
diff -r /tmp/a /tmp/b
```
