/**
 * Makes the first copy of the sample app ("Atlas sample"): the made-up life
 * in `sample-data.ts`, lived through core's own operations on the days they
 * would have been made. `build-apk.sh` puts it in the place of the empty copy
 * when `ATLAS_SAMPLE=1`; it is in no other build.
 *
 * It takes the way a real phone's copy takes. The operations run on a server's
 * database, from two devices and an agent, and a new phone copy is filled
 * from that server's snapshot. So every row is one core wrote, every event is
 * in the log, and nothing waits to be sent.
 *
 * Every date is counted from the moment it is built. The same moment gives
 * the same copy: what looks random comes from a seeded generator. Only the
 * ids of the event that made the Do next list are core's own draw.
 */
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  addDays,
  closeDatabase,
  createDevice,
  dateInTimeZone,
  exportSnapshot,
  getDoNext,
  getWarnings,
  importSnapshot,
  listAreas,
  listInbox,
  listLists,
  listOverdue,
  listPending,
  listPeriods,
  listRepeats,
  listSlipped,
  listTrash,
  listWaiting,
  openDatabase,
  prepareDeviceCopy,
  revokeDevice,
  runOperation,
  ulid,
  type AtlasDb,
  type OperationContext,
  type OperationInput,
  type OperationName,
  type OperationResult,
} from '@atlas/core';
import { AREAS, INBOX, type AreaSpec, type ItemSpec, type TopicSpec, type When } from './sample-data.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const AGENT = 'agent:claude';
/** The zone the copy counts its days in, as a real copy uses its server's. */
const ZONE = process.env['ATLAS_SAMPLE_TIMEZONE'] ?? 'UTC';

/** Mulberry32: the same numbers for the same seed, everywhere. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const span = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** The month `n` months from `date`'s, as `YYYY-MM`. */
function monthOf(date: string, n: number): string {
  const at = new Date(`${date.slice(0, 7)}-01T00:00:00.000Z`);
  at.setUTCMonth(at.getUTCMonth() + n);
  return at.toISOString().slice(0, 7);
}

/** The season `date` is in: "Spring 2027", or "Winter 2026–27". */
function seasonOf(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  if (month === 12 || month < 3) {
    const from = month === 12 ? year : year - 1;
    return `Winter ${from}–${String(from + 1).slice(2)}`;
  }
  return `${['Spring', 'Summer', 'Autumn'][Math.floor(month / 3) - 1]} ${year}`;
}

type Run = <N extends OperationName>(name: N, input: OperationInput<N>, as?: Partial<OperationContext>) => OperationResult<N>;

/** Collects what happens, each at its time, and then runs it all in the order of time. */
class Diary {
  readonly random = seeded(20_260_101);
  readonly today: string;
  private readonly midnight: number;
  private readonly now: number;
  private readonly acts: { readonly at: number; readonly act: (run: Run) => void }[] = [];
  private readonly made = new Map<string, number>();
  private readonly touched = new Map<string, number>();
  private readonly ids = new Map<string, string>();

  constructor(now: Date) {
    this.now = now.getTime();
    this.today = dateInTimeZone(now, ZONE);
    // The first instant of today in the zone, to the minute.
    let at = this.now - (this.now % MINUTE);
    for (const step of [HOUR, MINUTE]) while (dateInTimeZone(new Date(at - step), ZONE) === this.today) at -= step;
    this.midnight = at;
  }

  between(from: number, to: number): number {
    return from + this.random() * (to - from);
  }

  date(day: number): string {
    return addDays(this.today, day);
  }

  id(key: string): string {
    const id = this.ids.get(key);
    if (id === undefined) throw new Error(`The sample has nothing called "${key}" at that time.`);
    return id;
  }

  /** So many days ago, by daylight. Of today, only the part that is over, in the same proportion. */
  private clock(daysAgo: number, hour: number): number {
    const day = Math.max(0, Math.round(daysAgo));
    return day === 0 ? this.midnight + (hour / 24) * (this.now - this.midnight) : this.midnight - day * DAY + hour * HOUR;
  }

  /** After everything that has happened to `about` so far. */
  then(daysAgo: number, about: readonly string[], act: (run: Run) => void, hour = this.between(7.5, 21)): void {
    const at = Math.min(this.now, Math.max(this.clock(daysAgo, hour), ...about.map((key) => (this.touched.get(key) ?? 0) + MINUTE)));
    for (const key of about) this.touched.set(key, at);
    this.acts.push({ at, act });
  }

  /** At about that time, as soon as these are there. It does not wait for what else happens to them. */
  during(daysAgo: number, about: readonly string[], act: (run: Run) => void): void {
    this.acts.push({ at: Math.min(this.now, Math.max(this.clock(daysAgo, this.between(7.5, 21)), ...about.map((key) => this.madeAt(key) + MINUTE))), act });
  }

  /** For what a change made besides the thing it was for. */
  call(key: string, id: string): void {
    this.ids.set(key, id);
  }

  private madeAt(key: string): number {
    const at = this.made.get(key);
    if (at === undefined) throw new Error(`The sample has nothing called "${key}".`);
    return at;
  }

