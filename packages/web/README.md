# @atlas/web: what the screens are built on

Everything a screen needs that is not its look: the data hooks, the routes, the keyboard and focus state, and one view-model hook per screen. A screen imports from `src/index.ts` and from nowhere deeper. Nothing here draws anything, and no domain rule lives here: every change goes through `run` to a core operation.

This page is the reference for where each piece of a screen comes from.

## Shapes every hook shares

- `ViewModel<Data, Actions>`: `{ status: 'loading' | 'error' | 'ready', data, error, refreshing, actions, retry }`. `data` is null until ready. A ready view whose reads fail later stays ready with the last data and sets `error`.
- `NodeRow` (`rowOf`): one node as a row: `title`, `kind`, `itemType`, `address` and `home` (parts with where they lead), `addressLabel`, `homeLabel`, `to`, `state`, `doable`, `done`, `doneAt`, `waitingOn`, `window` (its `label`; for one before another thing's date, "5 days before Trip", and `relative` with `days`, `anchorId`, `title`, `date`), `deadline`, `repeatCount`, `slipCount`, `flags` (`archived`, `archivedItself`, `trashed`, `private`, `slipped`, `overdue`, `windowOutsideTopic`, `onDoNext`, `pulledForward`), `rhythm` (a routine's), `nextDue` (a routine's: `date` or null, `overdue`, and `step`, how far logging it moves the date), `dated` (a date item's date or a birthday: `stored`, `yearly`, `next`), `privateLabel` (what the lock says: "Private", "Private through Health", or null), and `node` (core's own object).
- `RunOutcome`: `{ ok: true, value, opId }` or `{ ok: false, error, opId, uncertain }`. `ActionResult` is the same for an action made of one operation or of several: `{ ok: true, batchId }` or `{ ok: false, error, uncertain }`. `outcomeKind(outcome)` gives `'applied' | 'refused' | 'uncertain'`.
- **What a refusal says.** `refusalText(error)` is the plain sentence for a failure, from the one table in `views/refusals.ts`. Core's own message is shown only for a code the table does not know, and never with an id in it. An action with a sentence of its own passes its outcome through `explained`.
- **Uncertain is not refused.** `uncertain: true` means no answer came, so the change may have applied. Show "this may have applied", never "refused", and offer no blind repeat. `useRun()` keeps the two apart: `refusal` (a rule said no, nothing changed) and `uncertain` (`{ error, opId, operation }`). A drop reports `status: 'uncertain'`. Capture has `data.uncertain`.
- `Missing` (`{ missing: true, need }`): a typed stub for something a screen would show and core or the facade does not offer. It holds no data.
- `PrivacyValue`: the "AI agents can read" switch of one node: `agentsCanRead`, `ownPrivate`, `through` (the private parent that holds it off), `canChange`, `label`.
- `SchedulingData`: the "When will you get to it?" form: `choices` (this week, next week, the coming four months, the user's periods, Someday), `singleDate`, `canClear`, `deadline`, `relative` (a window of some days before another thing's date: `anchors` to choose from, soonest first, core's `listWindowAnchors`; and `current`, with its `label`, "5 days before Trip", and `anchor`), and `outsideTopic` (its project's name and dates, when its own window reaches outside them). `daysBefore(text)` and `daysBeforeProblem(text)` read the field for the days.

## Data and runtime (`src/data`)

| Hook or value | What it returns |
|---|---|
| `AtlasProvider`, `useAtlas()` | The runtime: the read cache, `run`, the undo slot, the two marks. |
| `useRead(name, input)` | One facade read, cached and shared, re-read when a change can affect it. `SKIP` as input does not run it. Answers that arrive in one burst render once: the store tells its watchers when no read is still out, or at the end of the turn while one is. |
| `useReadMany(name, inputs)` | The same read for several inputs. |
| `useRun()` | `run`, `runCall`, `runBatch` (several calls, one undo), `runBatchWith` (later steps use earlier results, one undo), `busy`, `refusal`, `uncertain`, `clearRefusal`. |
| `useUndo()` | The user's own last change, offered until their next change: `last`, `batch`, `undo()`, `dismiss()`. An agent's batch is never in this slot; it is undone from history (`useHistoryView`, `useWhatChangedView`). |
| `useSyncMark()`, `useCopyLink()` | The sync mark, and whether the local copy can be reached. |
| `useNavigationWidth()` | `{ collapsed, setCollapsed, toggle }`, stored on the device. |
| `useThemePreference()` | `{ theme, chosen, set }`: light or dark, stored on the device; the system's until one is chosen. Putting it on the document is the app shell's. |
| `useOpenPlaced()`, `opensPlaced()` | "Open the new item after placing a thought", stored on the device. On until it is switched off. |
| `useFormDraft(key)` | What is typed in one form (`formKey`) and not saved: `values`, `kept`, `fields(saved)`, `keepTyped(name, saved)`, `keep(before, now)`, `drop()`, `submit(now, save)`. See "Drafts" below. |
| `useDevicePreference(key)`, `useDeviceIdSet(key)` | Any other device-stored preference; never synced. |

### Drafts

What is typed and not saved survives closing the app, as on Android. It is kept in the page's storage on the device, and never syncs.

- **Capture** keeps its draft by itself, at each key. It goes when the thought is stored or on `discard`; `cancel` keeps it. While it is not known whether it was stored, its operation id is kept with it, so it is stored once.
- **Forms** keep theirs through `useFormDraft`. A form begins with `values` over what is saved, calls `keep` at each change and `drop` on Cancel, and saves through `submit`, which drops the draft once it is saved. `submit` gives an operation id to pass to an action that makes something, so that it is made once, also when the app was closed before the answer came. All drafts last while the app is open; the one typed in last is on the device.
- **A saved value that changed since.** With each field typed in goes what it held when the draft was started. `fields(saved)` gives, for each, the text typed, the text saved now, and `changedSince`. The form then shows both and lets the user choose; `keepTyped` says they keep theirs.
- **Erasing.** `scrubThought` and `emptyTrash` are sent only once the form's draft is out of the storage, and are refused (`draft_stays`) when it will not go. A draft about what was erased, here or on another device, is dropped. Before a scrub is sent, every draft that is about the thought or a place scrubbed with it, or that holds any wording of the thought (core's `holdsErased`), goes too, from the page and from the storage. So does the capture draft that holds it or was stored as that thought. They come back when nothing was erased.
- **Another device's words.** The drafts go when the device token is replaced, and when the app opens on a copy that is another device than they were typed on. When the copy is replaced by a snapshot they leave the storage; what is being typed goes on in the page.
- **List forms** keep theirs by what they are for (`listFormKey`), and `entriesStillThere` leaves out picked entries that are gone. The fields in Settings keep none, and the device token is never kept.

