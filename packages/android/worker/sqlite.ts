import type { Database, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { AtlasDb, AtlasStatement, SqlParams, SqlRunResult, SqlValue } from '@atlas/core/browser';

/**
 * SQLite's WebAssembly build behind the small interface core is written
 * against (`packages/core/src/sqlite.ts`, which lists what an engine must
 * do): bindings start fresh on every call, and a statement is left reset
 * after each, holding no lock.
 *
 * Rows are read here and not with the package's `Stmt.get`, which asks for
 * the name of every column again at every row, and cuts a text at a zero.
 */

type Params = [] | [SqlParams, ...SqlValue[]] | SqlValue[];

type Value = null | number | bigint | string | Uint8Array;

/** SQLite's own functions, without the package's checks and conversions around them. */
interface Raw {
  sqlite3_column_count(statement: number): number;
  sqlite3_column_type(statement: number, column: number): number;
  sqlite3_column_int64(statement: number, column: number): bigint;
  sqlite3_column_double(statement: number, column: number): number;
  sqlite3_column_text(statement: number, column: number): number;
  sqlite3_column_blob(statement: number, column: number): number;
  sqlite3_column_bytes(statement: number, column: number): number;
}

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

/** Reads the row a statement stands at. For one run of it: the names of its columns are looked up once. */
function rowReader(sqlite3: Sqlite3Static, pointer: number): () => Record<string, unknown> {
  const { capi, wasm } = sqlite3;
  const raw = wasm.exports as unknown as Raw;
  const names: string[] = [];
  for (let column = 0; column < raw.sqlite3_column_count(pointer); column++) names.push(String(capi.sqlite3_column_name(pointer, column)));
  // The memory is asked for after SQLite has given the place: making the text may have grown it.
  const bytes = (at: number, column: number): Uint8Array => {
    const size = raw.sqlite3_column_bytes(pointer, column);
    return wasm.heap8u().subarray(at, at + size);
  };
  const value = (column: number): Value => {
    switch (raw.sqlite3_column_type(pointer, column)) {
      case capi.SQLITE_NULL:
        return null;
      case capi.SQLITE_INTEGER: {
        const whole = raw.sqlite3_column_int64(pointer, column);
        const number = Number(whole);
        return Number.isSafeInteger(number) ? number : whole;
      }
      case capi.SQLITE_FLOAT:
        return raw.sqlite3_column_double(pointer, column);
      case capi.SQLITE_TEXT:
        return utf8.decode(bytes(raw.sqlite3_column_text(pointer, column), column));
      default:
        return bytes(raw.sqlite3_column_blob(pointer, column), column).slice();
    }
  };
  return () => {
    const row: Record<string, unknown> = {};
    for (let column = 0; column < names.length; column++) row[names[column]!] = value(column);
    return row;
  };
}

class WasmStatement implements AtlasStatement {
  constructor(
    private readonly sqlite3: Sqlite3Static,
    private readonly db: Database,
    private readonly statement: PreparedStatement,
  ) {}

  private bind(params: Params): void {
    this.statement.clearBindings();
    let position = 1;
    for (const param of params) {
      if (typeof param === 'object' && param !== null) {
        for (const [name, value] of Object.entries(param)) {
          // Core writes `:name`. A name the statement does not have is a mistake, as it is under Node.
          const index = this.statement.getParamIndex(`:${name}`);
          if (index === undefined || index === 0) throw new Error(`Unknown named parameter '${name}'`);
          this.statement.bind(index, value);
        }
      } else {
        this.statement.bind(position++, param);
      }
    }
  }

  private using<T>(params: Params, work: () => T): T {
    try {
      this.bind(params);
      return work();
    } finally {
      // `reset` repeats the error the last step ended with; the step has thrown it already.
      this.sqlite3.capi.sqlite3_reset(this.statement.pointer!);
    }
  }

  all(...params: Params): Record<string, unknown>[] {
    return this.using(params, () => {
      const rows: Record<string, unknown>[] = [];
      if (!this.statement.step()) return rows;
      const read = rowReader(this.sqlite3, this.statement.pointer!);
      do rows.push(read());
      while (this.statement.step());
      return rows;
    });
  }

  get(...params: Params): Record<string, unknown> | undefined {
    return this.using(params, () => (this.statement.step() ? rowReader(this.sqlite3, this.statement.pointer!)() : undefined));
  }

  run(...params: Params): SqlRunResult {
    return this.using(params, () => {
      while (this.statement.step());
      return { changes: this.db.changes(), lastInsertRowid: this.sqlite3.capi.sqlite3_last_insert_rowid(this.db.pointer!) };
    });
  }

  finalize(): void {
    this.statement.finalize();
  }
}

export function wasmDatabase(sqlite3: Sqlite3Static, db: Database): AtlasDb {
  return {
    exec: (sql) => void db.exec(sql),
    prepare: (sql) => new WasmStatement(sqlite3, db, db.prepare(sql)),
    get isTransaction() {
      return db.isOpen() && sqlite3.capi.sqlite3_get_autocommit(db.pointer!) === 0;
    },
    get isOpen() {
      return db.isOpen();
    },
    close: () => db.close(),
  };
}
