import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import * as browser from './browser.js';
import * as whole from './index.js';
import * as node from './node.js';

/**
 * `@atlas/core/browser` runs in a webview and in a Worker, where Node is
 * not. This walks everything that entry imports at run time and fails if
 * any file in it imports a `node:` module, in any form, or names `process`,
 * `Buffer`, `require`, or the other Node globals. `@atlas/core/node` is the
 * one place those may be.
 *
 * The last part holds every entry of every package to one copy: the source
 * in the tests, `dist` anywhere else, and never some of each.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** The source without comments, so a sentence that says "process" is not a use of it. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * The modules a file loads at run time. `import type` and `export type`
 * statements are erased by the compiler (`verbatimModuleSyntax`); every
 * other import or re-export stays, even one whose names are all types.
 */
function runtimeImports(text: string): string[] {
  const found: string[] = [];
  const statement = /(?:^|[;\n])\s*(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(statement)) {
    if (match[2] === undefined) found.push(match[3] ?? '');
  }
  for (const match of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(match[1] ?? '');
  return found;
}

const NODE_IMPORT = /from\s+['"]node:|import\s+['"]node:|import\(\s*['"]node:|\brequire\s*\(/;
const NODE_NAME = /\b(process|Buffer|setImmediate|require|__dirname|__filename)\b/;

/** Every file the entry reaches at run time, with the packages it imports by name. */
function graph(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const todo = [join(here, entry)];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of runtimeImports(code(readFileSync(file, 'utf8')))) {
      if (!specifier.startsWith('.')) {
        packages.add(specifier);
        continue;
      }
      const target = join(dirname(file), specifier.replace(/\.js$/, '.ts'));
      if (!existsSync(target)) throw new Error(`${relative(here, file)} imports ${specifier}, which is not a source file.`);
      todo.push(target);
    }
  }
  return { files: [...files].map((file) => relative(here, file)).sort(), packages: [...packages].sort() };
}

function naming(files: readonly string[]): string[] {
  return files.filter((file) => {
    const text = code(readFileSync(join(here, file), 'utf8'));
    return NODE_IMPORT.test(text) || NODE_NAME.test(text);
  });
}

describe('@atlas/core/browser reaches nothing from Node', () => {
  const reached = graph('browser.ts');

  test('no file it reaches imports a node: module or names a Node global', () => {
    expect(reached.files.length).toBeGreaterThan(30);
    expect(naming(reached.files)).toEqual([]);
  });

  test('the only package it imports is zod', () => {
    expect(reached.packages).toEqual(['zod']);
  });

  test('it does not reach the two modules that need Node', () => {
    expect(reached.files).not.toContain('db.ts');
    expect(reached.files).not.toContain('devices.ts');
    expect(reached.files).toContain('database.ts');
    expect(reached.files).toContain('device-list.ts');
  });

  test('the walk finds what it looks for: the Node entry is caught, in each of its modules', () => {
    const nodeEntry = graph('node.ts');
    expect(naming(nodeEntry.files)).toEqual(['backups.ts', 'db.ts', 'devices.ts']);
    expect(nodeEntry.packages).toEqual(['node:crypto', 'node:fs', 'node:path', 'node:sqlite', 'zod']);
    expect(naming(graph('index.ts').files)).toEqual(['backups.ts', 'db.ts', 'devices.ts']);
  });

  test('the scan reads each form of import, and skips the ones the compiler erases', () => {
    const text = [
      `import 'node:fs';`,
      `import x from "node:path";`,
      `import { type A } from './kept.js';`,
      `import type { B } from './erased.js';`,
      `export type { C } from './erased-too.js';`,
      `export * from './star.js';`,
      `export {\n  one,\n  type Two,\n} from './listed.js';`,
      `const m = await import('./lazy.js');`,
      `// import './in-a-comment.js';`,
    ].join('\n');
    expect(runtimeImports(code(text)).sort()).toEqual(['./kept.js', './lazy.js', './listed.js', './star.js', 'node:fs', 'node:path']);
    for (const form of [`const fs = require('fs');`, `process.env.HOME`, `Buffer.from('x')`, `import 'node:fs';`, `await import('node:fs')`]) {
      expect(NODE_IMPORT.test(form) || NODE_NAME.test(form), form).toBe(true);
    }
    expect(NODE_NAME.test(code('/* the process of a rebase */\n// require nothing\nconst requireNode = 1;'))).toBe(false);
  });
});

