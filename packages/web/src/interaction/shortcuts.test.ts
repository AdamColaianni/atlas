import { describe, expect, it } from 'vitest';
import { CommandRegistry, SEQUENCE_MS, SHORTCUTS, describePress, fieldKind, isTyping, type CommandId, type KeyPress } from './shortcuts.js';

const field = (tagName: string, type?: string): KeyPress['target'] => ({ tagName, getAttribute: (name: string) => (name === 'type' ? (type ?? null) : null) });
const body = field('BODY');

function registry(): { commands: CommandRegistry; ran: CommandId[]; clock: { now: number } } {
  const clock = { now: 1000 };
  const commands = new CommandRegistry(SHORTCUTS, () => clock.now);
  const ran: CommandId[] = [];
  for (const { command } of SHORTCUTS) commands.register(command, { run: () => void ran.push(command) });
  return { commands, ran, clock };
}

describe('the shortcut table', () => {
  it('has every command once', () => {
    const names: string[] = SHORTCUTS.map((entry) => entry.command);
    // These did nothing: no screen ever handled them.
    for (const gone of ['item.add', 'item.moveToPreviousParent', 'item.moveToNextParent', 'timeline.shiftEarlier', 'timeline.shiftLater']) expect(names).not.toContain(gone);
    expect(new Set(names).size).toBe(names.length);
  });

  it('gives no key to two commands, apart from the capture dialog, which has its own scope', () => {
    const seen = new Map<string, string>();
    for (const entry of SHORTCUTS.filter((one) => one.group !== 'Capture')) {
      for (const keys of entry.keys) {
        const key = keys.split(' ').map((step) => describePress(pressOf(step))).join(' ');
        expect(seen.get(key), `${key}: ${seen.get(key)} and ${entry.command}`).toBeUndefined();
        seen.set(key, entry.command);
      }
    }
  });

  it('uses no single key that is also the start of a sequence', () => {
    const firsts = new Set(SHORTCUTS.flatMap((entry) => entry.keys.filter((keys) => keys.includes(' ') && keys !== ' ').map((keys) => keys.split(' ')[0])));
    for (const entry of SHORTCUTS) for (const keys of entry.keys) expect(firsts.has(keys), keys).toBe(false);
  });

  it('lets a key that types a character run nothing from a field', () => {
    for (const entry of SHORTCUTS.filter((one) => one.whileTyping === true)) {
      for (const keys of entry.keys) expect(keys === 'Escape' || keys.startsWith('Mod+'), `${entry.command}: ${keys}`).toBe(true);
    }
    // Enter and Shift+Enter type a new line in a longer field, so they answer capture from a one-line field only.
    for (const entry of SHORTCUTS.filter((one) => one.whileTyping === 'single-line')) {
      for (const keys of entry.keys) expect(keys.endsWith('Enter'), `${entry.command}: ${keys}`).toBe(true);
    }
  });

  it('holds these keys', () => {
    const keysOf = (command: CommandId): readonly string[] => SHORTCUTS.find((entry) => entry.command === command)?.keys ?? [];
    const expected: readonly (readonly [CommandId, string])[] = [
      ['capture.open', 'c'],
      ['search.open', '/'],
      ['search.next', 'n'],
      ['search.previous', 'N'],
      ['list.next', 'j'],
      ['list.previous', 'k'],
      ['tree.left', 'h'],
      ['tree.right', 'l'],
      ['list.first', 'g g'],
      ['list.last', 'G'],
      ['list.open', 'Enter'],
      ['list.open', 'o'],
      ['go.next', 'g n'],
      ['go.timeline', 'g t'],
      ['go.inbox', 'g i'],
      ['go.lists', 'g l'],
      ['go.areas', 'g a'],
      ['list.toggle', 'v'],
      ['list.selectRange', 'V'],
      ['item.trash', 'd d'],
      ['undo', 'u'],
      ['item.rename', 'r'],
      ['item.move', 'm'],
      ['item.moveDown', 'J'],
      ['item.moveUp', 'K'],
      ['item.promote', '>'],
      ['item.demote', '<'],
      ['fold.toggle', 'z a'],
      ['timeline.fullScreen', 'f'],
      ['timeline.fullScreen', 'F'],
      ['item.toggleDone', 'Space'],
      ['item.schedule', 's'],
      ['item.before', 'b'],
      ['item.changeType', 't'],
      ['item.again', 'a'],
      ['item.doNext', 'D'],
      ['list.reorder', 'R'],
      ['commands.show', ':'],
      ['shortcuts.show', '?'],
      ['overlay.close', 'Escape'],
      ['capture.same', 'Enter'],
      ['capture.nextMatch', 'Mod+j'],
      ['capture.previousMatch', 'Mod+k'],
      ['capture.place', 'Shift+Enter'],
      ['capture.later', 'Mod+Enter'],
      ['capture.close', 'Escape'],
    ];
    for (const [command, keys] of expected) expect(keysOf(command), command).toContain(keys);
    // Every screen in the navigation can be reached with `g` and a letter, each letter once.
    const go = SHORTCUTS.filter((entry) => entry.group === 'Go to');
    expect(go.every((entry) => entry.keys.length === 1 && /^g [a-z]$/.test(entry.keys[0] ?? ''))).toBe(true);
    // Nothing else has a key, apart from the arrows beside j, k, h, and l.
    const extra = SHORTCUTS.flatMap((entry) => entry.keys.map((keys) => [entry.command, keys] as const)).filter(
      ([command, keys]) => !expected.some(([c, k]) => c === command && k === keys) && !command.startsWith('go.'),
    );
    expect(extra).toEqual([
      ['list.next', 'ArrowDown'],
      ['list.previous', 'ArrowUp'],
      ['tree.left', 'ArrowLeft'],
      ['tree.right', 'ArrowRight'],
    ]);
  });
});

