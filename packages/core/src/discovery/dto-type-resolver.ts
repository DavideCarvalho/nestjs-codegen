import {
  type ClassDeclaration,
  type InterfaceDeclaration,
  type MethodDeclaration,
  Node,
  type Project,
  type SourceFile,
  SyntaxKind,
  type TypeNode,
} from 'ts-morph';
import { extractSchemaFromDto } from './dto-to-ir.js';
import { extractApplyFilterInfo } from './filter-for.js';
import { pipeSchemaOf, pipeSchemaSourceOf } from './pipe-schema.js';
import {
  type TypeDeclResult,
  dbg,
  findType,
  resolveImportedType,
  resolveTypeRef,
} from './type-ref-resolution.js';
import type { FilterFieldType, MixinBinding, ParamSchemaSkip, TypeRef } from './types.js';

// ---------------------------------------------------------------------------
// DTO-based contract extraction (standard NestJS patterns — no defineContract)
// ---------------------------------------------------------------------------

/**
 * Wrapper type names whose wire shape reduces to their first type argument.
 *   - `unwrap`  → emit the type-arg as-is (e.g. Promise<T> → T)
 *   - `arrayOf` → wrap the type-arg in `Array<>` (e.g. Collection<T> → Array<T>)
 */
const WRAPPER_TYPES: Record<string, 'unwrap' | 'arrayOf'> = {
  // MikroORM Ref/Reference/LoadedReference/IdentifiedReference are server-side
  // wrappers around related entities; the wire shape is just the referenced
  // entity. Unwrap to the type argument.
  Ref: 'unwrap',
  Reference: 'unwrap',
  LoadedReference: 'unwrap',
  IdentifiedReference: 'unwrap',
  // MikroORM Opt<T> is a marker, Loaded<T, ...> is a wrapper; both reduce to T.
  Opt: 'unwrap',
  Loaded: 'unwrap',
  // Promise<T> — unwrap
  Promise: 'unwrap',
  // MikroORM Collection<T> serializes as an array of T on the wire.
  Collection: 'arrayOf',
  // Array<T> generic form
  Array: 'arrayOf',
};

/** Well-known utility types — preserve full text with type args. */
const PASSTHROUGH_UTILITY = new Set([
  'Record',
  'Omit',
  'Pick',
  'Partial',
  'Required',
  'Readonly',
  'Map',
  'Set',
]);

/**
 * Resolve a TypeNode to a TypeScript type-source string.
 * Follows imports across files via the ts-morph Project.
 * `depth` limits recursive expansion (guards against circular references).
 * `subst` maps generic type-parameter names to already-resolved type strings
 * (e.g. `{ T: '{ id: string }' }` while expanding `PaginatedDto<Item>`), so a
 * field typed `T`/`T[]` faithfully resolves instead of degrading to `unknown`.
 */
function resolveTypeNodeToString(
  typeNode: TypeNode,
  sourceFile: SourceFile,
  project: Project,
  depth: number,
  subst: Map<string, string> = new Map(),
): string {
  if (depth <= 0) return 'unknown';

  // Array<T> or T[] — unwrap and wrap
  if (Node.isArrayTypeNode(typeNode)) {
    const elementType = typeNode.getElementTypeNode();
    return `Array<${resolveTypeNodeToString(elementType, sourceFile, project, depth, subst)}>`;
  }

  // Union: A | B | C — resolve each member so named refs get inlined
  if (Node.isUnionTypeNode(typeNode)) {
    return typeNode
      .getTypeNodes()
      .map((t) => resolveTypeNodeToString(t, sourceFile, project, depth, subst))
      .join(' | ');
  }

  // Intersection: A & B — same treatment
  if (Node.isIntersectionTypeNode(typeNode)) {
    return typeNode
      .getTypeNodes()
      .map((t) => resolveTypeNodeToString(t, sourceFile, project, depth, subst))
      .join(' & ');
  }

  // Parenthesized: ( ... ) — unwrap
  if (Node.isParenthesizedTypeNode(typeNode)) {
    return `(${resolveTypeNodeToString(typeNode.getTypeNode(), sourceFile, project, depth, subst)})`;
  }

  // TypeReference: Foo, Foo[], Array<Foo>, Promise<Foo>, etc.
  if (Node.isTypeReference(typeNode)) {
    const typeName = typeNode.getTypeName();
    const name = Node.isIdentifier(typeName) ? typeName.getText() : typeNode.getText();

    // A generic type-parameter binding in scope (e.g. `T` while expanding
    // `PaginatedDto<Item>`) → its concrete resolved type string.
    const bound = subst.get(name);
    if (bound !== undefined) return bound;

    // Well-known pass-through primitives and types
    if (name === 'string' || name === 'number' || name === 'boolean') return name;
    if (name === 'Date') return 'string';
    if (name === 'unknown' || name === 'any' || name === 'void') return 'unknown';
    // Server-only types that don't make sense on the client
    if (name === 'StreamableFile' || name === 'Observable' || name === 'ReadableStream')
      return 'unknown';

    // Known wrapper types — unwrap (or array-wrap) their first type argument.
    const wrapperMode = WRAPPER_TYPES[name];
    if (wrapperMode) {
      return unwrapFirstTypeArg(typeNode, sourceFile, project, depth, wrapperMode, subst);
    }

    // Well-known utility types — preserve full text with type args
    if (PASSTHROUGH_UTILITY.has(name)) {
      return typeNode.getText();
    }

    // Try same file first, then follow imports (class, interface, type alias, enum)
    const resolved = findType(name, sourceFile, project);
    if (resolved) {
      // Generic class/interface instantiation: bind its type parameters to the
      // supplied args (resolved in the CURRENT scope/subst) before expanding.
      const childSubst = buildSubst(resolved, typeNode, sourceFile, project, depth, subst);
      return expandTypeDecl(resolved, project, depth - 1, childSubst);
    }

    // Unresolvable type — use unknown instead of bare name to avoid TS errors in generated code
    dbg('unresolvable type:', name, 'in', sourceFile.getFilePath());
    return 'unknown';
  }

  // Object literal type: `{ a: Foo; b: Bar }` — resolve each member's type so nested named refs
  // get inlined (or reduced to `unknown`) instead of falling through to raw text, which would emit
  // a bare, unimported identifier that is undefined in the generated file. Notably this is the shape
  // of an SSE payload (`Observable<{ data: SomeType }>`), where `SomeType` often comes from another
  // package.
  if (Node.isTypeLiteral(typeNode)) {
    const members: string[] = [];
    for (const member of typeNode.getMembers()) {
      if (Node.isPropertySignature(member)) {
        const memberTypeNode = member.getTypeNode();
        const memberType = memberTypeNode
          ? resolveTypeNodeToString(memberTypeNode, sourceFile, project, depth, subst)
          : 'unknown';
        members.push(`${member.getName()}${member.hasQuestionToken() ? '?' : ''}: ${memberType}`);
      } else {
        // Index/call/construct signatures — keep their source text (no named ref to resolve).
        members.push(member.getText());
      }
    }
    return members.length > 0 ? `{ ${members.join('; ')} }` : '{}';
  }

  // Primitive keyword types
  const kind = typeNode.getKind();
  if (kind === SyntaxKind.StringKeyword) return 'string';
  if (kind === SyntaxKind.NumberKeyword) return 'number';
  if (kind === SyntaxKind.BooleanKeyword) return 'boolean';
  if (kind === SyntaxKind.UnknownKeyword) return 'unknown';
  if (kind === SyntaxKind.AnyKeyword) return 'unknown';

  // Fallback: raw text
  return typeNode.getText();
}

