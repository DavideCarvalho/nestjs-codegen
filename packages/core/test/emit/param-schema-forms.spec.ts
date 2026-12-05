/**
 * forms.ts for routes whose body or query is a zod schema on the param decorator
 * (`@Body({ schema })`, `@Query({ schema })`, or a schema pipe's argument).
 *
 * The schema is re-exported from the module that declares it, so the front end gets
 * the very schema the server validates with: refinements, transforms and messages
 * included. The generated file must type-check in a consumer and parse at runtime.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zodAdapter } from '@dudousxd/nestjs-codegen-zod';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';
import type { ValidationAdapter } from '../../src/adapters/types.js';
import { discoverContractsFast } from '../../src/discovery/contracts-fast.js';
import type { ContractSource, RouteDescriptor } from '../../src/discovery/types.js';
import { emitForms } from '../../src/emit/emit-forms.js';

const fixtures = fileURLToPath(new URL('../__fixtures__/param-forms/', import.meta.url));

let routes: RouteDescriptor[];
let outDir: string;
let forms: string;

beforeAll(async () => {
  routes = await discoverContractsFast({ cwd: fixtures, glob: '*.controller.ts' });
  // Inside the fixture directory, so the generated file resolves zod the way an app does.
  outDir = await mkdtemp(join(fixtures, '.generated-'));
  await emitForms(routes, outDir, undefined, zodAdapter);
  forms = await readFile(join(outDir, 'forms.ts'), 'utf8');
}, 60_000);

afterAll(async () => {
  await rm(outDir, { recursive: true, force: true });
});

function contract(name: string): ContractSource {
  const route = routes.find((r) => r.name === name);
  if (!route?.contract) throw new Error(`no contracted route ${name}`);
  return route.contract.contractSource;
}

describe('discovery', () => {
  it('records the declaring module and declared name of an imported schema', () => {
    expect(contract('companies.onboard').bodyZodRef).toEqual({
      name: 'onboardCompanyBody',
      filePath: `${fixtures}roster.dto.ts`,
    });
    expect(contract('companies.onboard').zodRefOrigin).toBe('param');
    // Imported under an alias: the ref names the declaration, not the alias.
    expect(contract('companies.addPeople').bodyZodRef?.name).toBe('addCompanyPeopleBody');
    expect(contract('companies.list').queryZodRef?.name).toBe('listCompaniesQuery');
    expect(contract('companies.update').bodyZodRef?.name).toBe('companyContract.update');
  });

  it('warns about a named schema forms.ts cannot import, and skips inline ones', () => {
    expect(contract('companies.note').bodyZodRef ?? null).toBeNull();
    expect(contract('companies.note').formWarnings).toEqual([
      "note @Body: schema 'noteBody' is not exported from companies.controller.ts; export it from a browser-safe module; not in forms.ts",
    ]);
    expect(contract('companies.archive').formWarnings?.[0]).toContain(
      "schema 'archiveBody' is declared in a controller file (companies.controller.ts)",
    );
    expect(contract('companies.inline').bodyZodRef ?? null).toBeNull();
    expect(contract('companies.inline').formWarnings).toEqual([]);
  });

  it('adds no ref fields to a class-validator route', () => {
    const cs = contract('settings.save');
    expect('bodyZodRef' in cs).toBe(false);
    expect('zodRefOrigin' in cs).toBe(false);
  });
});

describe('forms.ts', () => {
  it('re-exports each schema under the route name, with its inferred type', () => {
    expect(forms).toContain(
      "import { RenameBodySchema as RenameBodySchema_0, addCompanyPeopleBody, companyContract, listCompaniesQuery, onboardCompanyBody } from '../roster.dto';",
    );
    expect(forms).toContain('export const OnboardBodySchema = onboardCompanyBody;');
    expect(forms).toContain('export type OnboardBody = z.infer<typeof OnboardBodySchema>;');
    expect(forms).toContain('export const AddPeopleBodySchema = addCompanyPeopleBody;');
    expect(forms).toContain('export const CompaniesListQuerySchema = listCompaniesQuery;');
    expect(forms).toContain(
      'export type CompaniesListQuery = z.infer<typeof CompaniesListQuerySchema>;',
    );
    expect(forms).toContain('export const UpdateBodySchema = companyContract.update;');
    expect(forms).toContain('export const RenameBodySchema = RenameBodySchema_0;');
    expect(forms).toContain('"companies.onboard": OnboardBodySchema,');
    // The class-validator routes next to them are rendered from the IR, as before, and
    // keep their names: `settings.list` stays `List` although `companies.list` shares
    // its method name.
    expect(forms).toContain('export const SaveBodySchema = z.object({');
    expect(forms).toContain('export const ListQuerySchema = z.object({');
  });

  it('notes the routes it could not re-export', () => {
    expect(forms).toContain("// warning: note @Body: schema 'noteBody' is not exported");
    expect(forms).toContain(
      "// warning: archive @Body: schema 'archiveBody' is declared in a controller file",
    );
    expect(forms).not.toContain('InlineBodySchema');
    // A route that is only a warning does not rename another route's export.
    expect(forms).toContain('export const NoteBodySchema = z.object({ theme: z.string() });');
    expect(forms).not.toContain('CompaniesNoteBodySchema');
  });

  it('type-checks in a consumer', async () => {
    const usage = join(outDir, 'usage.ts');
    await writeFile(
      usage,
      `import { AddPeopleBodySchema, type OnboardBody, OnboardBodySchema, formSchemas } from './forms';

const body: OnboardBody = { name: 'Acme', people: [{ name: 'Ada', email: 'ada@example.com' }] };
export const parsed: { name: string; people: Array<{ name: string; email: string }> } =
  OnboardBodySchema.parse(body);
export const people = AddPeopleBodySchema.safeParse({ people: [] }).success;
export const mapped = formSchemas['companies.onboard'] === OnboardBodySchema;
// @ts-expect-error the company name is required
export const missing: OnboardBody = { people: [] };
`,
    );
    const files = [join(outDir, 'forms.ts'), usage];
    const program = ts.createProgram(files, {
      strict: true,
      noUnusedLocals: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      skipLibCheck: true,
      experimentalDecorators: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
    });
    const errors = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file && files.includes(d.file.fileName))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(errors).toEqual([]);
  }, 60_000);

  it('keeps the server schema whole: refinements, transforms and messages', async () => {
    const mod = (await import(join(outDir, 'forms.ts'))) as Record<
      'OnboardBodySchema' | 'AddPeopleBodySchema',
      ZodTypeAny
    >;
    const empty = mod.OnboardBodySchema.safeParse({ name: ' ' });
    expect(empty.success).toBe(false);
    expect(empty.error?.issues[0]?.message).toBe('Company name is required');

    const twice = mod.AddPeopleBodySchema.safeParse({
      people: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Ada again', email: ' ADA@example.com' },
      ],
    });
    expect(twice.error?.issues.map((i) => i.message)).toEqual([
      'This email is already in the list',
    ]);

    expect(mod.OnboardBodySchema.parse({ name: 'Acme' })).toEqual({ name: 'Acme', people: [] });
  });
});

describe('under another adapter', () => {
  it('skips the zod schema with a warning instead of emitting zod', async () => {
    const other: ValidationAdapter = {
      ...zodAdapter,
      name: 'valibot',
      acceptsRawZodSource: false,
      importStatements: () => ["import * as v from 'valibot';"],
    };
    const dir = await mkdtemp(join(fixtures, '.generated-other-'));
    try {
      await emitForms(routes, dir, undefined, other);
      const out = await readFile(join(dir, 'forms.ts'), 'utf8');
      expect(out).toContain(
        '// warning: companies.onboard body is a zod schema; it is re-exported only under the zod adapter, not valibot.',
      );
      expect(out).not.toContain('roster.dto');
      expect(out).not.toContain('OnboardBodySchema');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
