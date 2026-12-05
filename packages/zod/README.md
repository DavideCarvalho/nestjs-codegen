# @dudousxd/nestjs-codegen-zod

> Zod validation adapter for [`@dudousxd/nestjs-codegen`](https://www.npmjs.com/package/@dudousxd/nestjs-codegen).

![npm](https://img.shields.io/npm/v/@dudousxd/nestjs-codegen-zod)

`nestjs-codegen` translates your `@Body()`/`@Query()` DTOs and `defineContract` schemas
into one neutral schema IR (`SchemaNode`), then renders that IR with a **validation
adapter**. This package is the **zod** adapter: it renders the IR into zod source in the
generated `forms.ts`.

No validation adapter is bundled in core — install this package and pass `zodAdapter` to
render `forms.ts` as zod.

## Install

```bash
pnpm add -D @dudousxd/nestjs-codegen-zod
```

`zod` itself is the runtime dependency your generated `forms.ts` imports from
(`import { z } from 'zod'`), so install it in your app too:

```bash
pnpm add zod
```

## Setup

Pass `zodAdapter` to the codegen config (no adapter is bundled in core, so this is
required to emit zod):

```ts
import { defineConfig } from '@dudousxd/nestjs-codegen';
import { zodAdapter } from '@dudousxd/nestjs-codegen-zod';

export default defineConfig({
  validation: zodAdapter,
});
```

Given a DTO like:

```ts
class CreateUserDto {
  @IsEmail() email!: string;
  @MinLength(8) password!: string;
}
```

the adapter renders `forms.ts` in zod's idiom:

```ts
import { z } from 'zod';

export const CreateBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});
export type CreateBody = z.infer<typeof CreateBodySchema>;
```

### Zod schemas on the parameter

When a route validates with a zod schema on the parameter (`@Body({ schema })`,
`@Query({ schema })`, or a schema pipe such as `@Body(new ZodPipe(schema))`), `forms.ts`
re-exports that schema from the module that declares it, instead of rendering a copy:

```ts
import { onboardCompanyBody } from '../src/company/company-roster.dto';

export const OnboardBodySchema = onboardCompanyBody;
export type OnboardBody = z.infer<typeof OnboardBodySchema>;
```

Refinements, transforms and custom messages stay exactly as the server runs them. The
front end now loads that module, so it must be **browser-safe**: zod and other code that
runs in a browser, no services, database layer or Node built-ins. The schema must be an
exported `const` (or a member of one) in a module with no `@Controller`; otherwise the
route gets a `// warning:` line in `forms.ts` instead. Only this adapter does this; under
valibot or arktype such a route is skipped with a warning.

## How it fits

The codegen builds **one** neutral schema IR from your DTOs and contracts. A validation
adapter renders that IR into a concrete library's source:

- **zod** — this package (`validation: zodAdapter`)
- **valibot** — [`@dudousxd/nestjs-codegen-valibot`](https://www.npmjs.com/package/@dudousxd/nestjs-codegen-valibot) (`validation: valibotAdapter`)
- **arktype** — [`@dudousxd/nestjs-codegen-arktype`](https://www.npmjs.com/package/@dudousxd/nestjs-codegen-arktype) (`validation: arktypeAdapter`)

Pick exactly one — it decides which library your generated `forms.ts` imports and
validates with.

## Documentation

- [Pluggable Validation docs](https://github.com/DavideCarvalho/nestjs-codegen/blob/main/apps/docs/content/docs/validation.mdx)
- [Repository](https://github.com/DavideCarvalho/nestjs-codegen)

## License

MIT
