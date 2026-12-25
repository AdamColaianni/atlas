/**
 * The sidecar as a program, with everything it touches of the process passed
 * in, so a test can run it without a process of its own. `main.ts` passes
 * the real ones.
 *
 * What the shell and the sidecar say to each other:
 *
 * - The sidecar's first line on stdout is
 *   `{"url":"ws://127.0.0.1:<port>","secret":"…"}` once it is listening, or
 *   `{"error":{"code":"…","message":"…"}}` when it cannot start (and then
 *   it exits with 1). The secret goes to the shell this way and no other: it
 *   is in no argument, no environment variable, and no file.
 * - After that line it writes only what it asks of the shell, one a line,
 *   and the shell answers each on the sidecar's stdin:
 *   `{"answer":<n>,"yes":true|false}`. These two pipes are the shell's
 *   alone. The page reaches the sidecar only over its socket, so nothing the
 *   page sends can be an answer, and it cannot keep a question from being
 *   asked.
 *   - `{"ask":"server","id":<n>,"next":"<address>","current":"<address>"|null}`
 *     before the server address changes: the shell shows a box of its own.
 *     One is open at a time; no answer within `ANSWER_MS` is a no.
 *   - `{"ask":"copy","id":<n>,"text":"<the agent tools' local secret>"}`
 *     when the person presses "Copy local secret": the shell puts the text
 *     on the clipboard and says yes. No answer within `COPY_MS` is a no.
 * - The shell keeps the sidecar's stdin open. When stdin closes, the shell
 *   is gone, however it went, and the sidecar closes the copy and exits.
 *   SIGTERM, SIGINT, and SIGHUP do the same.
 * - With `ATLAS_DEBUG=1` the sidecar says what it is doing on stderr.
 *   Without it, stderr is for errors only. Neither ever holds the page's
 *   secret, the agent tools' secret, or the device token.
 */
import { CopyInUseError, dataDirectory } from './copy.ts';
import { startSidecar, type RunningSidecar, type ServerQuestion, type SidecarOptions } from './sidecar.ts';

/** How long the shell has to answer a question. Its box gives up first, after two minutes. */
export const ANSWER_MS = 130_000;
/** How long the shell has to put the local secret on the clipboard. It takes a moment. */
export const COPY_MS = 5_000;
/** The longest line read from the shell. An answer is a few dozen bytes. */
const ANSWER_LINE_BYTES = 256;

/** The oldest Node the sidecar runs on. */
export const MINIMUM_NODE = 24;

export interface Surroundings {
  readonly env: NodeJS.ProcessEnv;
  /** `process.versions.node` */
  readonly nodeVersion: string;
  /** The part of stdin used: the shell's answers arrive on it, a line each, and its end is the signal to stop. */
  readonly stdin: {
    resume(): unknown;
    once(event: 'end' | 'close' | 'error', listener: () => void): unknown;
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  };
  /** Writes one line to stdout. */
  readonly say: (line: string) => void;
  /** Writes one line to stderr. */
  readonly complain: (line: string) => void;
  readonly onSignal: (signal: 'SIGTERM' | 'SIGINT' | 'SIGHUP', listener: () => void) => void;
  readonly exit: (code: number) => void;
  /** How long an answer may take, for a test that cannot wait two minutes. Default `ANSWER_MS`. */
  readonly answerMs?: number;
  /** For a test: how the agent tools are hosted (`SidecarOptions.agentTools`). */
  readonly agentTools?: SidecarOptions['agentTools'];
}

export async function run(around: Surroundings): Promise<RunningSidecar | null> {
  const fail = (code: string, message: string): null => {
    around.say(JSON.stringify({ error: { code, message } }));
    around.exit(1);
    return null;
  };

  const major = Number(around.nodeVersion.split('.')[0]);
  if (!(major >= MINIMUM_NODE)) {
    return fail('node_too_old', `Atlas needs Node.js ${MINIMUM_NODE} or newer. The \`node\` on this machine is ${around.nodeVersion}.`);
  }

  // What is asked of the shell and not answered yet, at most one of each kind: what to do with the answer, by number.
  const open = new Map<number, { readonly kind: string; readonly settle: (yes: boolean) => void }>();
  let asked = 0;
  const ask = (kind: string, what: Record<string, unknown>, ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if ([...open.values()].some((one) => one.kind === kind)) return resolve(false);
      const id = ++asked;
      const late = setTimeout(() => settle(false), ms);
      const settle = (yes: boolean): void => {
        if (!open.delete(id)) return;
        clearTimeout(late);
        resolve(yes);
      };
      open.set(id, { kind, settle });
      around.say(JSON.stringify({ ask: kind, id, ...what }));
    });
  const confirmServer = (question: ServerQuestion): Promise<boolean> =>
    ask('server', { next: question.next, current: question.current }, around.answerMs ?? ANSWER_MS);
  const copySecret = (text: string): Promise<boolean> => ask('copy', { text }, around.answerMs ?? COPY_MS);
  let unread = '';
  around.stdin.on('data', (chunk) => {
    unread += String(chunk);
    for (let end = unread.indexOf('\n'); end !== -1; end = unread.indexOf('\n')) {
      const line = unread.slice(0, end);
      unread = unread.slice(end + 1);
      if (line.length > ANSWER_LINE_BYTES) continue;
      let said: { answer?: unknown; yes?: unknown } | null = null;
      try {
        said = JSON.parse(line) as { answer?: unknown; yes?: unknown } | null;
      } catch {
        continue;
      }
      // Only the answer to a question that is open counts, and only a plain true is a yes.
      if (said !== null && typeof said === 'object' && typeof said.answer === 'number') open.get(said.answer)?.settle(said.yes === true);
    }
    // What is left is the start of a line. One that long is no answer.
    if (unread.length > ANSWER_LINE_BYTES) unread = '';
  });

  const debugging = around.env['ATLAS_DEBUG'] === '1';
  let sidecar: RunningSidecar;
  try {
    sidecar = await startSidecar({
      dataDir: dataDirectory(around.env),
      env: around.env,
      confirmServer,
      copySecret,
      ...(around.agentTools !== undefined ? { agentTools: around.agentTools } : {}),
      complain: (line: string) => around.complain(line.startsWith('atlas sidecar: ') ? line : `atlas sidecar: ${line}`),
      ...(debugging ? { debug: (line: string) => around.complain(`atlas sidecar: ${line}`) } : {}),
    });
  } catch (error) {
    if (error instanceof CopyInUseError) return fail(error.code, error.message);
    around.complain(`atlas sidecar: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return fail('cannot_open', `Atlas could not open its data in ${dataDirectory(around.env)}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    // Stopping first, so a question still open is answered no into a sidecar that saves nothing more.
    const stopped = sidecar.stop();
    for (const one of [...open.values()]) one.settle(false);
    void stopped.then(
      () => around.exit(0),
      (error: unknown) => {
        around.complain(`atlas sidecar: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        around.exit(1);
      },
    );
  };
  around.stdin.once('end', stop);
  around.stdin.once('close', stop);
  around.stdin.once('error', stop);
  around.stdin.resume();
  around.onSignal('SIGTERM', stop);
  around.onSignal('SIGINT', stop);
  around.onSignal('SIGHUP', stop);

  around.say(JSON.stringify({ url: sidecar.url, secret: sidecar.secret }));
  return sidecar;
}