/**
 * Unwrap the first type argument of a wrapper TypeReference. In `unwrap` mode
 * the type-arg is emitted as-is; in `arrayOf` mode it is wrapped in `Array<>`.
 * Falls back to `'unknown'` / `'Array<unknown>'` when no type-arg is present.
 */
function unwrapFirstTypeArg(
  typeNode: import('ts-morph').TypeReferenceNode,
  sourceFile: SourceFile,
  project: Project,
  depth: number,
  mode: 'unwrap' | 'arrayOf',
  subst: Map<string, string> = new Map(),
): string {
  const typeArgs = typeNode.getTypeArguments();
  const firstTypeArg = typeArgs[0];
  if (typeArgs.length > 0 && firstTypeArg !== undefined) {
    const inner = resolveTypeNodeToString(firstTypeArg, sourceFile, project, depth, subst);
    return mode === 'arrayOf' ? `Array<${inner}>` : inner;
  }
  return mode === 'arrayOf' ? 'Array<unknown>' : 'unknown';
}

/**
 * Build the type-parameter substitution map for a generic class/interface
 * instantiation: zip the declaration's type parameters (`<T, U>`) with the
 * reference's type arguments (`<Item, number>`), each resolved to a concrete
 * type string in the CURRENT scope. Returns an empty map for non-generic decls.
 */
function buildSubst(
  result: TypeDeclResult,
  typeNode: import('ts-morph').TypeReferenceNode,
  sourceFile: SourceFile,
  project: Project,
  depth: number,
  parentSubst: Map<string, string>,
): Map<string, string> {
  if (result.kind !== 'class' && result.kind !== 'interface') return new Map();
  const params = result.decl.getTypeParameters().map((p) => p.getName());
  if (params.length === 0) return new Map();
  const args = typeNode.getTypeArguments();
  const subst = new Map<string, string>();
  params.forEach((param, i) => {
    const arg = args[i];
    if (arg)
      subst.set(param, resolveTypeNodeToString(arg, sourceFile, project, depth, parentSubst));
  });
  return subst;
}

/**
 * Expand a TypeDeclResult into an inline TS type string.
 */
function expandTypeDecl(
  result: TypeDeclResult,
  project: Project,
  depth: number,
  subst: Map<string, string> = new Map(),
): string {
  if (depth < 0) return 'unknown';
  switch (result.kind) {
    case 'class':
      return resolvePropertied(result.decl, result.file, project, depth, subst);
    case 'interface':
      return resolvePropertied(result.decl, result.file, project, depth, subst);
    case 'typeAlias':
      // Recursively resolve the alias body so that any named types it
      // references (e.g. `A | B | C`) are expanded inline rather than left
      // as bare identifiers, which would be undefined in the emitted code.
      if (result.typeNode) {
        return resolveTypeNodeToString(result.typeNode, result.file, project, depth, subst);
      }
      return result.text;
    case 'enum':
      return result.members.join(' | ');
  }
}

/**
 * Turn a class or interface declaration's properties into a TS object type string like
 * `{ id: string; title: string; page?: number }`.
 */
function resolvePropertied(
  decl: ClassDeclaration | InterfaceDeclaration,
  sourceFile: SourceFile,
  project: Project,
  depth: number,
  subst: Map<string, string> = new Map(),
): string {
  if (depth < 0) return 'unknown';

  const lines: string[] = [];
  for (const prop of decl.getProperties()) {
    const propName = prop.getName();
    const isOptional = prop.hasQuestionToken();
    const propTypeNode = prop.getTypeNode();
    let propType = 'unknown';
    if (propTypeNode) {
      propType = resolveTypeNodeToString(propTypeNode, sourceFile, project, depth, subst);
    }
    lines.push(`${propName}${isOptional ? '?' : ''}: ${propType}`);
  }
  return `{ ${lines.join('; ')} }`;
}

