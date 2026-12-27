/**
 * Commands and their keyboard shortcuts.
 *
 * A command is a named action (`item.trash`). `SHORTCUTS` is the one table
 * that says which keys run which command. A view registers what a command does while
 * it is on screen; the registry finds the command for a key press and runs
 * the handler that comes first (`HandlerRank`), and of those the one
 * registered last, which is the innermost (a dialog over a list). The same registry lists every command with its keys, for the
 * shortcut list (`?`) and the command list (`:`). A command with no keys is
 * reached from the command list only.
 *
 * No shortcut fires while the user is typing in a field. The exceptions
 * are marked in the table (`whileTyping`): Escape, which closes what is
 * open; the capture dialog's keys that need Ctrl or Cmd held; and Enter and
 * Shift+Enter in capture, which fire from a single-line field only (in a
 * multi-line field they are a new line). Enter or Space on a button or a
 * link is left to the button or the link. While text is being composed (an
 * IME), no key runs anything.
 *
 * A sequence (`g n`, `g g`, `d d`, `z a`) either completes or runs nothing:
 * after `g`, a key that finishes no sequence a view handles is dropped,
 * never run as its own shortcut. `g g` (first row) shares its first key with
 * the go-to sequences and is told apart by its second. A key held down
 * repeats only the commands marked `repeats`, which move the cursor or the
 * view and change no data.
 *
 * Commands have scopes. A modal overlay closes the page's scope by itself
 * (`useOverlay` with `modal`): while it is open no command registered on the
 * page runs. A dialog that has commands of its own wraps its content in
 * `CommandScope`, and then only those run. That is why the Capture group may
 * reuse Enter.
 */

export type CommandId =
  // Anywhere
  | 'capture.open'
  | 'search.open'
  | 'search.next'
  | 'search.previous'
  | 'overlay.close'
  | 'undo'
  | 'commands.show'
  | 'shortcuts.show'
  // Going to a screen
  | 'go.next'
  | 'go.timeline'
  | 'go.inbox'
  | 'go.lists'
  | 'go.types'
  | 'go.areas'
  | 'go.tree'
  | 'go.changes'
  | 'go.periods'
  | 'go.people'
  | 'go.trash'
  | 'go.settings'
  // In a list of rows
  | 'list.next'
  | 'list.previous'
  | 'list.first'
  | 'list.last'
  | 'list.extendNext'
  | 'list.extendPrevious'
  | 'list.toggle'
  | 'list.selectRange'
  | 'list.selectAll'
  | 'list.clear'
  | 'list.reorder'
  | 'list.open'
  // On the selected row or rows
  | 'item.toggleDone'
  | 'item.changeType'
  | 'item.again'
  | 'item.rename'
  | 'item.before'
  | 'item.schedule'
  | 'item.doNext'
  | 'item.move'
  | 'item.archive'
  | 'item.trash'
  | 'item.promote'
  | 'item.demote'
  | 'item.moveUp'
  | 'item.moveDown'
  // A fold: a settings section, the archived rows
  | 'fold.toggle'
  // In the tree's columns
  | 'tree.left'
  | 'tree.right'
  // On the timeline
  | 'timeline.earlier'
  | 'timeline.later'
  | 'timeline.today'
  | 'timeline.fullScreen'
  // In the capture dialog
  | 'capture.same'
  | 'capture.nextMatch'
  | 'capture.previousMatch'
  | 'capture.place'
  | 'capture.later'
  | 'capture.close';

export type CommandGroup = 'Anywhere' | 'Go to' | 'Rows' | 'Selected item' | 'Tree' | 'Timeline' | 'Capture';

export interface ShortcutDefinition {
  readonly command: CommandId;
  /**
   * The keys, one entry per way to press it. `Mod` is Ctrl, or Cmd on a
   * Mac. A space separates the presses of a sequence: `g n` is g, then n.
   * A capital letter is that letter with Shift (`G`, `J`); the space bar is
   * written `Space`. Empty: the command has no key and is run from the
   * command list.
   */
  readonly keys: readonly string[];
  readonly label: string;
  readonly group: CommandGroup;
  /**
   * Fires even while typing in a field. `true`: from any field (Escape, and
   * the capture dialog's keys that need Ctrl or Cmd held). `'single-line'`:
   * from a single-line field only, for Enter and Shift+Enter, which in a
   * multi-line field are a new line. A key that types a character never
   * runs a command from a field.
   */
  readonly whileTyping?: true | 'single-line';
  /**
   * Runs again while the key is held down. Only for commands that move the
   * cursor or the view: a held key never runs a command that changes data.
   */
  readonly repeats?: true;
}

