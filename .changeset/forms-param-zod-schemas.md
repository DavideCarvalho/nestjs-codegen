---
"@dudousxd/nestjs-codegen": minor
---

forms.ts exports a route's zod schema from `@Body({ schema })` / `@Query({ schema })` (or a schema pipe's argument): under the zod adapter it re-exports the schema from the module that declares it, as `<Name>BodySchema` / `<Name>QuerySchema` plus the inferred type, so refinements, transforms and messages stay intact. That module must be browser-safe. A named schema forms.ts cannot import (not exported, or declared in a controller file) gets a `// warning:` line; under another adapter the route is skipped with a warning. Output for class-validator DTOs and `defineContract` is unchanged.
