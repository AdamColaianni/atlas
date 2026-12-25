import { parseArgs } from 'node:util';
import {
  createDevice,
  forgetKeptOperation,
  latestEventSeq,
  listDevices,
  listKeptOperations,
  openRestore,
  restoreStatus,
  revokeDevice,
  serverGate,
  type AtlasDb,
  type CreateDeviceInput,
  type Device,
  type OperationContext,
  type Restore,
} from '@atlas/core';
import { loadConfig } from './config.js';
import { isLoopback } from './guard.js';
import { openConfiguredDatabase, serve, type RunningServer } from './serve.js';

/**
 * The `atlas` command: start the server, manage the devices allowed to call
 * it, and read what the sync server kept. Devices are managed here, on the
 * machine that holds the database, and not over HTTP, so a token can never
 * mint another token.
 */

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export type CliResult =
  /** The command finished with this exit code. */
  | { readonly code: number }
  /** `serve` is running; the caller decides when to close it. */
  | { readonly server: RunningServer };

const USAGE = `Usage:
  atlas serve                                   start the HTTP server
  atlas device add <name> --kind <kind>         add a device and print its token once
                                                kind: desktop, phone
  atlas device list                             list devices
  atlas device revoke <id-or-name>              turn a device's token off for good
  atlas restored <device name>...               after a backup was put in place: take back from these devices
                                                the changes the server lacks; it takes no others until it has them
  atlas restored --status                       show how far that is
  atlas kept list                               show what devices typed that the server could not run
  atlas kept forget <operation-id>              delete one of them, once it has been dealt with

Environment:
  ATLAS_DB             database file            (default data/atlas.db)
  ATLAS_HOST           address to listen on     (default 127.0.0.1)
  ATLAS_PORT           port                     (default 4317)
  ATLAS_ALLOWED_HOSTS  extra Host names to accept, comma separated
  ATLAS_CORS_ORIGINS   browser origins to allow, comma separated (default: none)
  ATLAS_BODY_LIMIT     largest request body in bytes (default 1048576)
  ATLAS_LOG_LEVEL      silent, error, warn, info, debug (default warn)
  ATLAS_TIMEZONE       IANA zone for "today" until the timezone setting is set (default: the machine's)`;

/** Device changes made at the command line are recorded as the system's. */
const CLI: OperationContext = { actor: 'system' };

function describe(device: Device): string {
  const state = device.revokedAt !== null ? `revoked ${device.revokedAt}` : `last seen ${device.lastSeenAt ?? 'never'}`;
  return `${device.id}  ${device.name.padEnd(20)} ${device.kind.padEnd(8)} ${state}`;
}

function deviceCommand(args: string[], dbPath: string, timeZone: string | null, io: CliIo): number {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { kind: { type: 'string' } },
  });
  const [action, target] = positionals;
  const db = openConfiguredDatabase(dbPath, timeZone);
  try {
    if (action === 'add' && target !== undefined) {
      // The options go to the core as typed; its schema says what is wrong with them.
      const input = { name: target, kind: values.kind };
      const { device, token } = createDevice(db, CLI, input as CreateDeviceInput);
      io.out(`Added ${device.kind} device "${device.name}" (${device.id}).`);
      io.out(`It acts as the user; its changes are recorded with this device.`);
      io.out('');
      io.out(`Token: ${token}`);
      io.out('');
      io.out('This token is shown once. Only its hash is stored, so copy it now.');
      return 0;
    }
    if (action === 'list' && target === undefined) {
      const devices = listDevices(db);
      if (devices.length === 0) io.out('No devices yet. Add one with: atlas device add <name> --kind desktop');
      for (const device of devices) io.out(describe(device));
      return 0;
    }
    if (action === 'revoke' && target !== undefined) {
      const device = revokeDevice(db, CLI, { device: target });
      io.out(`Revoked "${device.name}" (${device.id}). Its token no longer works.`);
      return 0;
    }
    io.err(USAGE);
    return 2;
  } finally {
    db.close();
  }
}

/**
 * The operations the sync server could not run and kept. They hold what was
 * typed, as sent, so this prints private text: it is for the person at the
 * machine that holds the database, who is the user.
 */
function keptCommand(args: string[], dbPath: string, timeZone: string | null, io: CliIo): number {
  const [action, target, ...extra] = args;
  const db = openConfiguredDatabase(dbPath, timeZone);
  try {
    if (action === 'list' && target === undefined) {
      const kept = listKeptOperations(db);
      if (kept.length === 0) io.out('The server has kept no operations.');
      for (const op of kept) {
        io.out(`${op.opId}  ${op.at}  ${op.device.name || op.device.id}  ${op.actor}  ${op.name ?? '(no name)'}  ${op.code ?? ''}`.trimEnd());
        io.out(op.input === null ? '  (its input was erased by a scrub or an emptied trash)' : `  ${JSON.stringify(op.input)}`);
      }
      return 0;
    }
    if (action === 'forget' && target !== undefined && extra.length === 0) {
      forgetKeptOperation(db, { actor: 'user' }, { opId: target });
      io.out(`Deleted what the server kept of operation ${target}.`);
      return 0;
    }
    io.err(USAGE);
    return 2;
  } finally {
    db.close();
  }
}