/**
 * Every shortcut, in one table. The arrow keys
 * stand beside `j` `k` `h` `l` so the rows can be worked without knowing
 * them.
 */
export const SHORTCUTS: readonly ShortcutDefinition[] = [
  { command: 'capture.open', keys: ['c'], label: 'Capture a thought', group: 'Anywhere' },
  { command: 'search.open', keys: ['/'], label: 'Search', group: 'Anywhere' },
  { command: 'search.next', keys: ['n'], label: 'Next search result', group: 'Anywhere', repeats: true },
  { command: 'search.previous', keys: ['N'], label: 'Previous search result', group: 'Anywhere', repeats: true },
  { command: 'undo', keys: ['u'], label: 'Undo the last change', group: 'Anywhere' },
  { command: 'commands.show', keys: [':'], label: 'Show every command', group: 'Anywhere' },
  { command: 'shortcuts.show', keys: ['?'], label: 'Show keyboard shortcuts', group: 'Anywhere' },
  { command: 'overlay.close', keys: ['Escape'], label: 'Close the top panel or dialog, or leave the field', group: 'Anywhere', whileTyping: true },

  { command: 'go.next', keys: ['g n'], label: 'Go to Do next', group: 'Go to' },
  { command: 'go.timeline', keys: ['g t'], label: 'Go to Timeline', group: 'Go to' },
  { command: 'go.inbox', keys: ['g i'], label: 'Go to Inbox', group: 'Go to' },
  { command: 'go.lists', keys: ['g l'], label: 'Go to Lists', group: 'Go to' },
  { command: 'go.areas', keys: ['g a'], label: 'Go to All areas', group: 'Go to' },
  { command: 'go.types', keys: ['g y'], label: 'Go to By type', group: 'Go to' },
  { command: 'go.tree', keys: ['g r'], label: 'Go to Tree', group: 'Go to' },
  { command: 'go.changes', keys: ['g c'], label: 'Go to What changed', group: 'Go to' },
  { command: 'go.periods', keys: ['g p'], label: 'Go to Periods', group: 'Go to' },
  { command: 'go.people', keys: ['g w'], label: 'Go to People (open work with someone)', group: 'Go to' },
  { command: 'go.trash', keys: ['g x'], label: 'Go to Trash', group: 'Go to' },
  { command: 'go.settings', keys: ['g s'], label: 'Go to Settings', group: 'Go to' },

  { command: 'list.next', keys: ['j', 'ArrowDown'], label: 'Down a row', group: 'Rows', repeats: true },
  { command: 'list.previous', keys: ['k', 'ArrowUp'], label: 'Up a row', group: 'Rows', repeats: true },
  { command: 'list.first', keys: ['g g'], label: 'First row', group: 'Rows' },
  { command: 'list.last', keys: ['G'], label: 'Last row', group: 'Rows' },
  { command: 'list.open', keys: ['Enter', 'o'], label: 'Open the row', group: 'Rows' },
  { command: 'list.toggle', keys: ['v'], label: 'Select or unselect the row', group: 'Rows' },
  { command: 'list.selectRange', keys: ['V'], label: 'Select from the last selected row to this one', group: 'Rows' },
  { command: 'list.extendNext', keys: [], label: 'Extend the selection down', group: 'Rows', repeats: true },
  { command: 'list.extendPrevious', keys: [], label: 'Extend the selection up', group: 'Rows', repeats: true },
  { command: 'list.selectAll', keys: [], label: 'Select every row', group: 'Rows' },
  { command: 'list.reorder', keys: ['R'], label: 'Start or finish reordering', group: 'Rows' },
  { command: 'list.clear', keys: [], label: 'Clear the selection', group: 'Rows' },
  { command: 'fold.toggle', keys: ['z a'], label: 'Open or close a fold (settings, archived rows)', group: 'Rows' },

  { command: 'item.toggleDone', keys: ['Space'], label: 'Mark done, or reopen', group: 'Selected item' },
  { command: 'item.before', keys: ['b'], label: 'Before an item’s date…', group: 'Selected item' },
  { command: 'item.schedule', keys: ['s'], label: 'Schedule', group: 'Selected item' },
  { command: 'item.changeType', keys: ['t'], label: 'Change type', group: 'Selected item' },
  { command: 'item.again', keys: ['a'], label: 'Do it again', group: 'Selected item' },
  { command: 'item.rename', keys: ['r'], label: 'Rename', group: 'Selected item' },
  { command: 'item.move', keys: ['m'], label: 'Move to another place', group: 'Selected item' },
  { command: 'item.moveDown', keys: ['J'], label: 'Move the row down in its order', group: 'Selected item' },
  { command: 'item.moveUp', keys: ['K'], label: 'Move the row up in its order', group: 'Selected item' },
  { command: 'item.promote', keys: ['>'], label: 'Make the item a topic', group: 'Selected item' },
  { command: 'item.demote', keys: ['<'], label: 'Make the topic an item', group: 'Selected item' },
  { command: 'item.trash', keys: ['d d'], label: 'Delete to the trash', group: 'Selected item' },
  { command: 'item.archive', keys: [], label: 'Archive', group: 'Selected item' },
  { command: 'item.doNext', keys: ['D'], label: 'Add to or remove from Do next', group: 'Selected item' },

  { command: 'tree.left', keys: ['h', 'ArrowLeft'], label: 'Tree column to the left', group: 'Tree', repeats: true },
  { command: 'tree.right', keys: ['l', 'ArrowRight'], label: 'Tree column to the right', group: 'Tree', repeats: true },

  { command: 'timeline.earlier', keys: [], label: 'Show earlier', group: 'Timeline', repeats: true },
  { command: 'timeline.later', keys: [], label: 'Show later', group: 'Timeline', repeats: true },
  { command: 'timeline.today', keys: [], label: 'Back to today', group: 'Timeline' },
  { command: 'timeline.fullScreen', keys: ['f', 'F'], label: 'Full screen on or off', group: 'Timeline' },

  { command: 'capture.same', keys: ['Enter'], label: 'Same or put in the highlighted area or topic', group: 'Capture', whileTyping: 'single-line' },
  { command: 'capture.nextMatch', keys: ['Mod+j'], label: 'Highlight the next match', group: 'Capture', whileTyping: true, repeats: true },
  { command: 'capture.previousMatch', keys: ['Mod+k'], label: 'Highlight the match before', group: 'Capture', whileTyping: true, repeats: true },
  { command: 'capture.place', keys: ['Shift+Enter'], label: 'Place as new', group: 'Capture', whileTyping: 'single-line' },
  { command: 'capture.later', keys: ['Mod+Enter'], label: 'Decide later (send to the Inbox)', group: 'Capture', whileTyping: true },
  { command: 'capture.close', keys: ['Escape'], label: 'Close and keep what was typed', group: 'Capture', whileTyping: true },
];