/** Whether a param decorator names a single field (`@Query('page')`) rather than the whole object. */
function namedField(decorator: import('ts-morph').Decorator): string | null {
  const first = decorator.getArguments()[0];
  return first && Node.isStringLiteral(first) ? first.getLiteralValue() : null;
}

/**
 * Extract the body type from a whole-object `@Body()` parameter: the schema of a
 * validation pipe on it (`@Body(new ZodPipe(schema))` — see {@link pipeSchemaOf})
 * when there is one, else the parameter's declared type. A named `@Body('field')`
 * is not the body and is skipped.
 * Returns a TS type string or null.
 */
function extractBodyType(
  method: MethodDeclaration,
  sourceFile: SourceFile,
  project: Project,
): string | null {
  for (const param of method.getParameters()) {
    const bodyDecorator = param.getDecorators().find((d) => d.getName() === 'Body');
    if (!bodyDecorator || namedField(bodyDecorator) !== null) continue;
    const piped = pipeSchemaOf(bodyDecorator, project);
    if (piped) return piped.type;
    const typeNode = param.getTypeNode();
    if (typeNode) {
      return resolveTypeNodeToString(typeNode, sourceFile, project, 3);
    }
  }
  return null;
}

/**
 * Whether a parameter's type comes from a schema pipe on its `decoratorName`
 * decorator, in which case its annotation (usually `z.infer<typeof schema>`) must
 * not be read as a DTO reference or class.
 */
function hasPipeSchema(
  param: import('ts-morph').ParameterDeclaration,
  decoratorName: 'Body' | 'Query',
  project: Project,
): boolean {
  const decorator = param.getDecorators().find((d) => d.getName() === decoratorName);
  return !!decorator && pipeSchemaOf(decorator, project) !== null;
}

/**
 * Extract the query type from `@Query()`-decorated parameters.
 *
 * Two shapes are supported, in priority order:
 *
 *  1. Whole-object form — `@Query() dto: SomeQueryDto`. The parameter's declared
 *     type is resolved and emitted as the entire `query` type. This is the
 *     historical behavior and is preserved unchanged.
 *
 *  2. Named-param form — one or more `@Query('name')` decorators with a
 *     string-literal name (e.g. `@Query('years') years?: number[]`). Each such
 *     parameter contributes one property to a synthesized object type, keyed by
 *     the string-literal name and typed by the parameter's annotation. This
 *     mirrors {@link extractParamsType}'s handling of named `@Param('id')`.
 *
 * When BOTH shapes appear on the same handler (rare), the whole-object form
 * wins (it already describes the full query shape); the named params are
 * ignored to avoid emitting a conflicting partial type.
 *
 * Returns a TS type string or null when no usable `@Query` is present.
 */
function extractQueryType(
  method: MethodDeclaration,
  sourceFile: SourceFile,
  project: Project,
): string | null {
  // 1. Whole-object form takes precedence. A schema pipe on it
  //    (`@Query(new ZodPipe(schema))`) is the query type.
  for (const param of method.getParameters()) {
    const queryDecorator = param.getDecorators().find((d) => d.getName() === 'Query');
    if (!queryDecorator || namedField(queryDecorator) !== null) continue;
    const piped = pipeSchemaOf(queryDecorator, project);
    if (piped) return piped.type;
    const typeNode = param.getTypeNode();
    if (typeNode) {
      return resolveTypeNodeToString(typeNode, sourceFile, project, 3);
    }
  }

  // 2. Named `@Query('name')` form — synthesize an object type, one property per
  //    named query param. Mirrors extractParamsType's named-`@Param` handling.
  const entries: string[] = [];
  for (const param of method.getParameters()) {
    const queryDecorator = param.getDecorators().find((d) => d.getName() === 'Query');
    if (!queryDecorator) continue;
    const queryName = namedField(queryDecorator);
    if (queryName === null) continue;
    // A schema pipe (`@Query('page', new ZodPipe(z.coerce.number()))`) types the
    // field, and decides whether it may be omitted.
    const piped = pipeSchemaOf(queryDecorator, project);
    if (piped) {
      entries.push(`${queryName}${piped.optional ? '?' : ''}: ${piped.type}`);
      continue;
    }
    const typeNode = param.getTypeNode();
    // Other pipes (ParseArrayPipe/ParseIntPipe/...) do not change the declared TS
    // type, so the annotation is read verbatim. A missing annotation falls back to
    // `string` (query-string values are always strings) — consistent with how
    // extractParamsType defaults a typeless `@Param`.
    const queryType = typeNode
      ? resolveTypeNodeToString(typeNode, sourceFile, project, 3)
      : 'string';
    entries.push(`${queryName}${isParamOptional(param) ? '?' : ''}: ${queryType}`);
  }
  return entries.length > 0 ? `{ ${entries.join('; ')} }` : null;
}

/**
 * Whether a handler parameter should be treated as an OPTIONAL query property.
 * True when the parameter has a `?` token, a default value, or a declared type
 * whose union includes `undefined` (e.g. `string | undefined`).
 */