  make(key: string, daysAgo: number, after: readonly string[], act: (run: Run) => string, hour?: number): void {
    if (this.made.has(key)) throw new Error(`Two things in the sample are called "${key}".`);
    for (const one of after) this.touched.set(key, Math.max(this.touched.get(key) ?? 0, this.madeAt(one)));
    this.then(daysAgo, [key], (run) => void this.ids.set(key, act(run)), hour);
    this.made.set(key, this.touched.get(key)!);
  }

  /** A few minutes after the last of these was made, whatever happened to them since. */
  onceMade(about: readonly string[], act: (run: Run) => void): void {
    this.acts.push({ at: Math.min(this.now, Math.max(...about.map((key) => this.madeAt(key))) + this.between(1, 9) * MINUTE), act });
  }

  play(db: AtlasDb, devices: readonly [string, string]): void {
    const ordered = this.acts.map((one, order) => ({ ...one, order })).sort((a, b) => a.at - b.at || a.order - b.order);
    const digits = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    for (const { at, act } of ordered) {
      const now = new Date(at);
      const deviceId = devices[this.random() < 0.6 ? 0 : 1];
      act((name, input, as = {}) => {
        const opId = ulid(now).slice(0, 10) + Array.from({ length: 16 }, () => digits.charAt(Math.floor(this.random() * 32))).join('');
        return runOperation(db, { actor: 'user', deviceId, now, opId, ...as }, name, input);
      });
    }
  }
}

/** Periods, as days from today. Two of them have the same name. */
const PERIODS: readonly { readonly key: string; readonly title: (date: (day: number) => string) => string; readonly from: number; readonly to: number; readonly made: number; readonly archived?: number }[] = [
  { key: 'before', title: (date) => seasonOf(date(-75)), from: -110, to: -21, made: 140 },
  { key: 'exams', title: () => 'Exam weeks', from: -170, to: -156, made: 200, archived: 150 },
  { key: 'clearout', title: () => 'Clear-out fortnight', from: -30, to: -13, made: 60 },
  { key: 'now', title: (date) => seasonOf(date(15)), from: -20, to: 50, made: 60 },
  { key: 'next', title: (date) => seasonOf(date(95)), from: 51, to: 140, made: 60 },
  { key: 'weekendA', title: () => 'Long weekend', from: 22, to: 25, made: 60 },
  { key: 'weekendB', title: () => 'Long weekend', from: 85, to: 88, made: 60 },
];

