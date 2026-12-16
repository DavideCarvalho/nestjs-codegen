export const VERSION = '0.32.0';

export type { ChainModuleRendererOptions } from './adapters/chain-module.js';
export {
  createChainModuleRenderer,
  toObjectKey,
  typeNameFor,
} from './adapters/chain-module.js';
export type { ValidationOption } from './adapters/registry.js';
export { resolveAdapter } from './adapters/registry.js';
export type {
  AdapterUsage,
  RenderContext,
  RenderedModule,
  ValidationAdapter,
} from './adapters/types.js';
// Codegen pipeline (migrated from nestjs-inertia)
export { defineConfig } from './config/define-config.js';
export { loadConfig, resolveConfig } from './config/load-config.js';
export type { ResolvedConfig, UserConfig } from './config/types.js';
export type { FastDiscoveryOptions } from './discovery/contracts-fast.js';
export { discoverContractsFast } from './discovery/contracts-fast.js';
// class-validator DTO → SchemaModule IR (consumed by the validation adapters)
export { extractSchemaFromDto } from './discovery/dto-to-ir.js';
// Discovery + emit (programmatic API)
export type {
  ContractDescriptor,
  ContractSource,
  ControllerRef,
  RouteDescriptor,
  TypeRef,
} from './discovery/types.js';
export { emitApi } from './emit/emit-api.js';
export { emitForms } from './emit/emit-forms.js';
export type { MocksEmitOptions } from './emit/emit-mocks.js';
export { buildMocksFile, emitMocks } from './emit/emit-mocks.js';
export type {
  OpenApiDocument,
  OpenApiEmitOptions,
  OpenApiInfo,
} from './emit/emit-openapi.js';
export { buildOpenApiSpec, emitOpenApi } from './emit/emit-openapi.js';
export { emitRoutes } from './emit/emit-routes.js';
export { CodegenError, ConfigError } from './exceptions.js';
export type {
  GenuiSandboxKitOptions,
  WriteSandboxKitDocsOptions,
} from './extension/genui-sandbox-kit.js';
// Optional built-in extensions
export {
  DEFAULT_SANDBOX_KIT_OUTPUT,
  genuiSandboxKit,
} from './extension/genui-sandbox-kit.js';
export { generate } from './generate.js';
export type { CodegenManifest, EntryPoint } from './generate-manifest.js';
export { DriftGuardError } from './generate-manifest.js';
export type { TsTypeContext } from './ir/render-ts-type.js';
export { renderTsType } from './ir/render-ts-type.js';
// Validation IR + pluggable adapters
export type {
  NumberCheck,
  SchemaModule,
  SchemaNode,
  StringCheck,
} from './ir/schema-node.js';
export type { JsonSchema } from './ir/schema-node-to-json-schema.js';
export {
  schemaModuleToJsonSchema,
  schemaNodeToJsonSchema,
} from './ir/schema-node-to-json-schema.js';
export { acquireLock } from './watch/lock-file.js';
export type { Watcher, WatchOptions } from './watch/watcher.js';
export { watch } from './watch/watcher.js';