function isParamOptional(param: import('ts-morph').ParameterDeclaration): boolean {
  if (param.hasQuestionToken() || param.hasInitializer()) return true;
  const typeNode = param.getTypeNode();
  if (typeNode && Node.isUnionTypeNode(typeNode)) {
    return typeNode.getTypeNodes().some((t) => t.getKind() === SyntaxKind.UndefinedKeyword);
  }
  return false;
}

/**
 * Collect `@Param('name')` decorated parameters into a `{ name: type; ... }` string.
 * Returns a TS type string or null when no @Param decorators are present.
 */
function extractParamsType(
  method: MethodDeclaration,
  sourceFile: SourceFile,
  project: Project,
): string | null {
  const entries: string[] = [];
  for (const param of method.getParameters()) {
    const paramDecorator = param.getDecorators().find((d) => d.getName() === 'Param');
    if (!paramDecorator) continue;
    const paramArgs = paramDecorator.getArguments();
    if (paramArgs.length === 0) continue;
    const nameArg = paramArgs[0];
    if (!Node.isStringLiteral(nameArg)) continue;
    const paramName = nameArg.getLiteralValue();
    const typeNode = param.getTypeNode();
    const paramType = typeNode
      ? resolveTypeNodeToString(typeNode, sourceFile, project, 3)
      : 'string';
    entries.push(`${paramName}: ${paramType}`);
  }
  return entries.length > 0 ? `{ ${entries.join('; ')} }` : null;
}

/**
 * Path-param types declared by schema pipes: `@Param('id', new ZodPipe(z.string().uuid()))`
 * types `id`, and a whole `@Param(new ZodPipe(z.object({ … })))` types each of its
 * fields. Only these carry more than the `string` every URL segment is; a param
 * without a schema pipe is left out (the emitter keeps `string` for it).
 * Returns null when no `@Param` carries a schema pipe.
 */
function extractPipedParamTypes(
  method: MethodDeclaration,
  project: Project,
): Record<string, string> | null {
  const types: Record<string, string> = {};
  for (const param of method.getParameters()) {
    const paramDecorator = param.getDecorators().find((d) => d.getName() === 'Param');
    if (!paramDecorator) continue;
    const piped = pipeSchemaOf(paramDecorator, project);
    if (!piped) continue;
    const name = namedField(paramDecorator);
    if (name !== null) {
      types[name] = piped.type;
    } else {
      for (const field of piped.fields ?? []) types[field.name] = field.type;
    }
  }
  return Object.keys(types).length > 0 ? types : null;
}

/**
 * Detect Multer file uploads on a handler and synthesize the browser-facing
 * file fields for the request body.
 *
 * The HTTP field name(s) live in the `@UseInterceptors(FileInterceptor('x'))`
 * call — the `@UploadedFile()` / `@UploadedFiles()` param decorators are usually
 * arg-less — so the interceptor argument is the authoritative source of field
 * names and arity. Server-side a file is `Express.Multer.File`, but the client
 * sends a browser `File | Blob`, so that is what we emit (never the Multer type).
 *
 * Returns the file-field entries (e.g. `file: File | Blob`) and whether the
 * route is multipart. `fields` is null for a multipart route whose field names
 * aren't statically known (e.g. `AnyFilesInterceptor`).
 */
function extractUploadedFiles(method: MethodDeclaration): {
  fields: string | null;
  multipart: boolean;
} {
  const FILE = 'File | Blob';
  const entries: string[] = [];
  let multipart = false;

  const hasUploadedFileParam = method.getParameters().some((p) =>
    p.getDecorators().some((d) => {
      const name = d.getName();
      return name === 'UploadedFile' || name === 'UploadedFiles';
    }),
  );

  for (const decorator of method.getDecorators()) {
    if (decorator.getName() !== 'UseInterceptors') continue;
    for (const arg of decorator.getArguments()) {
      if (!Node.isCallExpression(arg)) continue;
      const interceptor = arg.getExpression().getText();
      const callArgs = arg.getArguments();
      const firstArg = callArgs[0];

      if (interceptor === 'FileInterceptor') {
        if (firstArg && Node.isStringLiteral(firstArg)) {
          entries.push(`${firstArg.getLiteralValue()}: ${FILE}`);
          multipart = true;
        }
      } else if (interceptor === 'FilesInterceptor') {
        if (firstArg && Node.isStringLiteral(firstArg)) {
          entries.push(`${firstArg.getLiteralValue()}: Array<${FILE}>`);
          multipart = true;
        }
      } else if (interceptor === 'FileFieldsInterceptor') {
        if (firstArg && Node.isArrayLiteralExpression(firstArg)) {
          for (const el of firstArg.getElements()) {
            if (!Node.isObjectLiteralExpression(el)) continue;
            const nameProp = el.getProperty('name');
            if (nameProp && Node.isPropertyAssignment(nameProp)) {
              const init = nameProp.getInitializer();
              if (init && Node.isStringLiteral(init)) {
                // FileFieldsInterceptor delivers each named field as an array.
                entries.push(`${init.getLiteralValue()}: Array<${FILE}>`);
              }
            }
          }
          multipart = true;
        }
      } else if (interceptor === 'AnyFilesInterceptor') {
        multipart = true;
      }
    }
  }

  // A bare @UploadedFile()/@UploadedFiles() with no recognized interceptor still
  // marks the route multipart even though we can't name the field statically.
  if (hasUploadedFileParam) multipart = true;

  return { fields: entries.length > 0 ? entries.join('; ') : null, multipart };
}

/**
 * Extract the response type from `@ApiResponse({ type: X })` or `@ApiResponse({ type: [X] })`.
 * Falls back to the method return type annotation (unwrapping `Promise<>`).
 * Returns a TS type string (never null — falls back to 'unknown').
 */