function live(diary: Diary, laptop: string): void {
  const monday = -((new Date(`${diary.today}T00:00:00.000Z`).getUTCDay() + 6) % 7);
  const period = (key: string): (typeof PERIODS)[number] => {
    const found = PERIODS.find((one) => one.key === key);
    if (found === undefined) throw new Error(`The sample has no period "${key}".`);
    return found;
  };

  /** The first and last day of a window, from today. Null when it has none, or takes them from something else. */
  const daysOf = (when: When | undefined): { readonly from: number; readonly to: number } | null => {
    if (when === undefined || when === 'someday' || 'before' in when) return null;
    if ('day' in when) return { from: when.day, to: when.day };
    if ('week' in when) return { from: monday + 7 * when.week, to: monday + 7 * when.week + 6 };
    if ('period' in when) return period(when.period);
    return { from: span(diary.today, `${monthOf(diary.today, when.month)}-01`), to: span(diary.today, `${monthOf(diary.today, when.month + 1)}-01`) - 1 };
  };
  const windowOf = (when: When): OperationInput<'setWindow'>['window'] => {
    if (when === 'someday') return { kind: 'someday' };
    if ('before' in when) return { kind: 'relative', nodeId: diary.id(when.before), days: when.days };
    if ('day' in when) return { kind: 'day', date: diary.date(when.day) };
    if ('week' in when) return { kind: 'week', start: diary.date(monday + 7 * when.week) };
    if ('period' in when) return { kind: 'period', periodId: diary.id(`period ${when.period}`) };
    return { kind: 'month', month: monthOf(diary.today, when.month) };
  };

  for (const one of PERIODS) {
    const key = `period ${one.key}`;
    diary.make(key, one.made, [], (run) => run('createPeriod', { title: one.title((day) => diary.date(day)), startDate: diary.date(one.from), endDate: diary.date(one.to) }).id);
    if (one.archived !== undefined) diary.then(one.archived, [key], (run) => run('archivePeriod', { periodId: diary.id(key) }));
  }

  // ------------------------------------------------------------- the tree

  const item = (topicKey: string, topicMade: number, topicType: string | undefined, key: string, title: string, spec: ItemSpec): void => {
    const days = daysOf(spec.when);
    const over = days !== null && days.to < 0;
    // Each window but the present one was a day of its own, and was answered with the next one after it had passed.
    const earlier: { readonly day: number; readonly set: number }[] = [];
    let first = days === null ? 0 : Math.max(2, 2 - days.from);
    for (let slip = 1; slip < (spec.slips ?? 1); slip++) {
      earlier.unshift({ day: -(first + 1), set: first + 4 });
      first += 4 + Math.floor(diary.between(2, 6));
    }
    if (earlier.length > 0) earlier[0] = { ...earlier[0]!, set: first };
    if ((spec.slips ?? 1) > 1 && !over) throw new Error(`"${title}" has not slipped.`);
    const need = Math.max(
      over ? first + 1 : 0,
      spec.done ?? 0,
      spec.due !== undefined && spec.due < 0 ? 6 - spec.due : 0,
      spec.log === undefined ? 0 : (spec.log.times - 1) * spec.log.every + spec.log.last,
      (spec.again?.length ?? 0) * 5,
      spec.archived ?? 0,
      1,
    );
    const most = topicMade - 1;
    if (need > most) throw new Error(`"${title}" needs ${need} days, and its topic is ${topicMade} days old.`);
    const made = spec.made ?? Math.round(diary.between(need + 1, Math.min(most, need + (spec.done === undefined ? 150 : 45))));
    const type = spec.type ?? topicType;
    const at = spec.from ?? topicKey;
    const name = spec.was ?? title;
    const fields = spec.fields && Object.fromEntries(Object.entries(spec.fields).filter(([, value]) => value !== '').map(([field, value]) => [field, typeof value === 'number' ? diary.date(value) : value]));
    const more = { ...(spec.body !== undefined ? { body: spec.body } : {}), ...(fields !== undefined ? { fields } : {}) };
    const typed = spec.as ?? (['task', 'idea', 'fact', 'routine'].includes(type ?? 'task') && diary.random() < 0.45 ? `${name.charAt(0).toLowerCase()}${name.slice(1)}` : undefined);
    diary.make(key, made, [topicKey, at], (run) => {
      const as = { topicId: diary.id(at), title: name, ...(spec.type !== undefined ? { itemType: spec.type } : {}) };
      if (typed === undefined) return run('createItem', { ...as, ...more, ...(spec.private ? { privacy: 'none' as const } : {}) }).id;
      const { thought } = run('captureThought', { text: typed, matchLimit: 0 });
      const { id } = run('resolveAsNew', { thoughtId: thought.id, as: { kind: 'item', ...as } }).node;
      if (more.body !== undefined || more.fields !== undefined) run('editNode', { nodeId: id, ...more });
      return id;
    });
    if (spec.due !== undefined) diary.onceMade([key], (run) => run('setDeadline', { nodeId: diary.id(key), deadline: diary.date(spec.due!) }));

    const until = spec.done ?? spec.archived ?? 1;
    const happened: { readonly daysAgo: number; readonly act: (run: Run) => void }[] = [];
    const happens = (daysAgo: number, act: (run: Run) => void): void => void happened.push({ daysAgo, act });
    const some = (): number => Math.round(diary.between(until, made));
    if (spec.was !== undefined) happens(some(), (run) => run('renameNode', { nodeId: diary.id(key), title }));
    if (spec.from !== undefined) happens(some(), (run) => run('moveNode', { nodeId: diary.id(key), parentId: diary.id(topicKey) }));
    earlier.forEach(({ day, set }, i) =>
      happens(set, (run) =>
        i === 0
          ? run('setWindow', { nodeId: diary.id(key), window: { kind: 'day', date: diary.date(day) } })
          : run('resolveSlip', { nodeId: diary.id(key), decision: { kind: 'new_window', window: { kind: 'day', date: diary.date(day) } } }),
      ),
    );
    if (spec.when !== undefined && days !== null) {
      const { when } = spec;
      const set = over ? Math.max(2, 2 - days.from) : Math.min(made, 'object' === typeof when && 'period' in when ? 55 : made, Math.max(until, 40));
      happens(set, (run) =>
        earlier.length > 0
          ? run('resolveSlip', { nodeId: diary.id(key), decision: { kind: 'new_window', window: windowOf(when) } })
          : run('setWindow', { nodeId: diary.id(key), window: windowOf(when) }),
      );
    } else if (spec.when === 'someday') happens(some(), (run) => run('setWindow', { nodeId: diary.id(key), window: { kind: 'someday' } }));
    spec.again?.forEach((text, i, all) =>
      happens(Math.round(until + ((made - until) * (all.length - i - 0.5)) / (all.length + 0.5)), (run) => {
        const { thought } = run('captureThought', { text, matchLimit: 0 });
        run('resolveAsSame', { thoughtId: thought.id, nodeId: diary.id(key) });
      }),
    );
    const stepIds: string[] = [];
    spec.steps?.forEach((step, i) => {
      const ticked = step.startsWith('x ');
      happens(made, (run) => void (stepIds[i] = run('addStep', { itemId: diary.id(key), title: ticked ? step.slice(2) : step }).id));
    });
    const ticks = (spec.steps ?? []).flatMap((step, i) => (step.startsWith('x ') ? [i] : []));
    ticks.forEach((i, n) => happens(Math.max(until, Math.round(until + (Math.min(made - until, 12) * (ticks.length - n - 1)) / ticks.length)), (run) => run('tickStep', { stepId: stepIds[i]! })));
    if (spec.log !== undefined) {
      const { times, every, last } = spec.log;
      for (let n = times - 1; n >= 0; n--) happens(last + n * every, (run) => run('logRoutine', { itemId: diary.id(key) }));
    }
    if (spec.waiting !== undefined) happens(Math.max(2, Math.min(made, 25, Math.round(diary.between(2, made)))), (run) => run('setWaiting', { nodeId: diary.id(key), waitingOn: spec.waiting! }));
    happened.sort((a, b) => b.daysAgo - a.daysAgo).forEach(({ daysAgo, act }) => diary.then(daysAgo, [key], act));
    if (spec.done !== undefined) diary.then(spec.done, [key], (run) => run('markDone', { nodeId: diary.id(key) }));
    if (spec.archived !== undefined) diary.then(spec.archived, [key], (run) => run('archiveNode', { nodeId: diary.id(key) }));
  };

  /** What names another thing waits until all of them are known. */
  const refer = (key: string, spec: ItemSpec): void => {
    const { when, related } = spec;
    if (typeof when === 'object' && 'before' in when) diary.onceMade([key, when.before], (run) => run('setWindow', { nodeId: diary.id(key), window: windowOf(when) }));
    for (const person of spec.people ?? []) diary.onceMade([key, person], (run) => run('addLink', { fromNode: diary.id(key), toKind: 'person', toRef: diary.id(person) }));
    if (related !== undefined) diary.onceMade([key, related], (run) => run('linkRelated', { nodeId: diary.id(key), otherId: diary.id(related) }));
    for (const { kind, to, label } of spec.links ?? []) diary.onceMade([key], (run) => run('addLink', { fromNode: diary.id(key), toKind: kind, toRef: to, ...(label !== undefined ? { label } : {}) }));
  };

  const topicKeyOf = (area: AreaSpec, topic: TopicSpec): string => topic.key ?? `${area.key}/${topic.title}`;
  const itemsOf = (area: AreaSpec, topic: TopicSpec): { readonly key: string; readonly title: string; readonly spec: ItemSpec }[] =>
    topic.items.map((one, n) => {
      const [title, spec] = typeof one === 'string' ? [one, {}] : one;
      return { key: spec.key ?? `${topicKeyOf(area, topic)}/${n}`, title, spec };
    });

  AREAS.forEach((area) => {
    diary.make(area.key, area.made, [], (run) =>
      run('createArea', { title: area.title, areaKind: area.kind, areaState: area.reference ? 'reference' : 'current', ...(area.body !== undefined ? { body: area.body } : {}), ...(area.private ? { privacy: 'none' as const } : {}) }).id, 9);
    area.topics.forEach((topic, i) =>
      diary.make(topicKeyOf(area, topic), area.made - 1 - i, [area.key], (run) =>
        run('createTopic', { areaId: diary.id(area.key), title: topic.title, ...(topic.project ? { isProject: true } : {}), ...(topic.type !== undefined ? { defaultType: topic.type } : {}), ...(topic.body !== undefined ? { body: topic.body } : {}) }).id),
    );
  });
  for (const area of AREAS)
    area.topics.forEach((topic, i) => {
      const key = topicKeyOf(area, topic);
      for (const one of itemsOf(area, topic)) item(key, area.made - 1 - i, topic.type, one.key, one.title, one.spec);
      const { when } = topic;
      if (when !== undefined) diary.then(50, [key], (run) => run('setWindow', { nodeId: diary.id(key), window: windowOf(when) }));
      if (topic.due !== undefined) diary.then(49, [key], (run) => run('setDeadline', { nodeId: diary.id(key), deadline: diary.date(topic.due!) }));
      // At the end of the day its last task was finished on.
      if (topic.done !== undefined) diary.then(topic.done, [key], (run) => run('markDone', { nodeId: diary.id(key) }), 22);
      if (topic.archived !== undefined) diary.then(topic.archived, [key], (run) => run('archiveNode', { nodeId: diary.id(key) }), 22);
    });
  for (const area of AREAS) {
    for (const topic of area.topics) for (const { key, spec } of itemsOf(area, topic)) refer(key, spec);
    if (area.archived !== undefined) diary.then(area.archived, [area.key], (run) => run('archiveNode', { nodeId: diary.id(area.key) }), 22);
  }

  // ------------------------------------------------ what happened to things

  const plain = (key: string, topic: string, title: string, daysAgo: number): void =>
    diary.make(key, daysAgo, [topic], (run) => run('createItem', { topicId: diary.id(topic), title }).id);
  const thought = (daysAgo: number, text: string, about: readonly string[], act: (run: Run, thoughtId: string) => void): void =>
    diary.during(daysAgo, about, (run) => act(run, run('captureThought', { text, matchLimit: 0 }).thought.id));

  // Two that turned out to be the same thing.
  for (const [key, topic, title, survivor, made, merged] of [
    ['roof felt', 'garden/Tools and shed', 'Roof felt for the shed', 'shedRoof', 52, 31],
    ['hose Y', 'garden/To buy', 'Y-piece for the garden hose', 'splitter', 26, 15],
    ['ring library', 'club/To-dos', 'Ring the library about the back room', 'room', 18, 12],
  ] as const) {
    plain(key, topic, title, made);
    diary.during(merged, [key, survivor], (run) => run('mergeNodes', { loserId: diary.id(key), survivorId: diary.id(survivor) }));
  }

  // An item that outgrew its checklist and became a topic, with its steps as items.
  plain('photographs', 'house/To buy', 'Sort the photographs', 47);
  for (const title of ['Find all the boxes', 'Throw away the blurred ones', 'One envelope for each year', 'Scan the twelve best'])
    diary.then(46, ['photographs'], (run) => void run('addStep', { itemId: diary.id('photographs'), title }));
  diary.then(29, ['photographs'], (run) => run('promoteItem', { itemId: diary.id('photographs') }));

  // Done again and again: Atlas offers to make it a routine.
  for (const [n, daysAgo] of [37, 23, 9].entries()) {
    const key = `chairs ${n}`;
    const previous = n === 0 ? 'chairs' : `chairs ${n - 1}`;
    diary.make(key, daysAgo + 2, [previous], (run) => run('doAgain', { nodeId: diary.id(previous) }).node.id);
    diary.then(daysAgo, [key], (run) => run('markDone', { nodeId: diary.id(key) }));
  }

  // Left over when a period ended, and carried into the next one.
  for (const [key, topic, title] of [
    ['cards', 'studies/Statistics course', 'Make cards for the formulas'],
    ['gutter', 'garden/Greenhouse', 'Clean the greenhouse gutter'],
  ] as const) {
    plain(key, topic, title, 100);
    diary.then(99, [key], (run) => run('setWindow', { nodeId: diary.id(key), window: { kind: 'period', periodId: diary.id('period before') } }));
  }
  diary.then(19, ['cards', 'gutter'], (run) => run('carryPeriod', { fromPeriodId: diary.id('period before'), toPeriodId: diary.id('period now'), nodeIds: [diary.id('cards'), diary.id('gutter')] }));

  // Thoughts that became a part of something, or something beside it.
  thought(17, 'frames: treat the cut ends too', ['frames'], (run, thoughtId) => run('resolveAsPart', { thoughtId, nodeId: diary.id('frames'), as: 'step', title: 'Treat the cut ends' }));
  thought(14, 'The clips for the pane are probably a different size from the ones in the jar. Take one along to the shop.', ['pane'], (run, thoughtId) => run('resolveAsPart', { thoughtId, nodeId: diary.id('pane'), as: 'note' }));
  thought(20, 'when the tap is off anyway: clean the strainer', ['tap'], (run, thoughtId) =>
    void run('resolveAsRelated', { thoughtId, relatedNodeId: diary.id('tap'), title: 'Clean the strainer while the water is off', itemType: 'task' }));
  for (const [daysAgo, text] of [[43, 'the sky was completely green for a minute'], [27, 'nothing, really, just testing the widget'], [16, 'was that the good bakery or the other one']] as const)
    thought(daysAgo, text, [], (run, thoughtId) => run('archiveThought', { thoughtId }));

  diary.during(34, ['prune'], (run) => run('editNode', { nodeId: diary.id('prune'), body: 'Take out what is dead, what crosses, and what points inwards, and then stop.\n\nThe young one only needs its top shortened. Paint nothing on the cuts, they close by themselves.' }));
  diary.during(12, ['tyre'], (run) => run('reorderNode', { nodeId: diary.id('tyre'), place: 'start' }));
  diary.during(9, ['draft'], (run) => run('editNode', { nodeId: diary.id('draft'), body: 'Begin with the miller, not with the moon.' }));
  diary.during(8, ['bell'], (run) => {
    run('markDone', { nodeId: diary.id('bell') });
    run('reopen', { nodeId: diary.id('bell') });
  });
  for (const [term, expansion] of [['lbs', 'bike workshop'], ['gh', 'greenhouse'], ['fc', 'film club']] as const) diary.then(30, [], (run) => run('addAlias', { term, expansion }));

  // The text of these two is erased, everywhere.
  thought(24, 'felt pads. and the code for the bin shed is 0000', ['pads'], (run, thoughtId) => {
    run('resolveAsSame', { thoughtId, nodeId: diary.id('pads') });
    run('scrubThought', { thoughtId, also: [] });
  });
  thought(13, 'wrong window, this was meant for the password manager: 0000-0000', [], (run, thoughtId) => {
    run('archiveThought', { thoughtId });
    run('scrubThought', { thoughtId, also: [] });
  });

  // The trash: four things, a topic with what is in it, and a step.
  for (const [key, topic, title, made, trashed] of [
    ['trash 1', 'garden/To buy', 'Garden gnome', 45, 22],
    ['trash 2', 'bike/Parts to buy', 'Phone holder for the handlebar', 38, 10],
    ['trash 3', 'house/To buy', 'Another hammer', 21, 5],
    ['trash 4', 'cooking/To try', 'Seven-hour onions', 30, 1],
  ] as const) {
    plain(key, topic, title, made);
    diary.then(trashed, [key], (run) => run('trashNode', { nodeId: diary.id(key) }));
  }
  diary.make('newsletter', 75, ['club'], (run) => run('createTopic', { areaId: diary.id('club'), title: 'Newsletter', defaultType: 'task' }).id);
  plain('newsletter 1', 'newsletter', 'Pick a name for the newsletter', 74);
  plain('newsletter 2', 'newsletter', 'Ask who would read it', 73);
  diary.then(18, ['newsletter'], (run) => run('trashNode', { nodeId: diary.id('newsletter') }));
  diary.during(16, ['frames'], (run) => {
    const step = run('addStep', { itemId: diary.id('frames'), title: 'Paint them' });
    run('removeStep', { stepId: step.id });
  });

  // ---------------------------------------------------------------- lists

  const list = (key: string, daysAgo: number, about: readonly string[], input: () => OperationInput<'createList'>): void =>
    diary.make(key, daysAgo, about, (run) => run('createList', input()).id);
  const ids = (keys: readonly string[]): string[] => keys.map((key) => diary.id(key));
  const errands = ['splitter', 'pads', 'tickets', 'library', 'bell'];
  list('list errands', 10, errands, () => ({ title: 'One trip into town', nodeIds: ids(errands) }));
  diary.then(3, ['list errands'], (run) => run('reorderListEntry', { listId: diary.id('list errands'), nodeId: diary.id('library'), place: 'start' }));
  const soon = ['shelves', 'paper', 'shedRoof', 'sheet7', 'poll', 'hut'];
  list('list soon', 15, soon, () => ({ title: 'What I promised somebody', nodeIds: ids(soon) }));
  const rain = ['photographs', 'tap', 'sand', 'studs', 'house/To buy', 'books'];
  list('list rain', 40, rain, () => ({ title: 'For a rainy Sunday', nodeIds: ids(rain) }));
  const helpers = ['shedRoof', 'pane', 'frames', 'larch'];
  list('list ladder', 28, [...helpers, 'garden'], () => ({ title: 'Needs two people and a ladder', areaId: diary.id('garden'), nodeIds: ids(helpers) }));
  list('list party', 6, ['party', 'gifts'], () => ({ title: 'Do not leave lying around', areaId: diary.id('gifts'), nodeIds: ids(['party']) }));
  list('list waiting', 80, [], () => ({ title: 'Waiting on somebody', kind: 'rule', rule: { status: 'waiting' } }));
  list('list henrik', 26, ['henrik'], () => ({ title: 'With Henrik', kind: 'rule', rule: { linkedTo: diary.id('henrik') } }));
  list('list kept', 70, ['cooking'], () => ({ title: 'Kept in Cooking', kind: 'rule', rule: { kept: true, areaId: diary.id('cooking') }, areaId: diary.id('cooking') }));
  list('list quotes', 35, [], () => ({ title: 'Every quote', kind: 'rule', rule: { itemType: 'keepsake' } }));
  list('list term', 33, ['period now', 'studies'], () => ({ title: 'Studies, this season', kind: 'rule', rule: { periodId: diary.id('period now'), areaId: diary.id('studies') }, areaId: diary.id('studies') }));
  list('list old', 110, [], () => ({ title: 'Before the visitors come' }));
  diary.then(95, ['list old'], (run) => run('archiveList', { listId: diary.id('list old') }));

  // ------------------------------------------------------------ the agent

  type AgentRun = <N extends OperationName>(name: N, input: OperationInput<N>) => OperationResult<N>;
  const byAgent = { actor: AGENT, deviceId: laptop };
  const agent = (daysAgo: number, key: string, summary: string, about: readonly string[], hour: number, act: (run: AgentRun) => void): void =>
    diary.then(daysAgo, [key, ...about], (run) => {
      const batchId = run('startBatch', { summary }, byAgent).id;
      diary.call(key, batchId);
      act((name, input) => run(name, input, { ...byAgent, batchId }));
    }, hour);

  thought(7, 'mill paper: ask the archive if the third book may be photographed again, page 40 is blurred', ['studies/Statistics course'], (_, id) => diary.call('thought archive', id));
  thought(7, 'graph paper, the kind with millimetres', ['studies/Statistics course'], (_, id) => diary.call('thought paper', id));
  thought(6, 'oven thermometer is loose, see what else in there is', ['cooking/Kitchen facts'], (_, id) => diary.call('thought oven', id));
  thought(6, 'squeaky brake', ['garden'], (_, id) => diary.call('thought brake', id));
  agent(5, 'batch inbox', 'Sorted four thoughts from the Inbox', ['paper', 'studies/Statistics course', 'cooking/Kitchen facts'], 20, (run) => {
    run('resolveAsNew', { thoughtId: diary.id('thought archive'), as: { kind: 'item', topicId: diary.id('paper'), title: 'Ask the archive to let me photograph page 40 of the third book again', itemType: 'task' } });
    run('resolveAsNew', { thoughtId: diary.id('thought paper'), as: { kind: 'item', topicId: diary.id('studies/Statistics course'), title: 'Buy graph paper with millimetres', itemType: 'task' } });
    run('resolveAsNew', { thoughtId: diary.id('thought oven'), as: { kind: 'item', topicId: diary.id('cooking/Kitchen facts'), title: 'Look at the oven door seal', itemType: 'task' } });
    run('resolveAsNew', { thoughtId: diary.id('thought brake'), as: { kind: 'item', topicId: diary.id('bike/Maintenance'), title: 'Check whether the front brake squeaks too', itemType: 'task' } });
  });
  agent(12, 'batch tools', 'Put everything about sharpening in one place', ['garden/Tools and shed', 'house/Chores'], 19, (run) => {
    const { id } = run('createTopic', { areaId: diary.id('house'), title: 'Sharpening', defaultType: 'task' });
    run('createItem', { topicId: id, title: 'Sharpen the scissors' });
    run('createItem', { topicId: id, title: 'Sharpen the pruning shears' });
    run('createItem', { topicId: id, title: 'A whetstone, 1000 and 3000', itemType: 'fact' });
  });
  diary.then(11, ['batch tools'], (run) => run('undoBatch', { batchId: diary.id('batch tools') }));
  agent(0, 'batch week', 'Planned the term paper backwards from the deadline, as you asked', ['paper', 'hours', 'draft', 'coast'], 9, (run) => {
    const chart = run('createItem', { topicId: diary.id('paper'), title: 'Read the draft once aloud', itemType: 'task' });
    run('setWindow', { nodeId: chart.id, window: { kind: 'week', start: diary.date(monday + 28) } });
    const print = run('createItem', { topicId: diary.id('paper'), title: 'Print it and find the mistakes that only show on paper', itemType: 'task' });
    run('setDeadline', { nodeId: print.id, deadline: diary.date(36) });
    run('setDeadline', { nodeId: diary.id('hours'), deadline: diary.date(8) });
    run('addStep', { itemId: diary.id('draft'), title: 'Introduction: the miller with two clocks' });
    run('addStep', { itemId: diary.id('draft'), title: 'What the books say' });
    run('addStep', { itemId: diary.id('draft'), title: 'What the tides say' });
    run('addLink', { fromNode: diary.id('draft'), toKind: 'url', toRef: 'https://example.com/citing-manuscripts', label: 'How to cite a manuscript' });
    const ferry = run('createItem', { topicId: diary.id('paper'), title: 'Ferry timetable from the archive', itemType: 'fact', body: 'It turned up between the tide tables. It is really about the estuary crossing.' });
    run('moveNode', { nodeId: ferry.id, parentId: diary.id('coast') });
    run('renameNode', { nodeId: ferry.id, title: 'Old ferry timetable for the estuary, ends in September' });
  });

  // ------------------------------------------------------------- the Inbox

  INBOX.forEach(({ text, days, agent: agents, private: hidden }, n) => {
    const key = `inbox ${n}`;
    diary.make(key, days, n === 0 ? [] : [`inbox ${n - 1}`], (run) =>
      run('captureThought', { text, matchLimit: 0, ...(hidden ? { privacy: 'none' as const } : {}) }, agents ? byAgent : {}).thought.id);
  });
  diary.then(3, ['inbox 6'], (run) => run('editThought', { thoughtId: diary.id('inbox 6'), text: INBOX[6]!.text.replace('!!', '!!!') }));
  // Placed, and taken back.
  diary.then(2, ['inbox 9', 'bell'], (run) => {
    run('resolveAsSame', { thoughtId: diary.id('inbox 9'), nodeId: diary.id('bell') });
    run('returnThoughtToInbox', { thoughtId: diary.id('inbox 9') });
  });

  // --------------------------------------------------------------- Do next

  // The limit was six, and is five again: there is one too many on it, as when two devices each add one.
  diary.then(50, ['do next'], (run) => run('setSetting', { key: 'do_next_limit', value: 6 }));
  const adds = (daysAgo: number, key: string, hour: number): void => diary.then(daysAgo, ['do next', key], (run) => run('addToDoNext', { nodeId: diary.id(key) }), hour);
  adds(1, 'tap', 9);
  adds(1, 'tickets', 9.1);
  for (const [n, key] of ['today 1', 'today 2', 'today 3'].entries()) plain(key, ['house/To buy', 'club/To-dos', 'garden/To buy'][n]!, ['Return the empty bottles', 'Answer the library’s message', 'Bring in the frost cloth'][n]!, 2 + n);
  for (const [n, key] of ['today 1', 'today 2', 'today 3'].entries()) adds(0, key, 7 + n / 10);
  diary.then(0, ['do next', 'today 1'], (run) => run('markDone', { nodeId: diary.id('today 1') }), 11);
  diary.then(0, ['do next', 'today 2'], (run) => run('markDone', { nodeId: diary.id('today 2') }), 13);
  diary.then(0, ['do next', 'today 3'], (run) => run('markDone', { nodeId: diary.id('today 3') }), 14);
  // An item with its checklist half done, a project, one whose window opens later, and one that is due.
  for (const [n, key] of ['prune', 'shelves', 'bake', 'sheet7'].entries()) adds(0, key, 15 + n / 10);
  diary.then(0, ['do next'], (run) => run('setSetting', { key: 'do_next_limit', value: 5 }), 18);
}

