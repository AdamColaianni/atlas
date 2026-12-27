import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { OverlayStack, type OverlayOptions } from './focus.js';
import { CommandRegistry, ROOT_SCOPE, isComposing, type CommandHandler, type CommandId, type CommandInfo, type HandlerRank, type KeyPress } from './shortcuts.js';

/**
 * The page's one keyboard listener and its two registries, for components.
 * `InteractionProvider` goes once near the root; views use `useCommand` and
 * `useOverlay` below.
 */

interface Interaction {
  readonly commands: CommandRegistry;
  readonly overlays: OverlayStack;
}

const InteractionContext = createContext<Interaction | null>(null);

export interface InteractionProviderProps {
  readonly children: ReactNode;
  /** For tests: registries made by hand. */
  readonly commands?: CommandRegistry;
  readonly overlays?: OverlayStack;
}

export function InteractionProvider({ children, commands, overlays }: InteractionProviderProps): ReactNode {
  const value = useMemo<Interaction>(
    () => ({ commands: commands ?? new CommandRegistry(), overlays: overlays ?? new OverlayStack(document) }),
    [commands, overlays],
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      // The stack sees Tab and Escape first, so Escape closes the top overlay before any command hears it.
      if (value.overlays.handleKey(event)) {
        event.preventDefault();
        return;
      }
      const escape = event.key === 'Escape' && !isComposing(event);
      // While anything is open, Escape is the stack's alone: when the stack leaves it (typed in a field beside a panel), no command closes the panel instead, and the field loses the focus.
      if (event.key === 'Escape' && value.overlays.depth > 0) {
        if (escape) value.overlays.dropFocus();
        return;
      }
      // A modal overlay opened straight on the stack, with no scope of its own, still keeps keys from the page behind it.
      if (value.overlays.modalOpen && value.commands.activeScope === ROOT_SCOPE) return;
      if (value.commands.handleKey(event) === 'handled') event.preventDefault();
      // Nothing left to close.
      else if (escape) value.overlays.dropFocus();
    };
    const onFocusIn = (): void => {
      value.overlays.focusTaken();
      value.overlays.contain();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [value]);
  return <InteractionContext.Provider value={value}>{children}</InteractionContext.Provider>;
}

function useInteraction(): Interaction {
  const value = useContext(InteractionContext);
  if (value === null) throw new Error('This component needs an <InteractionProvider> above it.');
  return value;
}

export function useCommands(): CommandRegistry {
  return useInteraction().commands;
}

export function useOverlays(): OverlayStack {
  return useInteraction().overlays;
}

/**
 * Says what a command does while this component is mounted. The handler may
 * change every render; the registration stays. `enabled: false` leaves the
 * command to whatever else handles it.
 */
export function useCommand(command: CommandId, run: (press: KeyPress | null) => boolean | void, enabled = true): void {
  useCommandWhen(command, run, () => enabled);
}

/** Focus can change without a render. Check the same condition when listing a command and when running it. `rank`: whose turn it is among those that can. */
export function useCommandWhen(command: CommandId, run: CommandHandler['run'], enabled: () => boolean, rank: () => HandlerRank = () => 'page'): void {
  const { commands } = useInteraction();
  const scope = useContext(ScopeContext);
  const latest = useRef({ run, enabled, rank });
  latest.current = { run, enabled, rank };
  useEffect(() => {
    const handler: CommandHandler = {
      run: (press) => latest.current.run(press),
      enabled: () => latest.current.enabled(),
      rank: () => latest.current.rank(),
    };
    return commands.register(command, handler, scope);
  }, [commands, command, scope]);
}

const ScopeContext = createContext<number>(ROOT_SCOPE);

/**
 * Wrap a dialog's content in this when the dialog has commands of its own.
 * While it is mounted, only commands registered inside it run. A modal
 * overlay already keeps the page's commands from running (`useOverlay`);
 * this is what lets the dialog's own run.
 */
export function CommandScope({ children }: { readonly children: ReactNode }): ReactNode {
  const { commands } = useInteraction();
  const scope = useMemo(() => commands.newScope(), [commands]);
  useEffect(() => commands.openScope(scope), [commands, scope]);
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}

/** Every command with its keys, for a shortcut sheet or a palette. Read when shown; availability is as of that moment. */
export function useCommandList(): () => CommandInfo[] {
  const { commands } = useInteraction();
  return useMemo(() => () => commands.list(), [commands]);
}

/**
 * Makes an element an overlay while `open` is true: focus moves inside and
 * comes back on close, Escape asks to close it when it is the top one, and
 * a modal one keeps Tab inside. Give the returned ref to the container,
 * which needs `tabIndex={-1}` if it may hold nothing that takes focus.
 */
export function useOverlay<E extends HTMLElement>(open: boolean, options: OverlayOptions): RefObject<E | null> {
  const { overlays } = useInteraction();
  const ref = useRef<E>(null);
  const latest = useRef(options);
  latest.current = options;
  const { modal, keepFocus } = options;
  const { commands } = useInteraction();
  // A modal overlay closes the page's command scope by itself. This runs before any effect of the dialog's content, so a
  // `CommandScope` inside the dialog opens on top of it and its commands run.
  useLayoutEffect(() => {
    if (!open || modal !== true) return undefined;
    return commands.openScope(commands.newScope());
  }, [commands, open, modal]);
  useEffect(() => {
    const container = ref.current;
    if (!open || container === null) return;
    return overlays.open(container, {
      onClose: () => latest.current.onClose(),
      initialFocus: () => latest.current.initialFocus?.(),
      returnFocus: () => latest.current.returnFocus?.(),
      ...(modal !== undefined ? { modal } : {}),
      ...(keepFocus !== undefined ? { keepFocus } : {}),
    });
  }, [overlays, open, modal, keepFocus]);
  return ref;
}

/** Whether a modal overlay is open, so the page behind it can be made inert. */
export function useModalOpen(): boolean {
  const { overlays } = useInteraction();
  useSyncExternalStore(overlays.subscribe, overlays.getDepth, overlays.getDepth);
  return overlays.modalOpen;
}