function extractResponseType(
  method: MethodDeclaration,
  sourceFile: SourceFile,
  project: Project,
): string {
  // 1. Try @ApiResponse — but skip error-status (4xx/5xx) ones; those describe
  //    the error body, not the success response.
  const apiResponseDecorator = method
    .getDecorators()
    .find((d) => d.getName() === 'ApiResponse' && (apiResponseStatus(d) ?? 0) < 400);
  if (apiResponseDecorator) {
    const args = apiResponseDecorator.getArguments();
    const optsArg = args[0];
    if (optsArg && Node.isObjectLiteralExpression(optsArg)) {
      for (const prop of optsArg.getProperties()) {
        if (!Node.isPropertyAssignment(prop)) continue;
        if (prop.getName() !== 'type') continue;
        const val = prop.getInitializer();
        if (!val) continue;

        // type: [PostDto] — array syntax
        if (Node.isArrayLiteralExpression(val)) {
          const elements = val.getElements();
          const firstEl = elements[0];
          if (elements.length > 0 && firstEl !== undefined) {
            const innerType = resolveIdentifierToClassType(firstEl, sourceFile, project, 3);
            return `Array<${innerType}>`;
          }
          return 'Array<unknown>';
        }

        // type: PostDto — single class reference
        return resolveIdentifierToClassType(val, sourceFile, project, 3);
      }
    }
  }

  // 2. Fall back to return type annotation
  const returnTypeNode = method.getReturnTypeNode();
  if (returnTypeNode) {
    return resolveTypeNodeToString(returnTypeNode, sourceFile, project, 3);
  }

  return 'unknown';
}

/**
 * The numeric `status` of an `@ApiResponse({ status, type })` decorator, or null
 * when absent / non-numeric.
 */
function apiResponseStatus(decorator: import('ts-morph').Decorator): number | null {
  const optsArg = decorator.getArguments()[0];
  if (!optsArg || !Node.isObjectLiteralExpression(optsArg)) return null;
  for (const prop of optsArg.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;
    if (prop.getName() !== 'status') continue;
    const val = prop.getInitializer();
    if (val && Node.isNumericLiteral(val)) return Number(val.getLiteralValue());
  }
  return null;
}

/**
 * Read the `type:` initializer of an `@ApiResponse({ type })` decorator as an
 * expression node, or null. Handles both `type: X` and `type: [X]`.
 */
function apiResponseTypeNode(
  decorator: import('ts-morph').Decorator,
): { node: Node; isArray: boolean } | null {
  const optsArg = decorator.getArguments()[0];
  if (!optsArg || !Node.isObjectLiteralExpression(optsArg)) return null;
  for (const prop of optsArg.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;
    if (prop.getName() !== 'type') continue;
    const val = prop.getInitializer();
    if (!val) return null;
    if (Node.isArrayLiteralExpression(val)) {
      const first = val.getElements()[0];
      return first ? { node: first, isArray: true } : null;
    }
    return { node: val, isArray: false };
  }
  return null;
}

/**
 * Discover the route's error response body type from an `@ApiResponse({ status,
 * type })` decorator whose `status` is a 4xx/5xx code. This is the least-magic
 * signal available statically: it reuses the Swagger decorator NestJS apps
 * already write to document error responses. Returns the expanded TS type string
 * (and an importable ref when the type is an exported named class/interface), or
 * null when no error-status @ApiResponse is present.
 */
function extractErrorType(
  method: MethodDeclaration,
  sourceFile: SourceFile,
  project: Project,
): { type: string; ref: TypeRef | null } | null {
  for (const decorator of method.getDecorators()) {
    if (decorator.getName() !== 'ApiResponse') continue;
    const status = apiResponseStatus(decorator);
    if (status === null || status < 400) continue;
    const typeInfo = apiResponseTypeNode(decorator);
    if (!typeInfo) continue;
    const inner = resolveIdentifierToClassType(typeInfo.node, sourceFile, project, 3);
    const type = typeInfo.isArray ? `Array<${inner}>` : inner;

    let ref: TypeRef | null = null;
    if (Node.isIdentifier(typeInfo.node)) {
      const name = typeInfo.node.getText();
      const localDecl =
        sourceFile.getInterface(name) || sourceFile.getClass(name) || sourceFile.getTypeAlias(name);
      if (localDecl?.isExported()) {
        ref = { name, filePath: sourceFile.getFilePath(), isArray: typeInfo.isArray };
      } else {
        const resolved = resolveImportedType(name, sourceFile, project);
        if (
          resolved &&
          (resolved.kind === 'class' || resolved.kind === 'interface') &&
          resolved.decl.isExported()
        ) {
          ref = { name, filePath: resolved.file.getFilePath(), isArray: typeInfo.isArray };
        }
      }
    }
    return { type, ref };
  }
  return null;
}

/**
 * Resolve an expression (expected to be a class identifier) to its expanded type string.
 * E.g. the `PostDto` identifier in `@ApiResponse({ type: PostDto })`.
 */
function resolveIdentifierToClassType(
  node: Node,
  sourceFile: SourceFile,
  project: Project,
  depth: number,
): string {
  if (!Node.isIdentifier(node)) return 'unknown';
  const name = node.getText();
  const resolved = findType(name, sourceFile, project);
  if (resolved) {
    return expandTypeDecl(resolved, project, depth - 1);
  }
  return name;
}

