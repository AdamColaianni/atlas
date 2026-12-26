import { aliasInputSchema, knownSettings, type Alias, type DeviceKind, type KnownSettingKey, type KnownSettings, type TimeZoneSource } from '@atlas/core/browser';
import type { HostAgentTools, HostConnection } from '@atlas/sync/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TIMELINE_OPENS } from '../core-values.js';
import { THEMES, useOpenPlaced, useThemePreference, type Theme } from '../data/device.js';
import { useAtlas, useRead, useRun, useSyncMark } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { DateValue, InstantValue } from '../format/dates.js';
import { facadeError, toFacadeError, UNCERTAIN_CODES, type FacadeError } from '../facade/client.js';
import { actionResult, type ActionResult } from './actions.js';
import { useRowContext } from './context.js';
import { connectionOf, type ConnectionValue } from './frame.js';
import { explained, explainedError, plainError } from './refusals.js';
import { missing, viewModel, type Missing, type ViewModel } from './shapes.js';

/** The settings core reads, and the user's shorthand. */

/** One of the user's devices, as the copy knows it. Never a token. */
export interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly kind: DeviceKind;
  readonly addedAt: InstantValue;
  /** When the server last heard from it, as of this copy's last snapshot. */
  readonly lastSeenAt: InstantValue | null;
  readonly revoked: boolean;
  readonly revokedAt: InstantValue | null;
  /** The device this copy belongs to. */
  readonly thisDevice: boolean;
}

/** The server this copy syncs with, as its host holds it. */
export interface ServerValue {
  readonly missing: false;
  /** The address, or '' when none is set. */
  readonly address: string;
}

/**
 * This device's token, as far as a screen may know it: whether one is set
 * for the server at the address. Never the token. Changing the address to
 * another server removes the token (the host keeps a token for the server
 * it was entered for), so `set` is false again until a new one is entered.
 */
export interface DeviceTokenValue {
  readonly missing: false;
  readonly set: boolean;
  /** The row's words under "Device token": `DEVICE_TOKEN_SET` or `DEVICE_TOKEN_UNSET`. */
  readonly label: string;
}

/** What the token row says when a token is set: a row of dots, which stands for a token that is never shown. */
export const DEVICE_TOKEN_SET = '••••••••••••';
/** What the token row says when there is none, or none for the server now set. */
export const DEVICE_TOKEN_UNSET = 'No token';

/** The desktop's agent tools, as its host says. Never the local secret. */
export interface AgentToolsValue {
  readonly missing: false;
  readonly running: boolean;
  /** The row's words under "Agent tools": "Running · localhost:4318", or `AGENT_TOOLS_STOPPED`. */
  readonly label: string;
}

/** What the agent tools row says when they do not run (another program has the port, say). */
export const AGENT_TOOLS_STOPPED = 'Not running';

export interface SettingsData {
  readonly today: DateValue;
  readonly timeZone: {
    /** The zone in effect. */
    readonly value: string;
    /** `setting`: the user set it. `default`: the zone the copy fell back to. */
    readonly source: TimeZoneSource;
    /** Every zone this device knows, for a picker. Empty when the runtime cannot list them. */
    readonly choices: readonly string[];
  };
  /** How many entries Do next may hold (1 to 50). */
  readonly doNextLimit: number;
  /** Whether the timeline reopens where it was left or around today. */
  readonly timelineOpens: KnownSettings['timeline_opens'];
  readonly timelineOpensChoices: readonly KnownSettings['timeline_opens'][];
  /** An unscheduled item that came back this many times is offered for Do next. */
  readonly repeatCandidateThreshold: number;
  /** An area with more topics than this gets a warning. */
  readonly topicWarningThreshold: number;
  /** Shorthand used when matching a thought ("lbs" for "local bike shop"). */
  readonly shorthand: readonly Alias[];
  /** The user's devices, oldest first, revoked ones included (`listDevices`). */
  readonly devices: readonly DeviceRow[];
  /** Light or dark, kept on this device (`actions.setTheme`). */
  readonly theme: { readonly value: Theme; /** False while it follows the system. */ readonly chosen: boolean; readonly choices: readonly Theme[] };
  /** "Open the new item after placing a thought": kept on this device (`actions.setOpenPlaced`), and on unless it was switched off here. */
  readonly openPlaced: boolean;
  /** The connection line: "Connected", "Offline", "Update needed", or "Token rejected". */
  readonly connection: ConnectionValue;
  /** "Open timeline": the two choices, in the words the screen shows. */
  readonly timelineOpensLabels: Readonly<Record<KnownSettings['timeline_opens'], string>>;
  /**
   * The server address field (`actions.setServerAddress`). `Missing` while
   * the host has not answered, and for good on a host that holds no
   * connection settings.
   */
  readonly server: Missing | ServerValue;
  /** "Replace…" for the device token (`actions.replaceDeviceToken`). `Missing` as `server` is. */
  readonly deviceToken: Missing | DeviceTokenValue;
  /** Whether the agent tools run and where, and "Copy local secret" (`actions.copyLocalSecret`). `Missing` as `server` is. */
  readonly agentTools: Missing | AgentToolsValue;
}

