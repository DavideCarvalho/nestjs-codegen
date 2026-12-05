import { basename } from 'node:path';
import { type Decorator, Node, type Project } from 'ts-morph';
import {
  type SchemaField,
  acceptsUndefined,
  inferSchema,
  requestFieldsOf,
  requestTypeOf,
  schemaDeclarationOf,
} from './schema-type-inference.js';
import { resolveImportedVariable } from './type-ref-resolution.js';
import type { TypeRef } from './types.js';
import { zodAstToTs } from './zod-ast-to-ts.js';

/**
 * The request shape a validation pipe on a `@Body()` / `@Query()` / `@Param()`
 * parameter declares.
 *
 * Many codebases validate with a schema pipe instead of a DTO class or
 * `@ApplyContract`:
 *
 *     @Post()
 *     create(@Body(new ZodPipe(createBody)) body: z.infer<typeof createBody>) {}
 *
 * The parameter's annotation (`z.infer<typeof createBody>`) is not something the
 * syntactic resolvers can expand, but the pipe's argument IS the schema. Any
 * pipe — `new X(schema)` or a factory call `x(schema)` — whose argument is a schema
 * counts, and "is a schema" is decided by the type checker through Standard Schema,
 * so this is not tied to zod or to a particular pipe class: a valibot or arktype
 * pipe is read the same way, and `new ParseIntPipe()` / `new DefaultValuePipe(1)`
 * / `new ValidationPipe({ … })` are left alone because their arguments are not
 * schemas.
 *
 * NestJS 12 also takes the schema in the decorator's own options, validated by its
 * `StandardSchemaValidationPipe` (usually global):
 *
 *     create(@Body({ schema: createBody }) body: z.infer<typeof createBody>) {}
 *     search(@Query('q', { schema: z.string() }) q: string) {}
 *
 * so an options object's `schema` counts the same as a pipe's argument.
 */
export interface PipeSchema {
  /** The request type (the schema's input — see `schema-type-inference.ts`). */
  type: string;
  /** Whether the schema accepts `undefined`, i.e. the value may be omitted. */
  optional: boolean;
  /** Per-field types when the input is an object (for a whole `@Param()` schema). */
  fields: SchemaField[] | null;
  /** Whether the schema is a zod schema. */
  zod: boolean;
}

/** A schema found on a param decorator, and the expression that names it. */
interface FoundSchema {
  node: Node;
  schema: PipeSchema;
}

/**
 * Read the schema a param decorator's pipe argument validates with. Null when the
 * decorator carries no schema pipe.
 */
export function pipeSchemaOf(decorator: Decorator, project: Project): PipeSchema | null {
  return findSchema(decorator, project)?.schema ?? null;
}

function findSchema(decorator: Decorator, project: Project): FoundSchema | null {
  for (const arg of decorator.getArguments()) {
    if (Node.isObjectLiteralExpression(arg)) {
      const node = optionsSchema(arg);
      const schema = node ? schemaOf(node, project) : null;
      if (node && schema) return { node, schema };
      continue;
    }
    if (!Node.isNewExpression(arg) && !Node.isCallExpression(arg)) continue;
    for (const pipeArg of arg.getArguments()) {
      const schema = schemaOf(pipeArg, project);
      if (schema) return { node: pipeArg, schema };
    }
  }
  return null;
}

/**
 * Where `forms.ts` can import a param decorator's zod schema from, so it re-exports
 * the schema itself (refinements, transforms and messages included) instead of a
 * copy:
 *
 *  - `ref`: the schema is an exported `const` (or a member of one, `contract.body`)
 *    declared in a project module that holds no `@Controller`; `ref.name` is the
 *    name that module exports it under, `ref.filePath` that module.
 *  - `skipped`: the schema is a named zod schema `forms.ts` cannot import (not
 *    exported, only a default export, declared next to a controller, from a package,
 *    or not traceable to a `const`); `reason` says why.
 *
 * Null when the decorator carries no zod schema, or an inline one
 * (`{ schema: z.object(…) }`, `base.extend({ … })`), which has no name to import.
 */
export type PipeSchemaSource = { kind: 'ref'; ref: TypeRef } | { kind: 'skipped'; reason: string };

