// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand
/**
 * Writes a synthetic Nest + Inertia app at the size of a large real one: controllers (every tenth
 * built by a factory, or none with FACTORIES=0), class-validator DTOs, zod schema modules and pages.
 */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SIZE = { controllers: 277, dtos: 100, schemas: 50, pages: 175 };

export const dtoSource = (
  n,
  extra = '',
) => `import { IsArray, IsEmail, IsEnum, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
export enum Status${n} { Draft = 'draft', Live = 'live', Gone = 'gone' }
export class Line${n}Dto {
  @IsString() @MaxLength(80) sku!: string;
  @IsInt() @Min(1) quantity!: number;
}
export class Create${n}Dto {
  @IsString() name!: string;
  @IsEmail() email!: string;
  @IsOptional() @IsEnum(Status${n}) status?: Status${n};
  @IsArray() @ValidateNested({ each: true }) @Type(() => Line${n}Dto) lines!: Line${n}Dto[];
  ${extra}
}
export class Item${n}Dto {
  id!: string;
  createdAt!: Date;
  status!: Status${n};
  lines!: Line${n}Dto[];
}
`;

export const schemaSource = (n, extra = '') => `import { z } from 'zod';
export const search${n} = z.object({
  term: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  sort: z.enum(['asc', 'desc']).default('asc'),
  tags: z.array(z.string()).optional(),
  ${extra}
});
`;

export const controllerSource = (n, extra = '') => {
  const dto = n % SIZE.dtos;
  if (n % 10 === 0 && process.env.FACTORIES !== '0') {
    return `import { Controller } from '@nestjs/common';
import { createTableController } from './table-factory';
import { Item${dto}Dto } from './dto/item${dto}.dto';
@Controller('table${n}')
export class Table${n}Controller extends createTableController(Item${dto}Dto) { ${extra} }
`;
  }
  const schema = n % SIZE.schemas;
  return `import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ZodPipe } from './zod.pipe';
import { search${schema} } from './schemas/search${schema}.schema';
import { Create${dto}Dto, Item${dto}Dto } from './dto/item${dto}.dto';
@Controller('things${n}')
export class Things${n}Controller {
  @Get() list(@Query(new ZodPipe(search${schema})) query: unknown): Promise<Item${dto}Dto[]> { return null as never; }
  @Get(':id') show(@Param('id') id: string): Promise<Item${dto}Dto> { return null as never; }
  @Post() create(@Body() body: Create${dto}Dto): Promise<Item${dto}Dto> { return null as never; }
  @Patch(':id') update(@Param('id') id: string, @Body() body: Create${dto}Dto): Promise<{ ok: boolean; at: Date }> { return null as never; }
  ${extra}
}
`;
};

export function writeApp(root, modules) {
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        experimentalDecorators: true,
        jsx: 'react-jsx',
      },
    }),
  );
  put('package.json', '{"type":"commonjs"}');
  put(
    'src/zod.pipe.ts',
    `import type { ZodType } from 'zod';\nexport class ZodPipe<T> { constructor(private readonly schema: ZodType<T>) {} }\n`,
  );
  put(
    'src/table-factory.ts',
    `import { Body, Post } from '@nestjs/common';
export interface Paginated<T> { data: T[]; totalCount: number }
export function createTableController<E extends object>(entity: new () => E) {
  class GeneratedTableController {
    @Post() async rows(@Body() body: { page?: number }): Promise<Paginated<E>> { return { data: [], totalCount: 0 }; }
  }
  return GeneratedTableController;
}
`,
  );
  for (let n = 0; n < SIZE.dtos; n += 1) put(`src/dto/item${n}.dto.ts`, dtoSource(n));
  for (let n = 0; n < SIZE.schemas; n += 1)
    put(`src/schemas/search${n}.schema.ts`, schemaSource(n));
  for (let n = 0; n < SIZE.controllers; n += 1) put(`src/c${n}.controller.ts`, controllerSource(n));
  for (let n = 0; n < SIZE.pages; n += 1) {
    put(
      `inertia/pages/area${n % 12}/page${n}.tsx`,
      `export type ComponentProps = { id: string; items: Array<{ name: string; count: number }>; n${n}: boolean };\nexport default function Page(props: ComponentProps) { return null; }\n`,
    );
  }
  symlinkSync(modules, join(root, 'node_modules'));
}
