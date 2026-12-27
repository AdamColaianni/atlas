# Time: scheduler, timeline, Do next

Three separate things, all owned by Atlas.

| Thing | Answers |
|---|---|
| Scheduler | "When will I get around to this?" |
| Timeline | "What happened, and what is planned?" |
| Do next | "What do I do today?" |

Atlas does not read a calendar. Events with a time of day belong in the user's own calendar, and nothing in Atlas connects to it, caches it, or writes to it.

## Scheduler

Scheduling means giving an item a **window**. A window is a span, never an alarm.

Kinds of window:

- **A week or a month.** These are the built-in windows. "This week", "next week", and the coming months are always offered and rotate on their own, with nothing to maintain.
- **A single date.** Offered next to the weeks and months.
- **A period.** A named span with dates, such as "Summer tour 2025" or "Autumn 2025". A period exists only when the user creates it, or when an agent creates it through the MCP tools. Atlas never makes one up.
- **Relative to something in Atlas that has a date** ("the three weeks before Lampfest"). The window ends the day before that thing's deadline or date, and follows it when the date moves.
- **Someday.**

Rules:

1. Scheduling is one choice from a few next windows.
2. An item whose window has not opened stays out of the Do next candidates. It is visible on the timeline, which shows that it is handled.
3. When a window opens, its items appear as candidates for Do next. No notification is sent at that moment. The Android app can tell once a day what is due that day, one notification for each thing, and if chosen of the windows that open; it is off by default.
4. When a window closes with the item unfinished, the item has **slipped** and asks for one decision: do it now, give it a new window, move it to someday, or archive it. Items never pile up silently in the past.

An example: "Mend the marionette", one item in the Puppet theater area, window "September 2025" or "before Lampfest". The thought is captured once. When it comes back and is typed again, the app answers with the item and its window, and records a repeat.

## Routines

A routine's **next due date** is its deadline. It is marked on the timeline on its day, and it reads as overdue after it.

1. The date is set and cleared as any deadline is. A routine has none until one is set.
2. A routine's rhythm is daily, weekly, every two weeks, monthly, every six months, or yearly. One step of it is one day, seven days, fourteen days, or one, six, or twelve calendar months.
3. A log for today sets the date to today plus one step, whatever the date was, also one set by hand.
4. A log for an earlier day is entered late. It counts one step from the newest day the routine was done, and the date moves there only if that is later than the date it has. It never moves the date earlier.
5. Months counted from a day the month they lead to does not have end on that month's last day. A monthly routine follows the day it was done: one done on January 31 is next due on February 28, and done on that day, next on March 28. It does not go back to the 31st.
6. Days are days in the user's time zone. A day that has not come yet cannot be logged. One that an earlier version of Atlas stored is kept in the log and decides nothing until that day.
7. A routine with no date gets none by being logged. One with no rhythm, or with a rhythm of any other wording, keeps the date it has.
8. Undoing a log takes back the entry and puts the date back that was there before it. If the routine was logged again since, the later log is undone first.

## Dates that come round every year

1. A person's birthday falls on its month and day in every year.
2. A date item falls on its one date. With its yearly repeat turned on, it also falls on that month and day in every later year.
3. February 29 falls on February 28 in a year without one.
4. The timeline marks each day such a date falls on, so a range of several years holds one mark for each year.
5. An item shows its stored date and the next day it falls on, counted from today in the user's time zone. The stored date never changes by itself.
6. A window relative to a date item counts back from the stored date, not from the next one.

## Timeline

One horizontal view of time, past and future, moved by whole months.

- **Future:** scheduled items and projects as bars across their windows, grouped by area.
- **Past:** finished items, where they were finished.
- **Periods** run along the top as bands: a tour, a season, a month away.
- **Flags** are small marks at a date. They come from Atlas itself: anything that has a deadline, every date-type item (a festival, a flight), and every person's birthday.

Archived things stay on the timeline's past. Scrolling back to a past summer shows what was done then.

## Do next

A short list for today, so that every day something gets done.

- The user fills it from candidates: items whose window is open, slipped items, and heavily repeated items.
- It has a size limit, five unless the setting is changed, so it stays honest.
- An entry stays until it is finished, archived, or taken off. Nothing nags.
- Finishing an item here finishes it in its area, in its project, and on every list.