export function pipeSchemaSourceOf(
  decorator: Decorator,
  project: Project,
): PipeSchemaSource | null {
  const found = findSchema(decorator, project);
  if (!found?.schema.zod) return null;

  // Only a name can be imported: `schema`, `contract.body`, `ns.schema`.
  let root: Node = found.node;
  while (Node.isPropertyAccessExpression(root)) root = root.getExpression();
  if (!Node.isIdentifier(root)) return null;

  const declared = schemaDeclarationOf(found.node, project);
  if (!declared) {
    return {
      kind: 'skipped',
      reason: `schema '${found.node.getText()}' could not be traced to an exported const`,
    };
  }
  const { name, exportName, filePath } = declared;
  const file = basename(filePath);
  if (declared.external) {
    return { kind: 'skipped', reason: `schema '${name}' comes from a package` };
  }
  if (exportName === null) {
    return {
      kind: 'skipped',
      reason: `schema '${name}' is not exported from ${file}; export it from a browser-safe module`,
    };
  }
  if (exportName === 'default') {
    return {
      kind: 'skipped',
      reason: `schema '${name}' is only the default export of ${file}; add a named export`,
    };
  }
  if (declared.inController) {
    return {
      kind: 'skipped',
      reason: `schema '${name}' is declared in a controller file (${file}); move it to a browser-safe module`,
    };
  }
  return {
    kind: 'ref',
    ref: { name: [exportName, ...declared.members].join('.'), filePath },
  };
}

/**
 * The `schema` of a NestJS 12 parameter-decorator options object (`{ schema: x }` or
 * the shorthand `{ schema }`), or undefined when it names none.
 */
function optionsSchema(options: Node): Node | undefined {
  if (!Node.isObjectLiteralExpression(options)) return undefined;
  const property = options.getProperty('schema');
  if (property && Node.isPropertyAssignment(property)) return property.getInitializer();
  if (property && Node.isShorthandPropertyAssignment(property)) return property.getNameNode();
  return undefined;
}

/** The request shape `arg` declares when it is a schema, or null when it is not one. */
function schemaOf(arg: Node, project: Project): PipeSchema | null {
  if (!couldBeSchema(arg)) return null;
  const inferred = inferSchema(arg, project);
  if (inferred.kind === 'schema') {
    return {
      type: requestTypeOf(inferred.types),
      optional: acceptsUndefined(inferred.types),
      fields: requestFieldsOf(inferred.types),
      zod: inferred.zod,
    };
  }
  if (inferred.kind === 'unresolved') {
    // Only the zod walker reads a schema the checker cannot type, so it is zod.
    const fallback = syntacticZodType(arg, project);
    if (fallback) {
      return {
        type: fallback,
        optional: fallback.endsWith('| undefined'),
        fields: null,
        zod: true,
      };
    }
  }
  return null;
}

/**
 * A cheap syntactic pre-check, so `new ParseIntPipe({ … })` or
 * `new DefaultValuePipe(10)` never makes the checker build its program: a schema is
 * a reference (`schema`, `contract.body`) or a call (`z.object(…)`), never a literal.
 */
function couldBeSchema(arg: Node): boolean {
  return (
    Node.isIdentifier(arg) ||
    Node.isPropertyAccessExpression(arg) ||
    Node.isCallExpression(arg) ||
    Node.isAsExpression(arg) ||
    Node.isSatisfiesExpression(arg) ||
    Node.isParenthesizedExpression(arg)
  );
}

/**
 * When the checker cannot type the argument (the schema library is not resolvable
 * from the project — e.g. an in-memory source), fall back to the syntactic zod
 * walker, following an identifier to its `const` initializer. Only a result the
 * walker actually recognized counts; anything it cannot read is not assumed to be
 * a schema.
 */
function syntacticZodType(arg: Node, project: Project): string | null {
  let expr: Node | undefined = arg;
  if (Node.isIdentifier(arg)) {
    const resolved = resolveImportedVariable(arg.getText(), arg.getSourceFile(), project);
    expr = resolved?.decl.getInitializer();
  }
  if (!expr || !Node.isCallExpression(expr)) return null;
  const type = zodAstToTs(expr);
  return type === 'unknown' ? null : type;
}