// ----------------------------------------------------------------- keys

/** The part of a keyboard event the registry reads. */
export interface KeyPress {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly target?: unknown;
}

/**
 * One key press as the table writes it: `Mod+`, `Alt+`, `Shift+`, then the
 * key. Shift is written for named keys and letters (`Shift+ArrowUp`,
 * `Shift+j`); for a character that already needs Shift (`?`, `>`), the
 * character alone says it, so `Shift+>` and `>` are the same press.
 */
export function describePress(press: KeyPress): string {
  const { key } = press;
  const named = key.length > 1;
  const letter = key.length === 1 && key.toLowerCase() !== key.toUpperCase();
  const base = letter ? key.toLowerCase() : key;
  const shift = press.shiftKey === true && (named || letter || key === ' ');
  return `${press.ctrlKey === true || press.metaKey === true ? 'Mod+' : ''}${press.altKey === true ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${base}`;
}

/** A table entry in the same form `describePress` gives. */
function normalise(step: string): string {
  const parts = step === '+' ? ['+'] : step.split('+').map((part) => (part === '' ? '+' : part));
  const last = parts[parts.length - 1] ?? '';
  // The space bar is written out in the table, since a space there separates the presses of a sequence.
  const key = last === 'Space' ? ' ' : last;
  const has = (modifier: string): boolean => parts.slice(0, -1).includes(modifier);
  const named = key.length > 1;
  const letter = key.length === 1 && key.toLowerCase() !== key.toUpperCase();
  // `Shift+K` and `Shift+k` are one press; `Shift+>` is `>`.
  const shift = (has('Shift') || (letter && key !== key.toLowerCase())) && (named || letter || key === ' ');
  return `${has('Mod') ? 'Mod+' : ''}${has('Alt') ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${letter ? key.toLowerCase() : key}`;
}

interface TargetLike {
  readonly tagName?: unknown;
  readonly isContentEditable?: unknown;
  getAttribute?(name: string): string | null;
}

