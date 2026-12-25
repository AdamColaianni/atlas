import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * The engine runs inside the Android app's webview, in a Worker, where Node
 * is not. Its source (tests aside) must name nothing from Node. The build
 * also compiles it without Node's types (tsconfig.build.json), which catches
 * a Node global; this catches the imports and the names that slip past it.
 */

const here = new URL('.', import.meta.url);

function sourceFiles(): string[] {
  return readdirSync(here, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .filter((file) => !file.startsWith('test/') && !file.startsWith('test\\'));
}

describe('the source runs without Node', () => {
  test('no file imports a node: module, in any form', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(5);
    // `from 'node:x'`, a side-effect `import 'node:x'`, `import('node:x')`, and `require(...)`.
    const naming = files.filter((file) =>
      /from\s+['"]node:|import\s+['"]node:|import\(\s*['"]node:|\brequire\s*\(/.test(readFileSync(new URL(file, here), 'utf8')),
    );
    expect(naming).toEqual([]);
  });

  test('no file names process, Buffer, setImmediate, require, or __dirname, even bare', () => {
    const naming = sourceFiles().filter((file) =>
      /\b(process|Buffer|setImmediate|require|__dirname|__filename)\b/.test(readFileSync(new URL(file, here), 'utf8')),
    );
    expect(naming).toEqual([]);
  });

  test('the scan catches each form it looks for', () => {
    const forms = [
      `import 'node:fs';`,
      `import x from "node:fs";`,
      `const m = await import('node:fs');`,
      `const fs = require('fs');`,
      `const env = process.env;`,
      `if (typeof process !== 'undefined') {}`,
      `Buffer.from('x');`,
      `setImmediate(() => 1);`,
    ];
    for (const form of forms) {
      const caught =
        /from\s+['"]node:|import\s+['"]node:|import\(\s*['"]node:|\brequire\s*\(/.test(form) ||
        /\b(process|Buffer|setImmediate|require|__dirname|__filename)\b/.test(form);
      expect(caught, form).toBe(true);
    }
  });

  test('core is imported by its entry with no Node in it, and by nothing else', () => {
    const specifiers = new Set<string>();
    for (const file of sourceFiles()) {
      for (const match of readFileSync(new URL(file, here), 'utf8').matchAll(/from\s+['"](@atlas\/[^'"]+)['"]/g)) specifiers.add(match[1] ?? '');
    }
    // `@atlas/core` is the Node entry: it opens files with `node:sqlite` and hashes tokens with `node:crypto`.
    expect([...specifiers]).toEqual(['@atlas/core/browser']);
  });

  test('the only runtime dependencies are core and zod', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', here), 'utf8')) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(['@atlas/core', 'zod']);
  });
});

/**
 * `@atlas/sync/client` is what the screens' bundle imports: their side of
 * the facade. It must load nothing but `zod` at run time: no engine, no
 * core, nothing from Node. This walks what the entry imports, leaving out
 * the `import type` and `export type` statements the compiler erases.
 */
describe('@atlas/sync/client reaches nothing from Node, and no database code', () => {
  /** The source without comments. */
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  function runtimeImports(text: string): string[] {
    const found: string[] = [];
    const statement = /(?:^|[;\n])\s*(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
    for (const match of text.matchAll(statement)) if (match[2] === undefined) found.push(match[3] ?? '');
    for (const match of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(match[1] ?? '');
    return found;
  }

  function graph(entry: string): { files: string[]; packages: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const todo = [entry];
    for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
      if (files.has(file)) continue;
      files.add(file);
      for (const specifier of runtimeImports(code(readFileSync(new URL(file, here), 'utf8')))) {
        if (specifier.startsWith('./')) todo.push(specifier.slice(2).replace(/\.js$/, '.ts'));
        else packages.add(specifier);
      }
    }
    return { files: [...files].sort(), packages: [...packages].sort() };
  }

  test('it is one file, and the only package it loads is zod', () => {
    expect(graph('facade-client.ts')).toEqual({ files: ['facade-client.ts'], packages: ['zod'] });
  });

  test('that file names nothing from Node', () => {
    const text = code(readFileSync(new URL('facade-client.ts', here), 'utf8'));
    expect(/from\s+['"]node:|import\s+['"]node:|import\(\s*['"]node:|\brequire\s*\(/.test(text)).toBe(false);
    expect(/\b(process|Buffer|setImmediate|require|__dirname|__filename)\b/.test(text)).toBe(false);
  });

  test('the walk follows a real import and skips an erased one: the whole package reaches the engine and core', () => {
    const whole = graph('index.ts');
    expect(whole.files).toContain('client.ts');
    expect(whole.files).toContain('reads.ts');
    expect(whole.packages).toEqual(['@atlas/core/browser', 'zod']);
    expect(runtimeImports(`import type { A } from './a.js';\nimport { type B } from './b.js';\nexport type { C } from './c.js';`)).toEqual(['./b.js']);
  });

  test('the package manifest serves it as `./client`', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', here), 'utf8')) as { exports: Record<string, Record<string, string>> };
    expect(manifest.exports['./client']?.['default']).toBe('./dist/facade-client.js');
    expect(manifest.exports['./client']?.['types']).toBe('./dist/facade-client.d.ts');
  });
});