/** A phone's copy, in memory, of a server that has lived through all of it by `now`. */
export function makeSampleCopy(now: Date): AtlasDb {
  const diary = new Diary(now);
  const began = new Date(now.getTime() - 425 * DAY);
  const server = openDatabase(':memory:', { now: began, timeZone: ZONE });
  const opId = (n: number): string => `${ulid(began).slice(0, 10)}${String(n).padStart(16, '0')}`;
  const device = (n: number, name: string, kind: 'phone' | 'desktop'): string => createDevice(server, { actor: 'user', now: new Date(began.getTime() + n * MINUTE), opId: opId(n) }, { name, kind }).device.id;
  const old = device(1, 'old-phone', 'phone');
  const laptop = device(2, 'laptop', 'desktop');
  const phone = device(3, 'phone', 'phone');
  revokeDevice(server, { actor: 'user', now: new Date(began.getTime() + DAY), opId: opId(4) }, { device: old });
  live(diary, laptop);
  diary.play(server, [phone, laptop]);

  const copy = openDatabase(':memory:', { now: began, timeZone: ZONE });
  prepareDeviceCopy(copy, `atlas_${phone}_${'0'.repeat(24)}`, { kind: 'phone', now: began });
  importSnapshot(copy, exportSnapshot(server));
  closeDatabase(server);
  return copy;
}