/**
 * Resolve a `@Body()` / `@Query()` param or return-type `TypeNode` to a named
 * exported class/interface ref (unwrapping `Promise<T>` / `Array<T>` / `T[]`).
 * Thin wrapper over the shared {@link resolveTypeRef}.
 */
function resolveBodyQueryResponseRef(
  typeNode: TypeNode,
  sourceFile: SourceFile,
  project: Project,
): TypeRef | null {
  return resolveTypeRef(typeNode, sourceFile, project, {
    kinds: ['class', 'interface'],
    unwrapContainers: true,
  });
}

// ---------------------------------------------------------------------------
// SSE / streaming detection
// ---------------------------------------------------------------------------

/**
 * Container types whose first type argument is the streamed ELEMENT. NestJS SSE
 * handlers return `Observable<T>` (often `Observable<MessageEvent<T>>`); a plain
 * async-generator handler returns `AsyncIterable<T>` / `AsyncGenerator<T>`.
 */
const STREAM_CONTAINERS = new Set(['Observable', 'AsyncIterable', 'AsyncIterableIterator']);
// AsyncGenerator<T, ...> — T is the FIRST arg (yield type), same position.
const STREAM_CONTAINERS_GENERATOR = new Set(['AsyncGenerator']);

/** NestJS SSE event-envelope whose `.data` (first type arg) is the real payload. */
const STREAM_ENVELOPES = new Set(['MessageEvent', 'MessageEventLike']);

// ---------------------------------------------------------------------------
// Binary (blob) response detection
// ---------------------------------------------------------------------------

/**
 * Handler return types (after unwrapping a leading `Promise<>`) that signal a
 * binary download rather than a JSON body: NestJS `StreamableFile` (the
 * standard file-download return type) and Node's `Buffer`. Deliberately NOT
 * `Observable`/`ReadableStream` — those stay on the existing SSE/stream path
 * (see {@link detectStreamElement}), which has different client semantics
 * (an `AsyncIterable`, not a single downloaded blob).
 */
const BINARY_RESPONSE_TYPES = new Set(['StreamableFile', 'Buffer']);

/**
 * Whether a handler's (`Promise`-unwrapped) return type is a binary/blob
 * response — `StreamableFile` or `Buffer`. Matched by bare identifier name
 * (same least-magic approach as {@link detectStreamElement}), so it works
 * whether the type is actually imported from `@nestjs/common` or declared
 * locally in a test fixture.
 */
function detectBinaryResponse(method: MethodDeclaration): boolean {
  const node = unwrapNamedContainer(method.getReturnTypeNode(), new Set(['Promise']));
  if (!node || !Node.isTypeReference(node)) return false;
  const typeName = node.getTypeName();
  const name = Node.isIdentifier(typeName) ? typeName.getText() : '';
  return BINARY_RESPONSE_TYPES.has(name);
}

/**
 * The streamed element type-node of an SSE/streaming handler, or null when the
 * route is not a stream. The signal (least-magic, fully static): a `@Sse()`
 * decorator, OR a return type that is `Observable<T>` / `AsyncIterable<T>` /
 * `AsyncGenerator<T>`. The element is unwrapped through any `Promise<>` and any
 * NestJS `MessageEvent<>` envelope so the carried type is the real payload `T`.
 */
function detectStreamElement(method: MethodDeclaration): TypeNode | null {
  const hasSse = method.getDecorators().some((d) => d.getName() === 'Sse');
  let node = method.getReturnTypeNode();

  // Peel a leading Promise<> (e.g. an async generator method annotated as such).
  node = unwrapNamedContainer(node, new Set(['Promise']));

  const containerEl = streamContainerElement(node);
  if (containerEl) {
    return unwrapNamedContainer(containerEl, STREAM_ENVELOPES) ?? containerEl;
  }

  // `@Sse()` present but no recognizable container (or no return annotation):
  // still a stream, element type unknown.
  if (hasSse) return node ?? null;
  return null;
}

/** If `node` is one of the stream container types, return its element type-node. */
function streamContainerElement(node: TypeNode | undefined): TypeNode | null {
  if (!node || !Node.isTypeReference(node)) return null;
  const typeName = node.getTypeName();
  const name = Node.isIdentifier(typeName) ? typeName.getText() : '';
  if (STREAM_CONTAINERS.has(name) || STREAM_CONTAINERS_GENERATOR.has(name)) {
    return node.getTypeArguments()[0] ?? null;
  }
  return null;
}

/**
 * Whether a handler carries the `@AsQuery()` marker decorator (from
 * `@dudousxd/nestjs-codegen/markers`). Purely a static AST signal — the
 * decorator is a runtime no-op — so matching is by bare decorator name, the
 * same approach `extractUploadedFiles` uses for `@UploadedFile`/`@UploadedFiles`.
 * Marks a non-GET route (e.g. a POST whose semantics are a READ) so codegen
 * emits `queryOptions` for it via {@link import('../extension/types.js').requestShape}.
 */
function hasAsQueryDecorator(method: MethodDeclaration): boolean {
  return method.getDecorators().some((d) => d.getName() === 'AsQuery');
}

/** Unwrap `node` once if it is one of `names` (a single-arg generic), else return as-is. */
function unwrapNamedContainer(
  node: TypeNode | undefined,
  names: Set<string>,
): TypeNode | undefined {
  if (!node || !Node.isTypeReference(node)) return node;
  const typeName = node.getTypeName();
  const name = Node.isIdentifier(typeName) ? typeName.getText() : '';
  if (names.has(name)) {
    return node.getTypeArguments()[0] ?? node;
  }
  return node;
}