describe('the three entries', () => {
  test('the Node entry holds exactly what needs Node, and the whole is the two together', () => {
    expect(Object.keys(node).sort()).toEqual(['authenticateDevice', 'classifyDeviceToken', 'createDevice', 'openDatabase']);
    for (const name of Object.keys(node)) expect(browser).not.toHaveProperty(name);
    expect(Object.keys(whole).sort()).toEqual([...Object.keys(browser), ...Object.keys(node)].sort());
  });

  test('the browser entry has what the screens and the Worker take from core', () => {
    const names = Object.keys(browser);
    for (const name of [
      // ids, constants, enum lists
      'ulid', 'isUlid', 'DO_NEXT_LIST_ID', 'PULLED_FORWARD', 'GENERAL_TOPIC_TITLE', 'SCRUBBED_MARK', 'DOABLE_ITEM_TYPES', 'PRIMARY_KEYS', 'isTableName',
      'itemTypeSchema', 'areaKindSchema', 'areaStateSchema', 'idSchema',
      // the registry
      'operations', 'operationNames', 'isOperationName', 'runOperation',
      // a database handle from any engine, and the device's side of sync
      'setUpDatabase', 'closeDatabase', 'migrate', 'runLocalOperation', 'rebase', 'importSnapshot', 'prepareDeviceCopy',
      // devices without tokens
      'listDevices', 'listDeviceSummaries', 'revokeDevice',
    ]) {
      expect(names, name).toContain(name);
    }
  });
});

describe('every entry of a package leads to one copy of it', () => {
  const root = join(here, '../../..');
  const entries = ['core', 'sync', 'server'].flatMap((name) => {
    const manifest = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    return Object.entries(manifest.exports).map(([path, conditions]) => ({ entry: `@atlas/${name}${path.slice(1)}`, name, conditions }));
  });

  test('outside the tests every entry is built code, whatever mode the program that loads it is in', () => {
    expect(entries.length).toBeGreaterThan(6);
    for (const { entry, conditions } of entries) {
      expect(Object.keys(conditions).sort(), entry).toEqual(['default', 'types']);
      for (const path of Object.values(conditions)) expect(path, entry).toMatch(/^\.\/dist\//);
    }
  });

  test('in the tests every entry is the source, by an alias of its own', () => {
    const config = readFileSync(join(root, 'vitest.config.ts'), 'utf8').replace(/\\/g, '');
    for (const { entry, name, conditions } of entries) {
      const source = `./packages/${name}/src/${(conditions['default'] as string).replace('./dist/', '').replace(/\.js$/, '.ts')}`;
      expect(config, entry).toContain(`{ find: /^${entry}$/, replacement: source('${source}') }`);
      expect(existsSync(join(root, source)), source).toBe(true);
    }
  });

  test('so what two entries both hold is the same thing', async () => {
    const [byName, byBrowser, byNode] = (await Promise.all(
      ['@atlas/core', '@atlas/core/browser', '@atlas/core/node'].map((entry) => import(/* @vite-ignore */ entry)),
    )) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    // An error thrown by one copy is not an instance of the other's class, and a handle one copy made is unknown to the other.
    expect(byName['RuleError']).toBe(whole.RuleError);
    for (const [name, value] of Object.entries(byBrowser)) expect(byName[name] === value, name).toBe(true);
    for (const [name, value] of Object.entries(byNode)) expect(byName[name] === value, name).toBe(true);
  });
});