/** A table entry's step as the key press that makes it. */
function pressOf(step: string): KeyPress {
  const parts = step === '+' ? ['+'] : step.split('+');
  const last = parts[parts.length - 1] ?? '';
  const key = last === 'Space' ? ' ' : last;
  // A capital letter in the table is the letter with Shift.
  const capital = key.length === 1 && key !== key.toLowerCase();
  return { key, ctrlKey: parts.includes('Mod'), altKey: parts.includes('Alt'), shiftKey: parts.includes('Shift') || capital, target: body };
}

describe('key presses', () => {
  it('are described the way the table writes them', () => {
    expect(describePress({ key: 'c' })).toBe('c');
    expect(describePress({ key: 'J', shiftKey: true })).toBe('Shift+j');
    expect(describePress({ key: '?', shiftKey: true })).toBe('?');
    expect(describePress({ key: 'z', metaKey: true })).toBe('Mod+z');
    expect(describePress({ key: ' ' })).toBe(' ');
    expect(describePress({ key: 'Enter', shiftKey: true })).toBe('Shift+Enter');
    expect(describePress({ key: 'ArrowUp', altKey: true, shiftKey: true })).toBe('Alt+Shift+ArrowUp');
  });

  it('count as typing in a field, an editable element, or during composition', () => {
    expect(isTyping({ key: 'c', target: field('INPUT') })).toBe(true);
    expect(isTyping({ key: 'c', target: field('INPUT', 'search') })).toBe(true);
    expect(isTyping({ key: 'c', target: field('TEXTAREA') })).toBe(true);
    expect(isTyping({ key: 'c', target: field('SELECT') })).toBe(true);
    expect(isTyping({ key: 'c', target: { tagName: 'DIV', isContentEditable: true } })).toBe(true);
    expect(isTyping({ key: 'c', target: body, isComposing: true })).toBe(true);
    expect(isTyping({ key: 'c', target: field('INPUT', 'checkbox') })).toBe(false);
    expect(isTyping({ key: 'c', target: body })).toBe(false);
  });
});

