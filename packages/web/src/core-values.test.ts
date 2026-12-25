import * as core from '@atlas/core';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as values from './core-values.js';

describe('the values mirrored from core', () => {
  it('are core\'s own', () => {
    expect(values.PULLED_FORWARD).toBe(core.PULLED_FORWARD);
    expect(values.DO_NEXT_LIST_ID).toBe(core.DO_NEXT_LIST_ID);
    expect(values.GENERAL_TOPIC_TITLE).toBe(core.GENERAL_TOPIC_TITLE);
    expect(values.SCRUBBED_MARK).toBe(core.SCRUBBED_MARK);
    expect([...values.ITEM_TYPES]).toEqual(core.itemTypeSchema.options);
    expect([...values.AREA_KINDS]).toEqual(core.areaKindSchema.options);
    expect([...values.AREA_STATES]).toEqual(core.areaStateSchema.options);
    expect([...values.TIMELINE_OPENS].sort()).toEqual([...core.knownSettings.timeline_opens.unwrap().options].sort());
  });

  it('make ids core accepts', () => {
    // The screens make ids with core's own function: there is no second copy to drift.
    expect(values.ulid).toBe(core.ulid);
    expect(values.isUlid).toBe(core.isUlid);
    expect(values.PRIMARY_KEYS).toBe(core.PRIMARY_KEYS);
    expect(values.DOABLE_ITEM_TYPES).toBe(core.DOABLE_ITEM_TYPES);
    const made = Array.from({ length: 200 }, () => values.ulid());
    expect(new Set(made).size).toBe(200);
    for (const id of made) {
      expect(values.isUlid(id)).toBe(true);
      expect(core.idSchema.safeParse(id).success).toBe(true);
    }
  });
});

/**
 * The browser bundle must hold nothing from Node. The screens take run-time
 * values from two entries only, both made for the browser:
 * `@atlas/core/browser` and `@atlas/sync/client`. `@atlas/core` and
 * `@atlas/sync` themselves import `node:sqlite` and `node:crypto`.
 */
describe('what the browser bundle imports', () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const packages = fileURLToPath(new URL('../..', import.meta.url));
  const ENTRIES: Readonly<Record<string, string>> = {
    '@atlas/core/browser': join(packages, 'core/src/browser.ts'),
    '@atlas/sync/client': join(packages, 'sync/src/facade-client.ts'),
  };
  /** What the page may take from outside the repository. */
  const OUTSIDE = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'zod']);
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === 'test' ? [] : files(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  const sources = files(root);

  /** Every import and re-export statement, and every dynamic import or require, with what it names. */
  const importsOf = (text: string): { statement: string; from: string; typeOnly: boolean }[] =>
    (text.match(/^\s*(?:import|export)\s[^;]*?from\s*['"][^'"]+['"]|^\s*import\s*['"][^'"]+['"]|\b(?:import|require)\s*\(\s*['"][^'"]+['"]\s*\)/gms) ?? []).map((statement) => ({
      statement: statement.trim(),
      from: /['"]([^'"]+)['"]\s*\)?$/.exec(statement.trim())?.[1] ?? '',
      // `import type …` and `export type …` are erased.
      typeOnly: /^\s*(?:import|export)\s+type\s/.test(statement),
    }));

  it('covers the source', () => {
    expect(sources.length).toBeGreaterThan(40);
    expect(sources.map((path) => relative(root, path))).toContain('main.tsx');
  });

  it.each(sources.map((path) => [relative(root, path), path] as const))('%s imports no Node module and no run-time value from core or sync but through their browser entries', (_name, path) => {
    const text = readFileSync(path, 'utf8');
    for (const { statement, from, typeOnly } of importsOf(text)) {
      expect(from.startsWith('node:'), statement).toBe(false);
      expect(['fs', 'path', 'crypto', 'http', 'ws', 'os', 'url', 'child_process'].includes(from), statement).toBe(false);
      if (from.startsWith('@atlas/') && !typeOnly) expect(Object.keys(ENTRIES), statement).toContain(from);
      // Nothing outside `src` (the development host, the seed) reaches the page.
      expect(from.includes('/dev/'), statement).toBe(false);
    }
    expect(/\bprocess\.(env|argv|cwd)\b/.test(text), 'process.*').toBe(false);
    // The build's environment is no place for an address or a secret.
    expect(/import\.meta\.env/.test(text), 'import.meta.env').toBe(false);
  });

  it('reaches no Node module from the page\'s entry, through core\'s and sync\'s browser entries too', () => {
    const seen = new Set<string>();
    const outside = new Set<string>();
    const resolveFile = (from: string, importer: string): string | null => {
      if (ENTRIES[from] !== undefined) return ENTRIES[from];
      if (!from.startsWith('.')) return null;
      const base = join(importer, '..', from);
      for (const candidate of [base, base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), `${base}.ts`]) {
        try {
          if (statSync(candidate).isFile()) return candidate;
        } catch {
          // Try the next spelling.
        }
      }
      throw new Error(`Cannot find ${from} from ${importer}`);
    };
    const walk = (path: string): void => {
      if (seen.has(path)) return;
      seen.add(path);
      for (const { statement, from, typeOnly } of importsOf(readFileSync(path, 'utf8'))) {
        if (typeOnly) continue;
        expect(from.startsWith('node:'), `${path}: ${statement}`).toBe(false);
        const file = resolveFile(from, path);
        if (file === null) outside.add(from);
        else walk(file);
      }
    };
    walk(join(root, 'main.tsx'));
    expect(seen.has(ENTRIES['@atlas/core/browser'] as string)).toBe(true);
    expect(seen.has(ENTRIES['@atlas/sync/client'] as string)).toBe(true);
    expect([...outside].filter((name) => !OUTSIDE.has(name))).toEqual([]);
  });
});