/**
 * What is wrong with a shorthand entry as typed, as a sentence for the form,
 * or null. `entries` are the ones there now. `replacing` is the entry being
 * changed: it is not compared with itself, and it may keep its own term even
 * where another entry has that term too, which core allows and an agent can
 * have made.
 */
export function shorthandProblem(term: string, expansion: string, entries: readonly Alias[], replacing?: Alias): string | null {
  return checkShorthand(term, expansion, entries, replacing).problem?.message ?? null;
}

type CheckedShorthand = { readonly entry: Alias; readonly problem: null } | { readonly entry: null; readonly problem: FacadeError };

function checkShorthand(term: string, expansion: string, entries: readonly Alias[], replacing?: Alias): CheckedShorthand {
  const problem = (code: string, message: string): CheckedShorthand => ({ entry: null, problem: plainError(code, message) });
  if (term.trim() === '') return problem('invalid_input', 'Enter the shorthand.');
  if (expansion.trim() === '') return problem('invalid_input', 'Enter what the shorthand stands for.');
  const parsed = aliasInputSchema.safeParse({ term, expansion });
  if (!parsed.success) {
    return problem('invalid_input', parsed.error.issues[0]?.path[0] === 'term' ? 'Shorthand is one word of letters and digits.' : 'What it stands for can be at most 200 characters.');
  }
  const entry = parsed.data;
  const others = entries.filter((one) => replacing === undefined || !sameShorthand(one, replacing));
  const taken = others.find((one) => sameShorthand(one, entry)) ?? (entry.term === replacing?.term ? undefined : others.find((one) => one.term === entry.term));
  if (taken !== undefined) return problem('duplicate', `“${taken.term}” already stands for “${taken.expansion}”.`);
  return { entry, problem: null };
}

const sameShorthand = (a: Alias, b: Alias): boolean => a.term === b.term && a.expansion === b.expansion;

export interface SettingsActions {
  /** Sets one setting core knows. Null puts it back to its default. Core checks the value. */
  set<K extends KnownSettingKey>(key: K, value: KnownSettings[K] | null): Promise<RunOutcome<'setSetting'>>;
  /** The Do next limit as typed. Text that is no limit is refused here, in the same words as core's refusal, and nothing is sent. */
  setDoNextLimit(text: string): Promise<ActionResult>;
  /** Adds an entry. One `shorthandProblem` finds fault with is refused in that sentence, and nothing is sent. */
  addShorthand(term: string, expansion: string): Promise<ActionResult>;
  /**
   * Changes an entry's term, its expansion, or both, as one change to undo.
   * Checked as `addShorthand` is. The new entry is added before the old one
   * is removed, so a change that fails leaves the old entry.
   */
  changeShorthand(entry: Alias, term: string, expansion: string): Promise<ActionResult>;
  removeShorthand(term: string, expansion: string): Promise<RunOutcome<'removeAlias'>>;
  /** Light or dark, on this device. Null follows the system again. */
  setTheme(theme: Theme | null): void;
  /** "Open the new item after placing a thought", on this device. */
  setOpenPlaced(open: boolean): void;
  /** Sets the server this copy syncs with, and connects again. Empty text clears it. The host checks the address and says why it refuses one. */
  setServerAddress(text: string): Promise<ActionResult>;
  /** Gives this device a new token, and connects again. The token goes to the host and is never read back. */
  replaceDeviceToken(token: string): Promise<ActionResult>;
  /** Has the host put the agent tools' local secret on the clipboard. The secret does not come here. */
  copyLocalSecret(): Promise<ActionResult>;
}

