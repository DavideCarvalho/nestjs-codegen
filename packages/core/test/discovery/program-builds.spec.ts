import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnumMember, Project } from 'ts-morph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverContractsFast, PersistentDiscovery } from '../../src/discovery/contracts-fast.js';
import { findTypeInFile } from '../../src/discovery/type-ref-resolution.js';

/**
 * How many TypeScript programs a cold pass builds, and that building fewer does
 * not change what it prints. A program loads every file it reaches, so one more
 * per controller is the difference between a pass of seconds and one of minutes.
 */

const CORE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function app(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'codegen-programs-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await symlink(join(CORE, 'node_modules'), join(root, 'node_modules'));
  return root;
}

/**
 * File system checks made by `run`. Building a program resolves every import of
 * every file it holds, a check or more each, so programs show up here; the
 * compiler's own `createProgram` cannot be wrapped.
 */
async function fileChecks<T>(run: () => Promise<T>): Promise<{ result: T; checks: number }> {
  const spy = vi.spyOn(fs, 'statSync');
  try {
    const result = await run();
    return { result, checks: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

const FACTORY = `import { Get } from '@nestjs/common';
export function createController<E extends object>(entity: new () => E) {
  class Generated {
    @Get() async list(): Promise<{ rows: E[]; first: E['state'] }> { return null as never; }
  }
  return Generated;
}
`;
/** The same two members in opposite orders, and one alias equal to a bare union. */
const entity = (n: number) =>
  `export type State = ${n % 2 ? "'on' | 'off'" : "'off' | 'on'"};
export class Entity${n} { id!: string; state!: ${n % 3 ? 'State' : "'off' | 'on'"}; }
`;
const controller = (n: number) => `import { Controller } from '@nestjs/common';
import { createController } from './factory';
import { Entity${n} } from './entity${n}';
@Controller('c${n}')
export class C${n}Controller extends createController(Entity${n}) {}
`;

const factoryApp = (ids: number[]) =>
  app({
    'src/factory.ts': FACTORY,
    ...Object.fromEntries(
      ids.flatMap((n) => [
        [`src/entity${n}.ts`, entity(n)],
        [`src/c${n}.controller.ts`, controller(n)],
      ]),
    ),
  });

const responses = async (cwd: string) =>
  (await discoverContractsFast({ cwd, glob: 'src/**/*.controller.ts' })).map(
    (route) => [route.path, route.contract?.contractSource.response] as const,
  );

describe('programs built by a cold pass', () => {
  it('does not grow with the number of factory-built controllers', async () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
    const [six, twelve] = [await factoryApp(ids(6)), await factoryApp(ids(12))];
    const small = await fileChecks(() => responses(six));
    const large = await fileChecks(() => responses(twelve));
    expect(large.result).toHaveLength(12);

    // About 50 for the new files themselves. A program per controller made it over 1,000.
    expect((large.checks - small.checks) / 6).toBeLessThan(200);
  });

  it('prints each controller as it prints alone, whatever the others hold', async () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const together = await responses(await factoryApp(ids));
    const alone: Array<readonly [string, unknown]> = [];
    for (const n of ids) alone.push(...(await responses(await factoryApp([n]))));

    expect(together.every(([, response]) => typeof response === 'string')).toBe(true);
    expect(together).toEqual(alone);
  });
});

describe('a watch pass that changes nothing a factory reads', () => {
  it('prints what a cold pass prints', async () => {
    const root = await factoryApp([1, 2, 3, 4]);
    const plain = (route: string) => `import { Controller, Get } from '@nestjs/common';
@Controller('plain')
export class PlainController { @Get('${route}') read(): Promise<number> { return null as never; } }
`;
    const file = join(root, 'src/plain.controller.ts');
    await writeFile(file, plain('one'));
    const options = { cwd: root, glob: 'src/**/*.controller.ts' };
    const watched = await PersistentDiscovery.create(options);
    watched.discover();

    await writeFile(file, plain('another'));
    expect(await watched.rediscover([file])).toEqual(await discoverContractsFast(options));
  });
});

const ENUMS: Record<string, string> = {
  Text: "A = 'a', B = `b`, C = 'it\\'s'",
  Counted: 'A, B, C',
  Mixed: "A = 3, B, C = 'c', D = 0x10, E, F = 1_000",
  Computed: 'A = 1 << 2, B, C = A | B, D = -4, E',
  Referenced: 'A = Text.A as never, B = Counted.C, C',
  Dynamic: "A = 'abc'.length, B = 2",
  Empty: '',
};

describe('enum values read without a program', () => {
  it('are the ones the checker gives, computed members and ambient enums included', () => {
    const text = ['', 'declare ']
      .flatMap((prefix) =>
        Object.entries(ENUMS).map(
          ([name, body]) => `${prefix}enum ${prefix ? 'Ambient' : ''}${name} { ${body} }`,
        ),
      )
      .join('\n');
    const file = new Project({ useInMemoryFileSystem: true }).createSourceFile('enums.ts', text);
    for (const decl of file.getEnums()) {
      const checked = decl
        .getMembers()
        .map((member) => JSON.stringify(member.getValue() ?? member.getName()));
      expect([decl.getName(), findTypeInFile(decl.getName(), file)]).toEqual([
        decl.getName(),
        { kind: 'enum', members: checked },
      ]);
    }
  });

  it('never ask the checker when every member is a literal or follows one', async () => {
    const file = new Project({ useInMemoryFileSystem: true }).createSourceFile(
      'enums.ts',
      `enum Text { ${ENUMS.Text} } enum Mixed { ${ENUMS.Mixed} } enum Counted { ${ENUMS.Counted} }`,
    );
    const asked = vi.spyOn(EnumMember.prototype, 'getValue');
    for (const name of ['Text', 'Mixed', 'Counted']) findTypeInFile(name, file);
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
  });
});
