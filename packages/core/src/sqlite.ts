/**
 * The small synchronous SQLite surface core is written against. `node:sqlite`'s
 * `DatabaseSync` satisfies it as it is, and so can SQLite compiled to
 * WebAssembly, so core runs unchanged wherever a copy of the data lives.
 *
 * What an engine must do beyond the shapes below, because core relies on it:
 * - An object binds by bare name (`{ id }` binds `:id`); other values bind by
 *   position.
 * - Every call on a statement starts from fresh bindings, so a parameter left
 *   out reads as null, and a statement can be run again and again.
 * - A statement is left reset after each `all`, `get`, and `run`, holding no
 *   open read and no lock, because core keeps statements and reuses them.
 * - Rows come back as plain objects keyed by column name.
 * - Errors are thrown, carrying SQLite's own message (core matches on
 *   `constraint failed` and the text of its triggers' errors).
 *
 * A handle that is closed and opened again must go through `setUpDatabase`
 * again before core uses it, which also drops the statements core kept for
 * its earlier life.
 */

/** A value core binds. It never binds blobs or booleans. */
export type SqlValue = string | number | null;

/** Named parameters, by bare name. */
export type SqlParams = Readonly<Record<string, SqlValue>>;

export interface SqlRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface AtlasStatement {
  /** Every row, as a plain object keyed by column name. */
  all(...positional: SqlValue[]): Record<string, unknown>[];
  all(named: SqlParams, ...positional: SqlValue[]): Record<string, unknown>[];
  /** The first row, or undefined. */
  get(...positional: SqlValue[]): Record<string, unknown> | undefined;
  get(named: SqlParams, ...positional: SqlValue[]): Record<string, unknown> | undefined;
  run(...positional: SqlValue[]): SqlRunResult;
  run(named: SqlParams, ...positional: SqlValue[]): SqlRunResult;
  /**
   * Frees the compiled statement. Optional: core calls it when it drops a
   * statement from its cache, and an engine whose statements are freed by
   * garbage collection (`node:sqlite`) leaves it out.
   */
  finalize?(): void;
}

export interface AtlasDb {
  /** Runs one or more statements with no parameters and no result. */
  exec(sql: string): void;
  /** Compiles one statement. A syntax error is thrown here. */
  prepare(sql: string): AtlasStatement;
  /** True between `BEGIN` and its `COMMIT` or `ROLLBACK`. */
  readonly isTransaction: boolean;
  /**
   * False once the handle is closed. Optional: an engine that cannot say
   * leaves it out, and its handle should then be closed with
   * `closeDatabase`, which also forgets core's prepared statements.
   */
  readonly isOpen?: boolean;
  close(): void;
}