/**
 * Determine whether a method has any DTO-based contract info worth emitting
 * (body, query, params, or non-unknown response).
 * Returns a ContractSource-shaped object or null.
 */
export function extractDtoContract(
  method: MethodDeclaration,
  /**
   * The file the method's type annotations resolve in — i.e. the file that
   * DECLARES the method, which for a route inherited from a factory-produced
   * base is the factory's file rather than the controller's.
   */
  sourceFile: SourceFile,
  project: Project,
  mixin?: MixinBinding | undefined,
  /**
   * The `@Controller` class this route was discovered on. Lets the filter pass
   * tell an OVERRIDE (method declared here) from a route inherited from a
   * factory-produced base, without guessing from file paths. Optional: omitting
   * it degrades to the pre-0.21 file comparison.
   */
  controllerClass?: ClassDeclaration | undefined,
): {
  query: string | null;
  body: string | null;
  response: string;
  error?: string | null;
  params: string | null;
  paramTypes?: Record<string, string> | null;
  queryRef?: TypeRef | null;
  bodyRef?: TypeRef | null;
  responseRef?: TypeRef | null;
  errorRef?: TypeRef | null;
  filterFields?: string[] | null;
  filterFieldTypes?: FilterFieldType[] | null;
  filterSource?: 'body' | 'query' | null;
  formWarnings?: string[];
  bodySchema?: import('../ir/schema-node.js').SchemaModule | null;
  querySchema?: import('../ir/schema-node.js').SchemaModule | null;
  bodyZodRef?: TypeRef | null;
  queryZodRef?: TypeRef | null;
  paramSchemaSkips?: ParamSchemaSkip[];
  stream?: boolean;
  multipart?: boolean;
  multipartBody?: string | null;
  binaryResponse?: boolean;
  asQuery?: boolean;
} | null {
  let body = extractBodyType(method, sourceFile, project);
  const filterInfo = extractApplyFilterInfo(method, sourceFile, project, mixin, controllerClass);
  const query = extractQueryType(method, sourceFile, project);

  // ── Multipart uploads: carry the uploaded-file field(s) separately. The
  // emitter intersects them onto the final body expression (named ref or inline
  // text), so `body` itself is left as the plain `@Body` DTO here. ──
  const uploads = extractUploadedFiles(method);
  const multipartBody = uploads.fields ? `{ ${uploads.fields} }` : null;

  // ── SSE / streaming: the streamed element type replaces `response` ──────────
  const streamElement = detectStreamElement(method);
  const isStream = streamElement !== null;

  // ── Binary (blob) response: StreamableFile/Buffer, never a stream ───────────
  const binaryResponse = detectBinaryResponse(method);

  // ── @AsQuery(): explicit per-route opt-in for a non-GET READ (e.g. a POST
  // whose semantics are a query) — see requestShape() in extension/types.ts.
  const asQuery = hasAsQueryDecorator(method);

  // Place filter type on the correct field based on @ApplyFilter source. The
  // body-source case still pre-renders a fixed `FilterQueryResult` here; the
  // query-source TypedFilterQuery TYPE is rendered in emit-api.ts (from
  // filterFields + filterFieldTypes) so it is byte-identical to the
  // `_filterQueryTyped<...>` factory args.
  if (filterInfo && filterInfo.source === 'body') {
    const bodyType = "import('@dudousxd/nestjs-filter-client').FilterQueryResult";
    body = body ?? bodyType;
  }

  const paramsType = extractParamsType(method, sourceFile, project);
  const paramTypes = extractPipedParamTypes(method, project);
  // For a stream, the wire shape is the ELEMENT type `T` (the client surfaces an
  // `AsyncIterable<T>`); otherwise resolve the normal response type.
  const response = isStream
    ? resolveTypeNodeToString(streamElement, sourceFile, project, 3)
    : extractResponseType(method, sourceFile, project);
  const errorInfo = extractErrorType(method, sourceFile, project);

  // Only emit a contract if there is at least something useful. A query-source
  // `@ApplyFilter` route carries no pre-rendered `query` string anymore (the
  // TypedFilterQuery type is rendered in emit-api), so it must be kept alive via
  // `filterInfo` even when every other field is empty.
  if (
    body === null &&
    query === null &&
    paramsType === null &&
    paramTypes === null &&
    response === 'unknown' &&
    errorInfo === null &&
    filterInfo === null &&
    !isStream &&
    !uploads.multipart &&
    !binaryResponse &&
    !asQuery
  ) {
    return null;
  }

  // Capture type references for import generation
  let bodyRef: TypeRef | null = null;
  let queryRef: TypeRef | null = null;
  let responseRef: TypeRef | null = null;

  // A parameter typed by a schema pipe is described by the schema, not by its
  // annotation (`z.infer<typeof schema>`), so it contributes no named ref.
  for (const param of method.getParameters()) {
    if (
      param.getDecorators().some((d) => d.getName() === 'Body') &&
      param.getTypeNode() &&
      !hasPipeSchema(param, 'Body', project)
    ) {
      bodyRef = resolveBodyQueryResponseRef(param.getTypeNode()!, sourceFile, project);
    }
    if (
      param.getDecorators().some((d) => d.getName() === 'Query') &&
      param.getTypeNode() &&
      !hasPipeSchema(param, 'Query', project)
    ) {
      queryRef = resolveBodyQueryResponseRef(param.getTypeNode()!, sourceFile, project);
    }
  }

  // For a stream the importable ref (if any) is the streamed element type — not
  // the Observable/AsyncIterable container.
  const returnTypeNode = isStream ? streamElement : method.getReturnTypeNode();
  if (returnTypeNode) {
    responseRef = resolveBodyQueryResponseRef(returnTypeNode, sourceFile, project);
  }
  // Also check @ApiResponse (success-status only — error-status describes the error body)
  if (!responseRef && !isStream) {
    const apiResp = method
      .getDecorators()
      .find((d) => d.getName() === 'ApiResponse' && (apiResponseStatus(d) ?? 0) < 400);
    if (apiResp) {
      const args = apiResp.getArguments();
      const optsArg = args[0];
      if (optsArg && Node.isObjectLiteralExpression(optsArg)) {
        for (const prop of optsArg.getProperties()) {
          if (Node.isPropertyAssignment(prop) && prop.getName() === 'type') {
            const val = prop.getInitializer();
            if (val && Node.isIdentifier(val)) {
              const name = val.getText();
              const localDecl =
                sourceFile.getInterface(name) ||
                sourceFile.getClass(name) ||
                sourceFile.getTypeAlias(name);
              if (localDecl?.isExported()) {
                responseRef = { name, filePath: sourceFile.getFilePath() };
              } else {
                const resolved = resolveImportedType(name, sourceFile, project);
                if (
                  resolved &&
                  (resolved.kind === 'class' || resolved.kind === 'interface') &&
                  resolved.decl.isExported()
                ) {
                  responseRef = { name, filePath: resolved.file.getFilePath() };
                }
              }
            }
          }
        }
      }
    }
  }

  // ── Synthesize the neutral validation IR from class-validator DTOs (Path B) ─
  // Resolve the @Body()/@Query() param to a class declaration and translate its
  // decorators into the neutral IR, which emit-forms renders via any adapter
  // (zod included). A defineContract schema always wins, so this only runs on
  // the plain-verb path where no contract schema is present.
  let bodySchema: import('../ir/schema-node.js').SchemaModule | null = null;
  let querySchema: import('../ir/schema-node.js').SchemaModule | null = null;
  const formWarnings: string[] = [];

  const bodyClass = resolveParamClass(method, 'Body', sourceFile, project);
  if (bodyClass) {
    bodySchema = extractSchemaFromDto(bodyClass.decl, bodyClass.file, project);
    formWarnings.push(...bodySchema.warnings);
  }
  const queryClass = resolveParamClass(method, 'Query', sourceFile, project);
  if (queryClass) {
    querySchema = extractSchemaFromDto(queryClass.decl, queryClass.file, project);
    formWarnings.push(...querySchema.warnings);
  }

  // A zod schema on the whole-object `@Body({ schema })` / `@Query({ schema })` (or
  // a schema pipe's argument) is re-exported by forms.ts from the module it is
  // declared in.
  const paramSchemaSkips: ParamSchemaSkip[] = [];
  const bodyZodRef = paramZodRef(method, 'Body', project, paramSchemaSkips);
  const queryZodRef = paramZodRef(method, 'Query', project, paramSchemaSkips);

  return {
    query,
    body,
    response,
    error: errorInfo?.type ?? null,
    params: paramsType,
    paramTypes,
    queryRef,
    bodyRef,
    responseRef,
    errorRef: errorInfo?.ref ?? null,
    filterFields: filterInfo?.fieldNames ?? null,
    filterFieldTypes: filterInfo?.fieldTypes ?? null,
    filterSource: filterInfo?.source ?? null,
    formWarnings,
    bodySchema,
    querySchema,
    bodyZodRef,
    queryZodRef,
    paramSchemaSkips,
    stream: isStream,
    multipart: uploads.multipart,
    multipartBody,
    binaryResponse,
    asQuery,
  };
}