describe('the registry', () => {
  it('runs the command a key belongs to', () => {
    const { commands, ran } = registry();
    expect(commands.handleKey({ key: 'c', target: body })).toBe('handled');
    expect(commands.handleKey({ key: '/', target: body })).toBe('handled');
    expect(commands.handleKey({ key: 'u', target: body })).toBe('handled');
    expect(commands.handleKey({ key: ' ', target: body })).toBe('handled');
    expect(commands.handleKey({ key: 'J', shiftKey: true, target: body })).toBe('handled');
    expect(commands.handleKey({ key: 'G', shiftKey: true, target: body })).toBe('handled');
    expect(commands.handleKey({ key: '>', shiftKey: true, target: body })).toBe('handled');
    expect(commands.handleKey({ key: ':', shiftKey: true, target: body })).toBe('handled');
    expect(ran).toEqual(['capture.open', 'search.open', 'undo', 'item.toggleDone', 'item.moveDown', 'list.last', 'item.promote', 'commands.show']);
  });

  it('tells `g g` from the go-to sequences that begin with the same key', () => {
    const { commands, ran } = registry();
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'g', target: body })).toBe('handled');
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'n', target: body })).toBe('handled');
    // `n` alone is the next search result, not Do next.
    expect(commands.handleKey({ key: 'n', target: body })).toBe('handled');
    expect(ran).toEqual(['list.first', 'go.next', 'search.next']);
    // Three in a row: the first two are the sequence, the third starts another.
    ran.length = 0;
    for (let press = 0; press < 3; press++) commands.handleKey({ key: 'g', target: body });
    expect(ran).toEqual(['list.first']);
    expect(commands.handleKey({ key: 'a', target: body })).toBe('handled');
    expect(ran).toEqual(['list.first', 'go.areas']);
  });

  it('deletes with `d d` and folds with `z a`, and one `d` alone does nothing', () => {
    const { commands, ran } = registry();
    expect(commands.handleKey({ key: 'd', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'j', target: body })).toBe('ignored');
    expect(ran).toEqual([]);
    expect(commands.handleKey({ key: 'd', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'd', target: body })).toBe('handled');
    expect(commands.handleKey({ key: 'z', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'a', target: body })).toBe('handled');
    expect(ran).toEqual(['item.trash', 'fold.toggle']);
  });

  it('fires no shortcut while typing, whatever the key, except those marked for it', () => {
    for (const target of [field('INPUT'), field('TEXTAREA'), { tagName: 'DIV', isContentEditable: true }]) {
      const { commands, ran } = registry();
      for (const entry of SHORTCUTS) {
        for (const keys of entry.keys) {
          for (const step of keys.split(' ')) commands.handleKey({ ...pressOf(step), target });
        }
      }
      const singleLine = fieldKind({ target }) === 'single-line';
      const allowed = new Set(SHORTCUTS.filter((entry) => entry.whileTyping === true || (singleLine && entry.whileTyping === 'single-line')).map((entry) => entry.command));
      expect(ran.filter((command) => !allowed.has(command))).toEqual([]);
      expect(ran).toContain('overlay.close');
    }
  });

  it('counts every kind of text entry as typing, by element or by role', () => {
    const role = (name: string): KeyPress['target'] => ({ tagName: 'DIV', getAttribute: (attribute: string) => (attribute === 'role' ? name : null) });
    for (const target of [role('textbox'), role('searchbox'), role('combobox'), role('spinbutton'), field('SELECT'), field('INPUT', 'number'), field('INPUT', 'date')]) {
      const { commands, ran } = registry();
      expect(isTyping({ key: 'c', target })).toBe(true);
      for (const key of ['c', 'd', 'v', 'x', 'u', '/', 'j', ' ', 's', 'r', 'm', ':', '?', '>']) expect(commands.handleKey({ key, target }), key).toBe('ignored');
      // A sequence does not start from a field either.
      expect(commands.handleKey({ key: 'g', target })).toBe('ignored');
      expect(commands.handleKey({ key: 'i', target })).toBe('ignored');
      expect(ran).toEqual([]);
    }
    expect(fieldKind({ target: field('INPUT') })).toBe('single-line');
    expect(fieldKind({ target: field('INPUT', 'search') })).toBe('single-line');
    expect(fieldKind({ target: field('TEXTAREA') })).toBe('multi-line');
    expect(fieldKind({ target: role('textbox') })).toBe('single-line');
    expect(fieldKind({ target: { tagName: 'DIV', getAttribute: (name: string) => (name === 'role' ? 'textbox' : name === 'aria-multiline' ? 'true' : null) } })).toBe('multi-line');
    expect(fieldKind({ target: { tagName: 'DIV', isContentEditable: true } })).toBe('multi-line');
    expect(fieldKind({ target: field('SELECT') })).toBe('choice');
    expect(fieldKind({ target: field('INPUT', 'checkbox') })).toBeNull();
    expect(fieldKind({ target: body })).toBeNull();
  });

  it('a sequence whose second key is not part of it runs nothing: not the sequence, not that key\'s own command', () => {
    const { commands, ran } = registry();
    // `u` alone undoes. After `g` it must not.
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'u', target: body })).toBe('ignored');
    expect(ran).toEqual([]);
    // The failed sequence is over: `u` now is `u`.
    expect(commands.handleKey({ key: 'u', target: body })).toBe('handled');
    expect(ran).toEqual(['undo']);
  });

  it('a sequence whose command nothing handles here runs nothing', () => {
    const commands = new CommandRegistry();
    const ran: CommandId[] = [];
    // The screen has "schedule" (`s`) and no "go to settings" (`g s`).
    commands.register('item.schedule', { run: () => void ran.push('item.schedule') });
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 's', target: body })).toBe('ignored');
    expect(ran).toEqual([]);
  });

  it('a held key runs a command that changes data once, and keeps moving the cursor', () => {
    const { commands, ran } = registry();
    const hold = (key: string, extra: Partial<KeyPress> = {}): void => {
      commands.handleKey({ key, target: body, ...extra });
      for (let repeat = 0; repeat < 4; repeat++) commands.handleKey({ key, target: body, repeat: true, ...extra });
    };
    hold(' ');
    hold('J', { shiftKey: true });
    hold('>');
    hold('u');
    hold('c');
    hold('Enter');
    expect(ran).toEqual(['item.toggleDone', 'item.moveDown', 'item.promote', 'undo', 'capture.open', 'list.open']);
    ran.length = 0;
    // A held `d` deletes nothing: the repeat ends the sequence instead of completing it.
    hold('d');
    expect(ran).toEqual([]);
    commands.handleKey({ key: 'Escape', target: body });
    ran.length = 0;
    hold('j');
    hold('ArrowUp');
    expect(ran).toEqual([...Array<CommandId>(5).fill('list.next'), ...Array<CommandId>(5).fill('list.previous')]);
    // Only moving about repeats: nothing in the table that changes data does.
    const repeating = SHORTCUTS.filter((entry) => entry.repeats === true).map((entry) => entry.command);
    expect(repeating.sort()).toEqual([
      'capture.nextMatch',
      'capture.previousMatch',
      'list.extendNext',
      'list.extendPrevious',
      'list.next',
      'list.previous',
      'search.next',
      'search.previous',
      'timeline.earlier',
      'timeline.later',
      'tree.left',
      'tree.right',
    ]);
    // A held `g` starts no sequence, and a held second key completes none.
    ran.length = 0;
    expect(commands.handleKey({ key: 'g', target: body, repeat: true })).toBe('ignored');
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'i', target: body, repeat: true })).toBe('ignored');
    expect(ran).toEqual([]);
  });

  it('Enter answers capture from a one-line field, is a new line in a longer one, and is never taken mid-composition', () => {
    const commands = new CommandRegistry();
    const ran: CommandId[] = [];
    const scope = commands.newScope();
    const closeScope = commands.openScope(scope);
    commands.register('capture.same', { run: () => void ran.push('capture.same') }, scope);
    commands.register('capture.later', { run: () => void ran.push('capture.later') }, scope);
    commands.register('capture.place', { run: () => void ran.push('capture.place') }, scope);
    commands.register('capture.nextMatch', { run: () => void ran.push('capture.nextMatch') }, scope);
    commands.register('capture.previousMatch', { run: () => void ran.push('capture.previousMatch') }, scope);
    expect(commands.handleKey({ key: 'Enter', target: field('INPUT') })).toBe('handled');
    expect(commands.handleKey({ key: 'Enter', target: field('INPUT', 'search') })).toBe('handled');
    expect(commands.handleKey({ key: 'Enter', target: field('TEXTAREA') })).toBe('ignored');
    expect(commands.handleKey({ key: 'Enter', target: { tagName: 'DIV', isContentEditable: true } })).toBe('ignored');
    expect(commands.handleKey({ key: 'Enter', target: field('SELECT') })).toBe('ignored');
    // Choosing a candidate in an input method is not an answer.
    expect(commands.handleKey({ key: 'Enter', target: field('INPUT'), isComposing: true })).toBe('ignored');
    expect(commands.handleKey({ key: 'Process', target: field('INPUT') })).toBe('ignored');
    expect(commands.handleKey({ key: 'Enter', target: field('INPUT'), repeat: true })).toBe('ignored');
    expect(ran).toEqual(['capture.same', 'capture.same']);
    // Shift+Enter places as new from a one-line field, and is a new line in a longer one.
    expect(commands.handleKey({ key: 'Enter', shiftKey: true, target: field('INPUT') })).toBe('handled');
    expect(ran.at(-1)).toBe('capture.place');
    expect(commands.handleKey({ key: 'Enter', shiftKey: true, target: field('TEXTAREA') })).toBe('ignored');
    // From any field, with Ctrl or Cmd: decide later, and move between the matches.
    expect(commands.handleKey({ key: 'Enter', ctrlKey: true, target: field('TEXTAREA') })).toBe('handled');
    expect(ran.at(-1)).toBe('capture.later');
    expect(commands.handleKey({ key: 'j', ctrlKey: true, target: field('INPUT') })).toBe('handled');
    expect(commands.handleKey({ key: 'k', ctrlKey: true, target: field('INPUT') })).toBe('handled');
    expect(ran.slice(-2)).toEqual(['capture.nextMatch', 'capture.previousMatch']);
    // Plain j and k in the field are letters.
    expect(commands.handleKey({ key: 'j', target: field('INPUT') })).toBe('ignored');
    closeScope();
  });

  it('a disabled Enter is left to the field', () => {
    const commands = new CommandRegistry();
    commands.register('capture.same', { run: () => true, enabled: () => false });
    expect(commands.handleKey({ key: 'Enter', target: field('INPUT') })).toBe('ignored');
  });

  it('ignores a key nothing on screen handles, so the browser keeps it', () => {
    const commands = new CommandRegistry();
    expect(commands.handleKey({ key: 'c', target: body })).toBe('ignored');
    expect(commands.handleKey({ key: 'q', target: body })).toBe('ignored');
    expect(commands.handleKey({ key: 'Shift', target: body })).toBe('ignored');
  });

  it('leaves Enter and Space to the button or link they are pressed on', () => {
    const { commands, ran } = registry();
    expect(commands.handleKey({ key: 'Enter', target: field('BUTTON') })).toBe('ignored');
    expect(commands.handleKey({ key: 'Enter', target: field('A') })).toBe('ignored');
    expect(ran).toEqual([]);
    expect(commands.handleKey({ key: 'Enter', target: body })).toBe('handled');
  });

  it('runs a two-key sequence, and forgets the first key after a while', () => {
    const { commands, ran, clock } = registry();
    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    expect(commands.handleKey({ key: 'i', target: body })).toBe('handled');
    expect(ran).toEqual(['go.inbox']);

    expect(commands.handleKey({ key: 'g', target: body })).toBe('pending');
    clock.now += SEQUENCE_MS + 1;
    // Too late: `l` alone is "column to the right".
    commands.handleKey({ key: 'l', target: body });
    expect(ran).toEqual(['go.inbox', 'tree.right']);
  });

  it('prefers the handler registered last, and falls through when it declines or is disabled', () => {
    const commands = new CommandRegistry();
    const ran: string[] = [];
    commands.register('list.open', { run: () => void ran.push('outer') });
    let enabled = true;
    const remove = commands.register('list.open', { run: () => (ran.push('inner'), false), enabled: () => enabled });
    commands.run('list.open');
    expect(ran).toEqual(['inner', 'outer']);
    enabled = false;
    commands.run('list.open');
    expect(ran).toEqual(['inner', 'outer', 'outer']);
    remove();
    expect(commands.isAvailable('list.open')).toBe(true);
  });

  it('runs only a dialog\'s own commands while its scope is open', () => {
    const { commands, ran } = registry();
    const scope = commands.newScope();
    const close = commands.openScope(scope);
    commands.register('capture.same', { run: () => void ran.push('capture.same') }, scope);
    ran.length = 0;
    expect(commands.handleKey({ key: ' ', target: body })).toBe('ignored');
    expect(commands.handleKey({ key: 'Enter', target: body })).toBe('handled');
    expect(ran).toEqual(['capture.same']);
    close();
    commands.handleKey({ key: ' ', target: body });
    expect(ran).toEqual(['capture.same', 'item.toggleDone']);
  });

  it('lists every command with its keys and whether it can run now', () => {
    const commands = new CommandRegistry();
    commands.register('undo', { run: () => undefined });
    const list = commands.list();
    expect(list).toHaveLength(SHORTCUTS.length);
    expect(list.find((entry) => entry.command === 'undo')?.available).toBe(true);
    expect(list.find((entry) => entry.command === 'capture.open')?.available).toBe(false);
  });
});
