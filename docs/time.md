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
3. When a window opens, its items appear as candidates for Do next. Nothing sends a notification.
4. When a window closes with the item unfinished, the item has **slipped** and asks for one decision: do it now, give it a new window, move it to someday, or archive it. Items never pile up silently in the past.

An example: "Mend the marionette", one item in the Puppet theater area, window "September 2025" or "before Lampfest". The thought is captured once. When it comes back and is typed again, the app answers with the item and its window, and records a repeat.

## Timeline

One horizontal view of time, past and future, moved by whole months.

- **Future:** scheduled items and projects as bars across their windows, grouped by area.
- **Past:** finished items, where they were finished.
- **Periods** run along the top as bands: a tour, a season, a month away.
- **Flags** are small marks at a date. They come from Atlas itself: anything that has a deadline, and every date-type item (a festival, a flight, a birthday). A date item holds one date, with no repeat setting.

Archived things stay on the timeline's past. Scrolling back to a past summer shows what was done then.

## Do next

A short list for today, so that every day something gets done.

- The user fills it from candidates: items whose window is open, slipped items, and heavily repeated items.
- It has a size limit, five unless the setting is changed, so it stays honest.
- An entry stays until it is finished, archived, or taken off. Nothing nags.
- Finishing an item here finishes it in its area, in its project, and on every list.
