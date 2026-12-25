/**
 * Makes SQLite quick before the copy is open: a small Worker beside the one
 * that holds the copy.
 *
 * V8 compiles each function of a WebAssembly module when it is first called,
 * and compiles it well only after many calls. What it has compiled belongs to
 * the module, and the module is the same one for every thread that was given
 * it. So while the other Worker reads its script and opens the copy, this one
 * runs what core is about to ask (`scripts/warm-up.ts`) in a database of its
 * own, in memory, on rows that were made up when the app was built. Nothing
 * of the user's is here, nothing is written anywhere, and nothing waits for it. It
 * ends by itself (`warm-main.ts`). If it fails, the start is only as slow as
 * it would have been.
 *
 * It has none of SQLite's own JavaScript, which takes a while to read:
 * running text on a database in memory needs nothing from outside.
 */

const PAGE = 65536;

interface Sqlite {
  __wasm_call_ctors(): void;
  sqlite3_malloc(size: number): number;
  sqlite3_free(at: number): void;
  sqlite3_open(name: number, handle: number): number;
  sqlite3_exec(handle: number, sql: number, callback: number, argument: number, error: number): number;
  sqlite3_close_v2(handle: number): number;
}

export interface WarmUp {
  /** SQLite, compiled. */
  readonly module: WebAssembly.Module;
  /** `schema` makes the tables and their made-up rows. `asked` is what core then says. */
  readonly statements: { readonly schema: readonly string[]; readonly asked: readonly string[] };
}

/**
 * The first use of a locale's dates loads its tables, once for the whole process. Core uses these as it opens the
 * copy (`packages/core/src/dates.ts`).
 */
function warmDates(): void {
  new Intl.DateTimeFormat('en-CA', { timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone });
}

/** Runs the statements in turn. Returns those that failed. */
export async function warmUp({ module, statements }: WarmUp): Promise<string[]> {
  const memory = new WebAssembly.Memory({ initial: (8 * 1024 * 1024) / PAGE, maximum: 32768 });
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    // There are no files: each call for one fails. The rest are clocks, and nothing here needs the time.
    const answer = name.startsWith('__syscall_') ? -1 : 0;
    (imports[from] ??= {})[name] = kind === 'memory' ? memory : (): number => answer;
  }
  const sqlite = (await WebAssembly.instantiate(module, imports)).exports as unknown as Sqlite;
  sqlite.__wasm_call_ctors();
  const text = (value: string): number => {
    const bytes = new TextEncoder().encode(`${value}\0`);
    const at = sqlite.sqlite3_malloc(bytes.length);
    if (at === 0) throw new Error('No memory.');
    // Asked for each time: the memory may have grown.
    new Uint8Array(memory.buffer).set(bytes, at);
    return at;
  };
  const place = text('    ');
  if (sqlite.sqlite3_open(text(':memory:'), place) !== 0) throw new Error('No database.');
  const handle = new DataView(memory.buffer).getUint32(place, true);
  const failed: string[] = [];
  const run = (statement: string): void => {
    const sql = text(statement);
    if (sqlite.sqlite3_exec(handle, sql, 0, 0, 0) !== 0) failed.push(statement);
    sqlite.sqlite3_free(sql);
  };
  // In the order in which the other Worker comes to need them.
  statements.schema.forEach(run);
  warmDates();
  statements.asked.forEach(run);
  sqlite.sqlite3_close_v2(handle);
  return failed;
}