function targetOf(press: Pick<KeyPress, 'target'>): (TargetLike & { tagName: string }) | null {
  const target = press.target as TargetLike | null | undefined;
  if (target === null || target === undefined || typeof target.tagName !== 'string') return null;
  return target as TargetLike & { tagName: string };
}

/** Input types that take no text: a key pressed on one is not typing. */
const NOT_TEXT_INPUTS = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'];
/** ARIA roles of things text is typed into, whatever element carries them. */
const TEXT_ROLES = ['textbox', 'searchbox', 'combobox', 'spinbutton'];

/** What kind of text field the press came from, or null when it came from none. */
export function fieldKind(press: Pick<KeyPress, 'target'>): 'single-line' | 'multi-line' | 'choice' | null {
  const target = targetOf(press);
  if (target === null) return null;
  const tag = target.tagName.toUpperCase();
  const attribute = (name: string): string | null => target.getAttribute?.(name) ?? null;
  if (tag === 'TEXTAREA') return 'multi-line';
  if (tag === 'SELECT') return 'choice';
  if (tag === 'INPUT') {
    // A checkbox or a button takes no text, so shortcuts still work on it.
    return NOT_TEXT_INPUTS.includes((attribute('type') ?? 'text').toLowerCase()) ? null : 'single-line';
  }
  const role = (attribute('role') ?? '').toLowerCase();
  if (TEXT_ROLES.includes(role)) return attribute('aria-multiline') === 'true' ? 'multi-line' : 'single-line';
  const editable = attribute('contenteditable');
  if (target.isContentEditable === true || (editable !== null && editable.toLowerCase() !== 'false')) return 'multi-line';
  return null;
}

/** Enter or Space on something that Enter or Space already works: a button, a link, a summary, a checkbox. */
export function isActivation(press: KeyPress): boolean {
  if (press.key !== 'Enter' && press.key !== ' ') return false;
  if (press.ctrlKey === true || press.metaKey === true || press.altKey === true) return false;
  const target = targetOf(press);
  if (target === null) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  // An input that takes no text (a checkbox, a button) is worked by Enter and Space; a text field is typing, below.
  if (tag === 'INPUT') return fieldKind(press) === null;
  const role = target.getAttribute?.('role');
  return role === 'button' || role === 'link' || role === 'menuitem' || role === 'option' || role === 'checkbox';
}

/** Text is being composed (an IME): the key belongs to the composition. */
export function isComposing(press: Pick<KeyPress, 'isComposing' | 'key'>): boolean {
  return press.isComposing === true || press.key === 'Process';
}

/** Whether the user is typing: the event came from a field, or from text being composed. */
export function isTyping(press: KeyPress): boolean {
  return isComposing(press) || fieldKind(press) !== null;
}

// ------------------------------------------------------------- registry

/**
 * Whose turn a key is when several could take it. `focused`: what holds the
 * focus (a row, the panel). `page`: the screen as a whole. `open`: a thing
 * that is open, with the focus somewhere else.
 */
export type HandlerRank = 'focused' | 'page' | 'open';
const RANKS: readonly HandlerRank[] = ['focused', 'page', 'open'];

export interface CommandHandler {
  /** Runs the command. Return false to say "not handled", and let an outer handler have it. */
  run(press: KeyPress | null): boolean | void;
  /** Left out, the command is available. */
  enabled?(): boolean;
  /** Left out, it is the page's. Asked at the press. */
  rank?(): HandlerRank;
}

export interface CommandInfo {
  readonly command: CommandId;
  readonly label: string;
  readonly group: CommandGroup;
  readonly keys: readonly string[];
  /** A view on screen can run it now. */
  readonly available: boolean;
}

/** How long the second key of a sequence may take. */
export const SEQUENCE_MS = 1200;

export type KeyResult = 'handled' | 'pending' | 'ignored';

/** The scope of the page itself, when no dialog has opened one. */
export const ROOT_SCOPE = 0;

interface Registered {
  readonly handler: CommandHandler;
  readonly scope: number;
}

export class CommandRegistry {
  private readonly handlers = new Map<CommandId, Registered[]>();
  /** Open scopes, the newest last. */
  private readonly scopes: number[] = [];
  private nextScope = 1;
  private readonly table: readonly ShortcutDefinition[];
  /** Normalised key (or sequence) to the commands it runs, in table order. */
  private readonly byKeys = new Map<string, ShortcutDefinition[]>();
  private readonly prefixes = new Set<string>();
  private pending: { readonly first: string; readonly at: number } | null = null;
  private readonly now: () => number;

