import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { openDatabase, type AtlasDb } from '@atlas/core';
import { buildApp } from './app.js';
import type { ServerConfig } from './config.js';
import { assertHostsConfigured } from './guard.js';

/** SQLite's codes for a file it cannot write to, and for one (or its log, beside it) it cannot open. */
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

/**
 * Opens the database file, creating its folder if needed. `timeZone` is the
 * default zone for "today" while the `timezone` setting is unset; null means
 * the machine's. Every `atlas` command opens it here, so whichever runs first
 * after an update makes the backup and migrates. `tell` is given what there
 * is to say about the backups; it goes to standard error unless told otherwise.
 */
export function openConfiguredDatabase(
  dbPath: string,
  timeZone: string | null = null,
  tell: (line: string) => void = (line) => void process.stderr.write(`${line}\n`),
): AtlasDb {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  // Every commit is on disk before a device is told it was taken: a device drops a change from its queue on
  // that answer, so the answer must survive a power cut (`synchronous` in core's `openDatabase`).
  try {
    return openDatabase(dbPath, { synchronous: 'full', backups: { tell }, ...(timeZone === null ? {} : { timeZone }) });
  } catch (error) {
    // The low byte is the kind of error; the rest says more about it.
    const code = error instanceof Error && 'errcode' in error ? Number(error.errcode) & 0xff : 0;
    if (code !== SQLITE_READONLY && code !== SQLITE_CANTOPEN) throw error;
    throw new Error(
      `The database ${dbPath} cannot be opened for writing: ${(error as Error).message}. Nothing was changed. ` +
        `Atlas has to be able to write to the file and to its folder: check who owns them and that the volume is not mounted read-only.`,
      { cause: error },
    );
  }
}

export interface RunningServer {
  readonly app: FastifyInstance;
  /** The address it answers on, for example `http://127.0.0.1:4317`. */
  readonly url: string;
  /** Stops listening, ends open streams, and closes the database. */
  close(): Promise<void>;
}

/** Starts the server on the configured host and port. */
export async function serve(config: ServerConfig): Promise<RunningServer> {
  // Before the database is opened: a configuration that would answer to any Host does not start.
  assertHostsConfigured(config);
  const db = openConfiguredDatabase(config.dbPath, config.timeZone);
  const app = buildApp({ db, config });
  try {
    const url = await app.listen({ host: config.host, port: config.port });
    return {
      app,
      url,
      close: async () => {
        await app.close();
        db.close();
      },
    };
  } catch (error) {
    await app.close();
    db.close();
    throw error;
  }
}