export type SettingsView = ViewModel<SettingsData, SettingsActions>;

function timeZones(): string[] {
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  try {
    return supported === undefined ? [] : supported('timeZone');
  } catch {
    return [];
  }
}

/**
 * What the copy's host says of its connection settings: null until it has
 * answered, `unsupported` when it holds none (or cannot be asked), and
 * otherwise the address and whether a token is set. `change` sends a host
 * call that changes them and keeps the answer.
 */
function useHostConnection(): {
  readonly connection: HostConnection | 'unsupported' | null;
  change(call: (runtime: ReturnType<typeof useAtlas>) => Promise<HostConnection>): Promise<ActionResult>;
} {
  const runtime = useAtlas();
  const [connection, setConnection] = useState<HostConnection | 'unsupported' | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    runtime.host('getConnection').then(
      (value) => mounted.current && setConnection(value),
      () => mounted.current && setConnection('unsupported'),
    );
    return () => {
      mounted.current = false;
    };
  }, [runtime]);
  const change = useCallback(
    async (call: (runtime: ReturnType<typeof useAtlas>) => Promise<HostConnection>): Promise<ActionResult> => {
      try {
        const value = await call(runtime);
        if (mounted.current) setConnection(value);
        return { ok: true, batchId: null };
      } catch (thrown) {
        const error = toFacadeError(thrown);
        // No answer came: the host may have taken it. Setting the same value again is safe.
        return { ok: false, error, uncertain: UNCERTAIN_CODES.has(error.code) && error.details['sent'] !== false };
      }
    },
    [runtime],
  );
  return { connection, change };
}

/** What the host says of its agent tools. Null until it has answered, and for good when it has none or cannot be asked. */
function useHostAgentTools(): HostAgentTools | null {
  const runtime = useAtlas();
  const [tools, setTools] = useState<HostAgentTools | null>(null);
  useEffect(() => {
    let mounted = true;
    runtime.host('getAgentTools').then(
      (value) => mounted && setTools(value),
      () => mounted && setTools(null),
    );
    return () => {
      mounted = false;
    };
  }, [runtime]);
  return tools;
}