  constructor(table: readonly ShortcutDefinition[] = SHORTCUTS, now: () => number = () => Date.now()) {
    this.table = table;
    this.now = now;
    for (const definition of table) {
      for (const keys of definition.keys) {
        const steps = keys.split(' ').map(normalise);
        const joined = steps.join(' ');
        this.byKeys.set(joined, [...(this.byKeys.get(joined) ?? []), definition]);
        if (steps.length > 1 && steps[0] !== undefined) this.prefixes.add(steps[0]);
      }
    }
  }

  /** A new scope's number, for `openScope` and `register`. */
  newScope(): number {
    return this.nextScope++;
  }

  /** Makes a scope the one whose commands run, until the returned function is called. */
  openScope(scope: number): () => void {
    this.scopes.push(scope);
    return () => {
      const index = this.scopes.lastIndexOf(scope);
      if (index !== -1) this.scopes.splice(index, 1);
    };
  }

  /** The scope whose commands run now. */
  get activeScope(): number {
    return this.scopes[this.scopes.length - 1] ?? ROOT_SCOPE;
  }

  /** Says what a command does while a view is on screen. Returns a function that takes it back. */
  register(command: CommandId, handler: CommandHandler, scope: number = ROOT_SCOPE): () => void {
    const entry: Registered = { handler, scope };
    this.handlers.set(command, [...(this.handlers.get(command) ?? []), entry]);
    return () => {
      const rest = (this.handlers.get(command) ?? []).filter((one) => one !== entry);
      if (rest.length === 0) this.handlers.delete(command);
      else this.handlers.set(command, rest);
    };
  }

  /** Whether a view can run the command now. */
  isAvailable(command: CommandId): boolean {
    const scope = this.activeScope;
    return (this.handlers.get(command) ?? []).some((entry) => entry.scope === scope && entry.handler.enabled?.() !== false);
  }

  /** Runs a command by name, as a menu or a palette does. Returns whether a handler took it. */
  run(command: CommandId, press: KeyPress | null = null): boolean {
    const scope = this.activeScope;
    const able = (this.handlers.get(command) ?? []).filter((entry) => entry.scope === scope && entry.handler.enabled?.() !== false);
    const rankOf = ({ handler }: Registered): number => RANKS.indexOf(handler.rank?.() ?? 'page');
    // Of one rank, the handler registered last is the innermost view. The sort keeps their order.
    return able
      .reverse()
      .map((entry) => ({ entry, rank: rankOf(entry) }))
      .sort((a, b) => a.rank - b.rank)
      .some(({ entry }) => entry.handler.run(press) !== false);
  }

  /**
   * Handles one key press. `handled`: a command ran, and the caller should
   * prevent the browser's default. `pending`: the press began a sequence.
   */
  handleKey(press: KeyPress): KeyResult {
    if (press.key === 'Shift' || press.key === 'Control' || press.key === 'Alt' || press.key === 'Meta') return 'ignored';
    // A key pressed while text is being composed is the composition's: Escape there cancels the composition, nothing else.
    if (isComposing(press)) return 'ignored';
    if (isActivation(press)) return 'ignored';
    const field = fieldKind(press);
    const typing = field !== null;
    const step = describePress(press);
    const started = this.pending;
    this.pending = null;
    if (started !== null && this.now() - started.at <= SEQUENCE_MS && !typing) {
      // The second key of a sequence: it completes the sequence, or runs nothing at all.
      if (press.repeat === true) return 'ignored';
      return this.runFirst(`${started.first} ${step}`, press, field) ? 'handled' : 'ignored';
    }
    if (this.runFirst(step, press, field)) return 'handled';
    if (!typing && press.repeat !== true && this.prefixes.has(step)) {
      this.pending = { first: step, at: this.now() };
      return 'pending';
    }
    return 'ignored';
  }

  /** Every command with its keys and whether it can run now, in table order. */
  list(): CommandInfo[] {
    return this.table.map((definition) => ({
      command: definition.command,
      label: definition.label,
      group: definition.group,
      keys: definition.keys,
      available: this.isAvailable(definition.command),
    }));
  }

  private runFirst(keys: string, press: KeyPress, field: ReturnType<typeof fieldKind>): boolean {
    for (const definition of this.byKeys.get(keys) ?? []) {
      if (field !== null && definition.whileTyping !== true && !(definition.whileTyping === 'single-line' && field === 'single-line')) continue;
      if (press.repeat === true && definition.repeats !== true) continue;
      if (this.run(definition.command, press)) return true;
    }
    return false;
  }
}
