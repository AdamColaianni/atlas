/**
 * The shell's journal for tests, behind the real seal. By default a stand-in
 * that keeps the file as lines and follows the rules of
 * `src-tauri/src/journal.rs`, which has tests of its own. With
 * `ATLAS_JOURNAL_BIN` set (`scripts/journal-check.sh`) it is that very code,
 * run as a program on a real file. A test can stop it before a write reaches
 * it, or before the answer comes back. Test support only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { JournalWrite } from './journal.ts';
import { seal, unseal } from './seal.ts';

type Question = { readonly ask: 'open'; readonly nonce: string } | ({ readonly ask: 'write'; readonly session: string; readonly n: number } & JournalWrite);

export class JournalFile {
  readonly key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  /** Which writes never reach the file, as when the app is killed just before; or reach it with no answer, as when it is killed just after. */
  lost: ((write: JournalWrite) => 'before' | 'after' | null) | null = null;
  /** The phone is full: every write fails. */
  full = false;
  /** How many damaged records it says there are. */
  damaged = 0;

  private lines: (readonly [string, string])[] = [];
  private readonly gone = new Set<string>();
  private session = '';
  private last = 0;
  private real: { readonly program: ChildProcess; readonly answers: AsyncIterator<string>; readonly folder: string } | null = null;

  constructor() {
    const program = process.env['ATLAS_JOURNAL_BIN'];
    if (program === undefined) return;
    const folder = mkdtempSync(join(tmpdir(), 'atlas-journal-'));
    const running = spawn(program, [folder, this.key], { stdio: ['pipe', 'pipe', 'inherit'] });
    running.unref();
    process.once('exit', () => {
      running.kill();
      rmSync(folder, { recursive: true, force: true });
    });
    this.real = { program: running, answers: createInterface({ input: running.stdout })[Symbol.asyncIterator](), folder };
  }

  /** Everything the file holds, removed entries that were not purged included. */
  text(): string {
    if (this.real === null) return this.lines.map(([, text]) => text).join('\n');
    const file = join(this.real.folder, 'journal.log');
    return existsSync(file) ? readFileSync(file, 'latin1') : '';
  }

  async ask(sealed: string): Promise<string> {
    let question: Question;
    try {
      question = (await unseal(this.key, 'atlas-journal-ask', sealed)) as Question;
    } catch {
      throw { code: 'refused', message: 'That is not for the page to ask.' };
    }
    const lost = question.ask === 'write' ? (this.lost?.(question) ?? null) : null;
    if (lost === 'before') return new Promise(() => undefined);
    if (question.ask === 'write' && this.full) return seal(this.key, 'atlas-journal-answer', { to: question.n, session: question.session, error: 'unwritable' });
    const told = this.real === null ? this.answer(question) : ((await unseal(this.key, 'atlas-journal-answer', await this.askReal(sealed))) as object);
    if (question.ask === 'write' && question.erased !== null) this.damaged = 0;
    const answer = await seal(this.key, 'atlas-journal-answer', this.damaged === 0 ? told : { ...told, damaged: this.damaged });
    return lost === 'after' ? new Promise(() => undefined) : answer;
  }

  private async askReal(sealed: string): Promise<string> {
    this.real!.program.stdin!.write(`${sealed}\n`);
    return String((await this.real!.answers.next()).value);
  }

  private answer(question: Question): object {
    if (question.ask === 'open') {
      this.session = crypto.randomUUID();
      this.last = 0;
      this.clean();
      return { to: question.nonce, session: this.session, entries: this.lines.map(([, text]) => text) };
    }
    const { session, n, put, remove, purge } = question;
    if (session !== this.session || n <= this.last) return { to: n, session, error: 'session' };
    this.last = n;
    const replaced = put.some(([id]) => this.lines.some(([known]) => known === id));
    for (const [id] of put) this.lines = this.lines.filter(([known]) => known !== id);
    this.lines.push(...put);
    for (const id of remove) this.gone.add(id);
    if (purge || replaced || this.lines.every(([id]) => this.gone.has(id))) this.clean();
    return { to: n, session, clean: this.gone.size === 0 };
  }

  private clean(): void {
    this.lines = this.lines.filter(([id]) => !this.gone.has(id));
    this.gone.clear();
  }
}