/** How much of everything is in a copy: for the build's log and the test. */
export function countSample(db: AtlasDb, now: Date): Record<string, number> {
  const count = (sql: string): number => Number(db.prepare(sql).get()?.['n'] ?? 0);
  const at = { now };
  const next = getDoNext(db, at);
  const slipped = listSlipped(db, at);
  const lists = listLists(db, { includeArchived: true }).filter(({ kind }) => kind === 'manual' || kind === 'rule');
  const areas = listAreas(db, at).map(({ area }) => area);
  const periods = listPeriods(db, { includeArchived: true });
  const warnings = getWarnings(db, at);
  const shown = 'v.is_trashed = 0 AND v.merged_into IS NULL';
  const types = Object.fromEntries(
    db.prepare(`SELECT v.item_type AS type, count(*) AS n FROM node_view v WHERE v.kind = 'item' AND ${shown} GROUP BY 1 ORDER BY 1`).all().map((row) => [`items: ${String(row['type'])}`, Number(row['n'])]),
  );
  return {
    areas: areas.length,
    'areas: reference': areas.filter((area) => area.areaState === 'reference').length,
    'areas: archived': areas.filter((area) => area.archivedAt !== null).length,
    'areas: private': areas.filter((area) => area.privacy === 'none').length,
    'areas: crowded': warnings.crowdedAreas.length,
    topics: count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'topic' AND ${shown}`),
    'topics: projects': count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'topic' AND v.is_project = 1 AND ${shown}`),
    'topics: archived': count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'topic' AND v.archived_at IS NOT NULL AND ${shown}`),
    items: count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'item' AND ${shown}`),
    ...types,
    'items: finished': count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'item' AND v.status = 'done' AND ${shown}`),
    'items: archived themselves': count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'item' AND v.archived_at IS NOT NULL AND ${shown}`),
    'items: merged away': count('SELECT count(*) AS n FROM nodes WHERE merged_into IS NOT NULL'),
    'checklist lines': count('SELECT count(*) AS n FROM steps WHERE removed_at IS NULL'),
    'routine log': count('SELECT count(*) AS n FROM routine_log'),
    'Do next': next.entries.length,
    'Do next: limit': next.limit,
    'Do next: over the limit': next.over,
    'Do next: pulled forward': next.entries.filter(({ entry }) => entry.note !== null).length,
    'finished today': db.prepare(`SELECT done_at FROM nodes WHERE status = 'done' AND merged_into IS NULL`).all().filter((row) => dateInTimeZone(new Date(String(row['done_at'])), ZONE) === dateInTimeZone(now, ZONE)).length,
    'windows open now': next.candidates.openWindows.length,
    'often repeated': next.candidates.oftenRepeated.length,
    'came back': listRepeats(db, at).length,
    slipped: slipped.length,
    'slipped three times or more': slipped.filter((node) => node.slipCount + 1 >= 3).length,
    'slipped with a period': slipped.filter((node) => node.windowKind === 'period').length,
    overdue: listOverdue(db, at).length,
    waiting: listWaiting(db, at).length,
    'windows ahead': count(`SELECT count(*) AS n FROM node_view v WHERE ${shown} AND v.status = 'open' AND v.effective_start > '${dateInTimeZone(now, ZONE)}'`),
    periods: periods.length,
    'periods: archived': periods.filter(({ archivedAt }) => archivedAt !== null).length,
    'periods: with a name twice': periods.length - new Set(periods.map(({ title }) => title)).size,
    lists: lists.length,
    'lists: by hand': lists.filter(({ kind }) => kind === 'manual').length,
    'lists: by rule': lists.filter(({ kind }) => kind === 'rule').length,
    'lists: pinned': lists.filter(({ areaId }) => areaId !== null).length,
    'lists: kept': lists.filter(({ rule }) => rule?.kept === true).length,
    'lists: archived': lists.filter(({ archivedAt }) => archivedAt !== null).length,
    links: count('SELECT count(*) AS n FROM links'),
    Inbox: listInbox(db).length,
    'Inbox: private': listInbox(db).filter(({ privacy }) => privacy === 'none').length,
    thoughts: count('SELECT count(*) AS n FROM thoughts'),
    'thoughts: erased': count(`SELECT count(*) AS n FROM thoughts WHERE text = '[scrubbed]'`),
    'batches by an agent': count(`SELECT count(*) AS n FROM batches WHERE actor LIKE 'agent:%'`),
    'batches: undone': count('SELECT count(*) AS n FROM batches WHERE undone_at IS NOT NULL'),
    'offered as a routine': warnings.routineCandidates.length,
    Trash: listTrash(db).length,
    'history events': count('SELECT count(*) AS n FROM events'),
    'waiting to be sent': listPending(db).length,
  };
}

/** One file, with no write-ahead log beside it: SQLite's WebAssembly build has none. */
export function writeSampleCopy(db: AtlasDb, file: string): void {
  rmSync(file, { force: true });
  db.prepare('VACUUM INTO :file').run({ file });
}

if (import.meta.main) {
  const now = new Date();
  const db = makeSampleCopy(now);
  for (const [what, n] of Object.entries(countSample(db, now))) console.log(`${String(n).padStart(6)}  ${what}`);
  writeSampleCopy(db, fileURLToPath(new URL('../build/worker/empty-copy.bin', import.meta.url)));
  closeDatabase(db);
}