/**
 * The importable zod schema of the whole-object `decoratorName` parameter (see
 * {@link pipeSchemaSourceOf}). A named zod schema that cannot be imported adds an
 * entry to `skips` and yields null.
 */
function paramZodRef(
  method: MethodDeclaration,
  decoratorName: 'Body' | 'Query',
  project: Project,
  skips: ParamSchemaSkip[],
): TypeRef | null {
  for (const param of method.getParameters()) {
    const decorator = param.getDecorators().find((d) => d.getName() === decoratorName);
    if (!decorator || namedField(decorator) !== null) continue;
    const source = pipeSchemaSourceOf(decorator, project);
    if (source?.kind === 'ref') return source.ref;
    if (source?.kind === 'skipped') {
      skips.push({
        part: decoratorName === 'Body' ? 'body' : 'query',
        reason: `${method.getName()} @${decoratorName}: ${source.reason}; not in forms.ts`,
      });
    }
    return null;
  }
  return null;
}

/**
 * Resolve a `@Body()` / `@Query()` parameter's TS type to a class declaration
 * (following imports). Returns null for interfaces / plain types / unresolved.
 */
function resolveParamClass(
  method: MethodDeclaration,
  decoratorName: 'Body' | 'Query',
  sourceFile: SourceFile,
  project: Project,
): { decl: ClassDeclaration; file: SourceFile } | null {
  for (const param of method.getParameters()) {
    if (!param.getDecorators().some((d) => d.getName() === decoratorName)) continue;
    if (hasPipeSchema(param, decoratorName, project)) continue;
    const typeNode = param.getTypeNode();
    if (!typeNode) continue;
    // Strip array suffix — translate the element class.
    const text = typeNode.getText().replace(/\[\]$/, '');
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text)) continue;
    const resolved = findType(text, sourceFile, project);
    if (resolved && resolved.kind === 'class') {
      return { decl: resolved.decl, file: resolved.file };
    }
  }
  return null;
}