## Routes (`src/routing`)

`next`, `timeline`, `changes` (also read from `#changed`), `inbox`, `lists/:listId?`, `types/:type?`, `areas`, `tree/:areaId?/:topicId?`, `a/:areaId`, `search?q=`, `periods/:periodId?`, `people/:personId?`, `trash`, `settings`. `sel=<id>` in any address is the panel open beside the screen: a node's id, or a thought's. `useNavigation()` gives `route`, `selected`, `navigate`, `select`, `href`. `ROUTES` holds each screen's label and navigation group (`main`, `structure`, `system` for the foot, `none`).

## View models (`src/views`)

| Hook | What it returns |
|---|---|
| `useFrame()` | The navigation: `nav` and `groups` (`main`, `structure`, `foot`, `dock`) with counts (Do next "2 / 5", the Inbox count), `areas` in `current` / `reference` / `archived` with `open`, `slipped`, `private`, `initials`; `today`; `sync` and `connection` (nothing while connected, else offline / update / token, with the message and the Settings link for a rejected token); `navigationCollapsed`. Actions: `toggleNavigation`, `setNavigationCollapsed`. |
| `useDoNextView()` | Today's `entries`, `limit`, `room`, `over`, `slots`; `candidates` (`slipped`, each row with `slips`: `times`, and `ask` when the line "Slipped 3 times. Still worth doing?" shows; `openWindows`, `oftenRepeated`); `overdue`; `routines` (every current routine, the soonest due first, those without a date last); `carry` (one group per ended period with two or more slipped things: `period`, `count`, `label`, `rows`, `choices`); `routineOffers`. Actions: every node action, `drop`, `step`, `addAt`, `carryAll(periodId, window)`, `keepAsTask`. |
| `useTimelineRange()` | The dates shown: `range`, `pan`, `toToday`, `set`. Reopens where it was left on this device when the setting says so. |
| `useTimelineView(range, options)` | `months`; `periods` (the period row, each with `label`, `range`, `status`, `current`, `to` its list) and `managePeriods`; `datedItems` (the dated lane: date items and birthdays, one for each day they fall on) and `flags`; `groups` per area with `bars` (`single`, or `period-group` "4 items · Spring 2027"), `spans`, `byPeriod`, `finished`, `deadlines`, `label`, `counts`; `slipped`, `slippedJump`, `overdue`; `unscheduled` and its label; `agenda` (the phone's month list), `overdueRows`, and `finishedRecently`. Each dated mark has its `row` and `privateLabel`; each bar its dates as `range`. `{ periodCounts: true }` also counts what is scheduled to each period in the agenda, which reads every period's list. Actions: node actions, `planDrop`, `drop`, `shift`, `step`. |
| `usePeriodsView()` | Manage periods: `current`, `upcoming`, `past`, `archived`, each a `PeriodCard` (`title`, `start`, `end`, `range`, `status`, `scheduled`, `left`, `countsLabel`, `moveNote`, `to`). Actions: `create`, `createAndSelect(nodeId, form)`, `edit`, `archive`, `restore`. `periodFormProblem(form, today, forScheduling)` checks a form before it is sent. |
| `usePeriodPage(periodId)` | One period's list: `period`, `left`, `finished`, `kept`. Actions: node actions, and `period` (the period actions). |
| `useInboxView()` | `thoughts` (each with `closest` match, `to` its panel, `canPlace`), `count`. The matches are one read (`findInboxMatches`), or one for each 200 thoughts of a longer Inbox. An erased one has `scrubbed` and `scrubbedAt`, as thoughts have everywhere; every thought also has `note` (what sync wrote on it). Actions: `trash`, `edit`, `setPrivate`, `returnToInbox`, `scrub`. Placing goes through capture (`useCapture().actions.beginFor`) and never navigates. |
| `useThoughtView(thoughtId)` | A thought's panel: `thought`, `heading`, `filedUnder`, `agentsCanRead`, `canEdit`, `canErase`, `history` (all of it, newest first). The same actions. |
| `usePanelKind(selected)` | `'none' | 'loading' | 'node' | 'thought' | 'missing'`: which panel the selected id opens. |
| `useScrubView(thoughtId)` | The erase confirm step: `thought`, `canErase`, `places` (each with `ref`, `label`, `maskedWhere`, `match`, `held`). Action: `scrub(thoughtId, also)`. |
| `useListsView(listId?)` | `lists`, `own`, `periodLists`, `archivedLists`, `chosen` (current or archived), `ruleChoices` (people, types, states, periods, each with the rule it makes), `pinChoices`. Each list has `ruleLabel`, `placeLabel`, `entryCount`, `left`, `finished`, `archivedEntries`, `order`. Actions: node actions, `create` (by hand or from a selection, optionally pinned), `createRule`, `renameList`, `pin` (an area, or null for global), `changeList` (the settings form: a new name, a new pin, or both as one `pinList` with a `title`), `archiveList`, `restoreList`, `addEntry`, `addEntries`, `removeEntry`, `drop`, `step`. |
| `useListForm()` | `ruleChoices` and `pinChoices` for New list and Make list, with the same actions. It reads no list's entries. |
| `useRoutineState(node)` | When one routine was last done, for a row in a view that does not carry it, from the node itself (`row.node`, core's `lastDoneAt`): no read. |
| `usePeopleView(personId)` | `people` to pick from; for the one picked, `person`, `name`, and `open`: everything not finished that is linked to them, waits on them, or names them, each with `by`. `filterPeople(people, text)` is the filter field. |
| `useByTypeView(type, options)` | `tabs` with counts, `rows` (a routine carries when it was last done), `projects`. Node actions. |
| `useAreasView()` | Area cards in `current` / `reference` / `archived`, each with counts, `privacy`, `crowded`; `newArea` (the kinds with their starting topics, and the states). Actions: `newArea`, `createArea`, `rename`, `setAreaState`, `setAreaKind`, `setPrivate`, `archive`, `restore`, `trash`, `reorder`, `demote`, `merge`. |
| `useAreaPage(areaId)` | `area`; `topics` and `archivedTopics`, each a `TopicSection` (`items`, `listed` without routines, `archivedItems`, `counts`, `countLabel` (what is left, then what is done, as shown beside its name), `singleItem`, `privacy`, `scheduling` and `waiting` for a project, `finishOffer` (all its tasks are done, core's `mayBeFinished`, and it was not asked before on this device; the answer is kept on the device alone, so the app on another device asks once more), `prose` (its notes), `fields`, `links`); the area's own `fields` and `links` (its notes are `area.summary`); `routines`; `pinnedLists`; `order`, `topicOrder`. Actions: node actions, `drop` and `step` for reordering topics and items, `finishProject(topicId)` and `keepProjectOpen(topicId)` to answer `finishOffer`. |
| `useTreeView({ areaId, topicId })` | The three columns: `areas`, `topics`, `items`, the chosen ones, `order`, `depth`. While another area's topics are read the columns stay as they were, `refreshing`. Actions: node actions, `planDrop`, `drop`, `step`, `reparent`. |
| `useDetailView(nodeId)` | The item panel, and a topic's or an area's settings: `row`, `body`, `fields`, `editable` (for Edit details: the name, the notes, and the fields; for a topic or an area, the fields it kept from when it was an item), `stateLabel`, `waiting`, `privacy`, `archivedThrough`, `scheduling`, `canDoNext`, `routine` (`rhythm`, `rhythmChoices`, `lastDone`, `doneToday`, `latestLogDay`: the latest day it can be logged for, `nextDue`), `routineOffer`, `children`, `links` (`outgoing` and `incoming`, each with `node`, `text`, `open`, and `mutual` when the same two are linked the other way too), `lists`, `anchor`, `routineLog` (every date), `mergedFrom` (each with `row`, `body`, `fields`, `mergedAt`, `droppedLinks`), `thoughts`, `erase` (the originals to choose among), `cameBack`, `history`, `typeChoices`. Actions: node actions, `thought.*`, `addUrl`, `addFolder`, `linkRelated`, `addLink`, `removeLink`, `unlink`, `setRhythm`, `setYearly`, `makeRoutine`, `keepAsTask`. `linkAddressProblem(kind, address)` checks a URL or a folder before it is linked. |
| `useLevelChange(nodeId)` | `up` and `down`: for each way the level can change, `label`, `question`, `description`, `note`, `destination`, `submit`, and `blocked` when items must be moved out first. Actions: `promote()`, `demote(intoId)`. |
| `useNodePicker(enabled)` | The rows a picker chooses among: `areas`, `topics`, `items`, `all`. Cut to each use with `moveTargets` (each with `exposes`: moving there lets AI agents read what they cannot now), `moveDestinations`, `mergeCandidates`, `linkCandidates`, `levelDestinations`, `listCandidates`; filter with `filterPicks(rows, text)`. |
| `useWindowChoices()` | The window choices with no node in mind, for scheduling a selection. |
| `useCapture()` (inside `CaptureProvider`) | `open`, `text`, `draft`, `thought`, `matches`, `highlighted`, `highlightedIndex`, `matching`, `places`, `choice` (what was picked in the place fields), `hasDestinations` (an area or a topic is among the matches), `again`, `canAnswer`, `busy`, `refusal`, `uncertain`, `answered` (the match the last answer was about, so its refusal shows there), `placed` (`message` and `openId`: where the last answer put the thought, and the item to open beside the screen; `openId` is null for an Inbox thought, and while `openPlaced` is off in Settings), `typeChoices`, `newArea`; and how its own reads stand, each a `CaptureRead` (`status` of `idle` / `loading` / `ready` / `error`, `error`, `refreshing`, `retry()`): `matchesRead` beside `matches`, `placesRead` beside `places`, `againRead` beside `again`. A failed one keeps the last data shown, never blocks "Decide later", and leaves what is typed alone. Actions: `begin`, `beginFor`, `setText`, `cancel`, `discard`, `same`, `again`, `partOf` (Add to notes), `related` (Link as new), `placeNew`, `putIn`, `choose`, `later`, `doAgain`, `declineAgain`, `highlightNext`, `highlightPrevious`, `highlight`, `newArea`, `newTopic`, `clearRefusal`. `choosePlace(data, choice)` gives the area, topic, and type "Place as new" uses: what was picked, and for the rest the first match's home. `destinationOf(data, match)` is how a match that is an area or a topic is offered: its `label` ("Put in this area"), and whether it is `available`. Null for an item. `putIn(nodeId)` does it: a new item there, a task unless another type was picked, in the area's topic that `topicFor` names. `useCaptureCommands()` registers the dialog's keys. |
| `useSearchView(query, options)` | `hits`, each with `kindLabel`, `where`, `archived`, `private`, `to`, `openId`, `snippet` (and `matched` for a node), the best 30 at first; `total`, how many there are in all; while `hasMore` is true, `loadMore()` adds the next 30 below them, and what is listed stays while they are read. `counts` (of `hits`), `order`, `keys`. Node actions. |
| `useWhatChangedView({ range })` | `added`, `finished`, `slipped`, `agentBatches`, `redirected`, `possibleDuplicates`, `batches`, `dropped` (each with its quiet line `text`), `counts` (how many each section has in all). `added`, `finished`, `slipped`, and `agentBatches` list 2,000 at first; while `hasMore[section]` is true, `loadMore(section)` adds the next 2,000 to that one. Actions: `undoBatch`, `undoOperation`, `loadMore`. `useChangesWeek()` gives the week shown (Monday to Sunday) with `earlier`, `later`, `thisWeek`. |
| `useHistoryView(batchId)` | `batches`, the newest 100 at first: while `hasMore` is true, `loadMore()` adds the next 100 older ones below them, and what is listed stays while they are read. `chosen`: the batch asked for, however old, and all its entries, each with its line in full (`text`: "Renamed “A” to “B”"), `privateLabel`, and, as every history entry has, `wording`: the text `before` and `after` for each thing it reworded. Pass an id only for a batch that is open. Actions: `undoBatch`, `undoOperation`, `loadMore`. |
| `useTrashView()` | `nodes` (each with `kindLabel`, `where`, `trashedAt`, `under`), `thoughts` (each a thought card with `trashedAt`), `count` (both together), `emptyLabel`, `canEmpty` (false after an emptying that got no answer, until the trash is read again). `emptyTrashLabel(count)` words the confirm step. Actions: `restore`, `restoreMany`, `restoreThought` (back to the Inbox), `empty({ nodeIds, thoughtIds })`. |
| `useSettingsView()` | `timeZone`, `doNextLimit`, `timelineOpens` and its labels, the two thresholds, `shorthand`, `devices`, `theme`, `openPlaced`, `connection`; `server` (`address`) and `deviceToken` (`set`: whether one is set for the server at the address, never the token; `label`: the row's words, a row of dots or "No token"), `agentTools` (`running`, and the row's `label`), all three from the host of the copy through the facade's host calls, and `Missing` stubs on a host that answers none. Actions: `set`, `setDoNextLimit(text)`, `addShorthand(term, expansion)`, `changeShorthand(entry, term, expansion)` (one change to undo; one that fails leaves the old entry), `removeShorthand`, `setTheme`, `setOpenPlaced(open)`, `setServerAddress(text)`, `replaceDeviceToken(token)`, `copyLocalSecret()`. `shorthandProblem(term, expansion, entries, replacing?)` says what is wrong with an entry as typed; a term another entry has is refused. |

### Node actions (`useNodeActions()`, and inside most views)

`finish`, `reopen`, `toggleDone`, `logRoutine(itemId, on?)`, `setWaiting`, `clearWaiting`, `doAgain`, `addToDoNext`, `removeFromDoNext`, `schedule(nodeId, window | null)` (with `setWindow`, `setSingleDate`, `scheduleBefore(nodeId, anchorId, days)`, and `clearWindow` as shorthands), `setDeadline`, `resolveSlip`, `rename`, `edit`, `editDetails`, `changeType`, `setAreaState`, `setAreaKind`, `setProject`, `setPrivate`, `createArea`, `newArea`, `createTopic`, `createItem`, `move`, `reorder`, `promote`, `demote(node, intoId?)`, `merge(loserId, survivorId)`, `archive`, `restore`, `trash`, and for a selection, each one undoable batch: `archiveMany`, `trashMany`, `scheduleMany`, `moveMany`, `addManyToDoNext` (its result also says which were `added` and which `notAdded` when Do next filled up), `makeList`.

**A slip is counted by the view model.** Scheduling or archiving a slipped thing answers its slip. `schedule`, `scheduleMany`, `archive`, `archiveMany`, `createAndSelect`, and the timeline's `drop`, `shift`, and `step` all pass through `countSlips` (`slips.ts`), which looks up what has slipped and runs `resolveSlip` for it. A screen never chooses between `setWindow` and `resolveSlip`. Core has no slip decision for "no window", so clearing a slipped window is Someday and then the clear, as one batch.

## No checklist on the screens

Core keeps the checklist steps made before they were withdrawn, and refuses new ones; the screens never show or create them. No view model carries steps and no action adds, ticks, reorders, removes, or restores one. Capture's "Add to notes" adds the words to the item's notes. `demote` holds back a change that would turn items into steps: a topic that still has items, or an area whose topics would have to become items while they hold any, resolves with the refusal `items_must_move` naming the first item to move out, and core is not called.

## Interaction (`src/interaction`)

- `useSelection(order)`: the working selection over the rows a view shows: `ids`, `cursor`, `isSelected`, `click`, `move`, `toggle`, `only`, `all`, `clear`.
- `useCommand(id, run, enabled)`, `CommandScope`, `useCommandList()`, `useOverlay(open, options)`, `useModalOpen()`.
- `SHORTCUTS`: the one table of keys, below. Nothing fires while typing except as marked; a failed sequence runs nothing; a held key never changes data; a modal blocks the page's shortcuts. Enter or Space on a focused button or link is left to it, except Space on a row's title, which marks the row done (`ui/row.tsx`).
- The keyboard cursor is focus. With the focus on no row, the keys act on what is open: the item in the panel, else the settings opened last (`useCommandOf` in `app/row-focus.ts`). A key that rows answer to belongs to the row that has the focus, also when that row has no answer. `j`, `k`, and `v` start from the open item's row when no row has the focus.
- `Esc` does the first of these that applies: puts back a half-typed date or setting, closes the top dialog or panel (from a field outside a panel it leaves that field instead), leaves selecting, closes a topic's or an area's settings, and with nothing to close takes the focus from whatever has it.
- `useKeptFocus` moves focus to the next row, the one before, or the section's heading when an action removes what had it; from a topic's or an area's settings it goes to the button that opened them.
- What `d d` deletes is in one table (`useDeleteKey` in `app/row-focus.ts`): an item or a topic, never an area, and a topic only with the focus on it.
- `Loaded` (`ui/boundary.tsx`) shows a part whose code is fetched when it is first shown. Each screen and each panel is one, so a failed fetch or a render error is said in its own place, with Retry, and the navigation and capture stay.
- `useModal` (`ui/overlay.tsx`) is `useOverlay` with everything behind a modal overlay made `inert`. `Editor` keeps typed text: with changes in it, Escape and a click behind it leave it open, and Cancel reads Discard.

| Keys | Command |
|---|---|
| `c` | `capture.open` |
| `/` then `n` / `N` | `search.open`, `search.next`, `search.previous` |
| `j` / `k` (also the down and up arrows) | `list.next`, `list.previous` |
| `h` / `l` (also the left and right arrows) | `tree.left`, `tree.right` |
| `g g` / `G` | `list.first`, `list.last` |
| `Enter` or `o` | `list.open` |
| `g n`, `g t`, `g i`, `g l`, `g a` | Do next, Timeline, Inbox, Lists, All areas |
| `g y`, `g r`, `g c`, `g p`, `g w`, `g x`, `g s` | By type, Tree, What changed, Periods, People, Trash, Settings |
| `v` / `V` | `list.toggle`, `list.selectRange` |
| `d d` | `item.trash` |
| `u` | `undo` |
| `r`, `m`, `s`, `b` | `item.rename`, `item.move`, `item.schedule`, `item.before` (a window before another item's date) |
| `t`, `a`, `D` | `item.changeType`, `item.again` (do it again), `item.doNext` |
| `R` | `list.reorder` |
| `J` / `K` | `item.moveDown`, `item.moveUp` |
| `>` / `<` | `item.promote`, `item.demote` |
| `z a` | `fold.toggle` (the fold with the focus, or the only one on the screen) |
| `f` or `F` | `timeline.fullScreen` |
| `Space` | `item.toggleDone` |
| `:` / `?` | `commands.show` opens the searchable command list. `shortcuts.show` opens the keyboard shortcuts sheet. Press `?` again to close it |
| `Esc` | `overlay.close` |
| In capture: `Enter` | `capture.same` (the highlighted match; in an area or a topic the thought is put there; from a single-line field) |
| In capture: `Ctrl+j` / `Ctrl+k` | `capture.nextMatch`, `capture.previousMatch` |
| In capture: `Shift+Enter` | `capture.place` (from a single-line field) |
| In capture: `Ctrl+Enter` | `capture.later` |
| In capture: `Esc` | `capture.close` (keeps what was typed) |

These commands have no key: `item.archive`, `list.selectAll`, `list.clear`, `list.extendNext`, `list.extendPrevious`, `timeline.earlier`, `timeline.later`, and `timeline.today`. The command list includes these too. Type words from a command’s name, move with the up and down arrows or `Ctrl+j` and `Ctrl+k`, and press `Enter` to run it. Commands that cannot run here say “Unavailable”. `Esc` closes either dialog.

## Working on it

Tests sit beside the code and run against a real core database through the in-memory channel (`src/test/world.ts`). `src/test/shell.tsx` opens the whole app at an address, and `src/test/phone.ts` makes it a phone. One file alone: `npx vitest run <file>`. `src/proof` is a bare page that shows every view model's data and runs every action; it has no look and is not the app.