function describeRestore(restore: Restore): string[] {
  const width = Math.max(...restore.devices.map((device) => device.name.length));
  const nameOf = (id: string | null): string => (id === null ? "the server's own" : `those of ${restore.devices.find((device) => device.id === id)?.name ?? id}`);
  return restore.devices.map((device) => {
    const taken = device.gave === 0 ? 'none were' : 'no more were';
    const gave = `gave ${device.gave} ${device.gave === 1 ? 'change' : 'changes'}`;
    const says = {
      awaited: 'has not connected yet: open Atlas on it',
      showing: 'is connected, or was, and its changes have not all been compared yet',
      ready: `${gave}, and holds more: it waits for the others`,
      giving: `${gave} so far, and holds more`,
      done: `${gave}, and has nothing more to give`,
      disagrees: `disagrees: its changes differ from ${nameOf(device.differs?.with ?? null)}${device.differs === null ? '' : ` from change ${device.differs.seq} on`}, so ${taken} taken; it keeps them`,
    }[device.state];
    return `  ${device.name.padEnd(width)}  ${says}`;
  });
}

/**
 * Every device whose token may work, once a restore is done. A device revoked
 * after the backup is active again when no named device had heard of it.
 */
function describeActive(db: AtlasDb): string[] {
  const devices = listDevices(db, { includeRevoked: false });
  const width = Math.max(0, ...devices.map((device) => device.name.length));
  return [
    'These devices can connect:',
    ...devices.map((device) => `  ${device.name.padEnd(width)}  added ${device.createdAt}, last seen ${device.lastSeenAt ?? 'never'}`),
    'Revoke any of them you do not hold: atlas device revoke <name>',
  ];
}

/**
 * After a backup was put in place: names the devices the server takes back
 * from what the backup lacks (docs/restore.md). It works with the server
 * running or stopped.
 */
function restoredCommand(args: string[], dbPath: string, timeZone: string | null, io: CliIo): number {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { status: { type: 'boolean' } } });
  if ((values.status === true) === positionals.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const db = openConfiguredDatabase(dbPath, timeZone);
  try {
    if (positionals.length > 0) openRestore(db, positionals);
    const restore = restoreStatus(db);
    const { phase, grewApart } = serverGate(db);
    if (phase === 'behind') {
      if (grewApart) {
        io.out('A device holds changes this server does not, and the server has made changes of its own since the backup, which other devices may hold. The two cannot be joined. The server takes no changes.');
        io.out('To get the lost changes back, stop the server, keep a copy of its database file, put the backup in place again, and run this before the server starts:');
        io.out('  atlas restored <device name>...');
        io.out('To go on without them, run it now and leave that device out.');
        return 0;
      }
      io.out('A device holds changes this server does not. The server takes no changes until you say which devices to take them from:');
      io.out('  atlas restored <device name>...');
      return 0;
    }
    if (restore === null) {
      io.out('No restore is under way. The server takes changes.');
      return 0;
    }
    if (phase === 'open') {
      io.out(`The restore finished ${restore.finishedAt ?? ''}. The server held changes up to ${restore.fromSeq} and got back those up to ${restore.toSeq ?? restore.fromSeq}. It takes changes again.`);
      for (const line of [...describeRestore(restore), ...describeActive(db)]) io.out(line);
      return 0;
    }
    io.out(`The server is being restored. It held changes up to ${restore.fromSeq} and holds them up to ${latestEventSeq(db)} now. It takes no new ones until these devices have given what they have, and takes nothing back until all of them have connected and their changes agree:`);
    for (const line of describeRestore(restore)) io.out(line);
    if (restore.devices.some((device) => device.state === 'disagrees')) {
      io.out('Nothing more is written while two of them disagree. To go on without a device, run the command again and leave it out.');
      io.out("If a device's changes differ from the server's own, they can only be taken by the backup: stop the server, put the backup in place again, and run the command before the server starts.");
    }
    return 0;
  } finally {
    db.close();
  }
}

/** Runs one command. Never calls `process.exit`, so tests can drive it. */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
): Promise<CliResult> {
  const [command, ...rest] = argv;
  try {
    if (command === 'serve' && rest.length === 0) {
      const config = loadConfig(env);
      const server = await serve(config);
      io.out(`Atlas is listening on ${server.url} (database ${config.dbPath}).`);
      if (!isLoopback(config.host)) {
        io.out('It is reachable from the network and speaks plain HTTP. Put a reverse proxy with TLS in front of it.');
      }
      return { server };
    }
    if (command === 'device') {
      const config = loadConfig(env);
      return { code: deviceCommand(rest, config.dbPath, config.timeZone, io) };
    }
    if (command === 'restored') {
      const config = loadConfig(env);
      return { code: restoredCommand(rest, config.dbPath, config.timeZone, io) };
    }
    if (command === 'kept') {
      const config = loadConfig(env);
      return { code: keptCommand(rest, config.dbPath, config.timeZone, io) };
    }
    if (command === 'help' || command === '--help' || command === '-h') {
      io.out(USAGE);
      return { code: 0 };
    }
    io.err(USAGE);
    return { code: 2 };
  } catch (error) {
    // A broken rule, a bad option, a port in use: say what it was and stop.
    io.err(error instanceof Error ? error.message : String(error));
    return { code: 1 };
  }
}