export function useSettingsView(): SettingsView {
  const { context, reads } = useRowContext();
  const settings = useRead('getSettings');
  const aliases = useRead('listAliases');
  const devices = useRead('listDevices', { includeRevoked: true });
  const { run, runBatchWith } = useRun();
  const theme = useThemePreference();
  const sync = useSyncMark();
  const setTheme = theme.set;
  const [openPlaced, setOpenPlaced] = useOpenPlaced();
  const { connection, change } = useHostConnection();
  const runtime = useAtlas();
  const tools = useHostAgentTools();
  const actions = useMemo((): SettingsActions => {
    /** Checks an entry against the ones there now, then runs `change` with it. */
    const withShorthand = async (term: string, expansion: string, replacing: Alias | undefined, change: (entry: Alias) => Promise<ActionResult>): Promise<ActionResult> => {
      let entries: readonly Alias[];
      try {
        entries = await runtime.reads.load('listAliases');
      } catch (thrown) {
        return { ok: false, error: toFacadeError(thrown), uncertain: false };
      }
      if (replacing !== undefined && !entries.some((one) => sameShorthand(one, replacing))) {
        return { ok: false, error: plainError('not_found', 'That shorthand isn’t here any more.'), uncertain: false };
      }
      const checked = checkShorthand(term, expansion, entries, replacing);
      return checked.problem === null ? change(checked.entry) : { ok: false, error: checked.problem, uncertain: false };
    };
    return {
      set: (key, value) => run('setSetting', { key, value }),
      setDoNextLimit: async (text) => {
        const value = text.trim() === '' ? Number.NaN : Number(text);
        if (!knownSettings.do_next_limit.safeParse(value).success)
          return { ok: false, error: explainedError(facadeError('invalid_input', 'Not a limit.'), 'doNextLimit'), uncertain: false };
        return actionResult(explained(await run('setSetting', { key: 'do_next_limit', value }), 'doNextLimit'));
      },
      addShorthand: (term, expansion) => withShorthand(term, expansion, undefined, async (entry) => actionResult(await run('addAlias', entry))),
      changeShorthand: (old, term, expansion) =>
        withShorthand(term, expansion, old, async (entry) => {
          if (sameShorthand(entry, old)) return { ok: true, batchId: null };
          return actionResult(
            await runBatchWith('Change shorthand', async (step) => {
              const added = await step({ name: 'addAlias', input: entry });
              if (added.ok) await step({ name: 'removeAlias', input: { term: old.term, expansion: old.expansion } });
            }),
          );
        }),
      removeShorthand: (term, expansion) => run('removeAlias', { term, expansion }),
      setTheme: (next) => setTheme(next),
      setOpenPlaced,
      setServerAddress: (text) => change((runtime) => runtime.host('setServerUrl', { url: text.trim() === '' ? null : text.trim() })),
      replaceDeviceToken: (token) => change((runtime) => runtime.host('replaceDeviceToken', { token: token.trim() })),
      copyLocalSecret: () =>
        runtime.host('copyAgentToolsSecret').then(
          (): ActionResult => ({ ok: true, batchId: null }),
          (thrown: unknown): ActionResult => ({ ok: false, error: toFacadeError(thrown), uncertain: false }),
        ),
    };
  }, [run, runBatchWith, setTheme, setOpenPlaced, change, runtime]);
  return useMemo(
    () =>
      viewModel([...reads, settings, aliases, devices], actions, (): SettingsData | null => {
        if (context === null || settings.data === undefined || aliases.data === undefined || devices.data === undefined) return null;
        const { format } = context;
        const view = settings.data;
        return {
          today: context.format.date(view.today),
          timeZone: { value: view.timezone, source: view.timezoneSource, choices: timeZones() },
          doNextLimit: view.do_next_limit,
          timelineOpens: view.timeline_opens,
          timelineOpensChoices: TIMELINE_OPENS,
          repeatCandidateThreshold: view.repeat_candidate_threshold,
          topicWarningThreshold: view.topic_warning_threshold,
          shorthand: aliases.data,
          devices: devices.data.map(
            (device): DeviceRow => ({
              id: device.id,
              name: device.name,
              kind: device.kind,
              addedAt: format.instant(device.createdAt),
              lastSeenAt: device.lastSeenAt === null ? null : format.instant(device.lastSeenAt),
              revoked: device.revokedAt !== null,
              revokedAt: device.revokedAt === null ? null : format.instant(device.revokedAt),
              thisDevice: device.thisDevice,
            }),
          ),
          theme: { value: theme.theme, chosen: theme.chosen !== null, choices: THEMES },
          openPlaced,
          connection: connectionOf(sync),
          timelineOpensLabels: { today: 'Around today', last: 'Where I left it' },
          server:
            connection === null || connection === 'unsupported'
              ? missing('A host of the copy that answers the facade\'s host calls for the server address (the Linux sidecar does).')
              : { missing: false, address: connection.serverUrl ?? '' },
          deviceToken:
            connection === null || connection === 'unsupported'
              ? missing('A host of the copy that answers the facade\'s host calls for the device token (the Linux sidecar does).')
              : { missing: false, set: connection.tokenSet, label: connection.tokenSet ? DEVICE_TOKEN_SET : DEVICE_TOKEN_UNSET },
          agentTools:
            tools === null
              ? missing('A host of the copy that answers the facade\'s host calls for the agent tools (the Linux sidecar does).')
              : { missing: false, running: tools.running, label: tools.running ? `Running · localhost:${tools.port}` : AGENT_TOOLS_STOPPED },
        };
      }),
    [reads, context, settings, aliases, devices, actions, theme.theme, theme.chosen, openPlaced, sync, connection, tools],
  );
}
