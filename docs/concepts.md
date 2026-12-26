# Concepts

The model of the application.

## The tree

Everything lives in a tree with at most three levels. This is the backbone of the app.

```
Area                     Puppet theater
└─ Topic                 ├─ On the workbench
   └─ Item               │  ├─ Mend the marionette for Lampfest         (task)
                         │  └─ Read the Sea Witch cue list              (task)
                         ├─ Stagecraft
                         │  └─ Prompter's notes on tangled strings      (fact)
                         └─ Folding stage build
```

- **Area**: a part of the user's life they stay responsible for.
- **Topic**: one subject inside an area; it can be a project. Topics are ordered, and an area cannot be a flat pile; every item sits under a topic.
- **Item**: one specific thing, of one type.
- **No deeper.** An item holds notes and links, not more items. An item that outgrows its notes is promoted to a topic.
- **Order matters.** Topics are ordered within an area and items within a topic, by hand, and the order is kept.
- **Every node has an address**, for example `Puppet theater › On the workbench › Mend the marionette for Lampfest`. Anything can point at any node: a Do next entry, a list, a scheduled window, another item.
- **Promote and demote.** An item can become a topic, and a topic can become an area, keeping its history. The reverse works too. When a topic becomes an area, all its items move, unchanged, into one new topic named "General".
- **Guard against over-splitting.** The app points out a topic with one item and an area with more than ten topics.

### What a typed thought can become

1. **A repeat.** The app pulls up the existing node and shows it. No copy is made. If the new wording differs enough to matter, it can still be added.
2. **A new item** under an existing topic.
3. **A new topic** in an existing area.
4. **A new area.**
5. **A part of an existing item**: words added to its notes.
6. **Nothing.** It is moved from the Inbox to the trash.

### Tree and types together

The tree says **where** something lives. The type says **what** it is. They are separate choices, made together when a thought is placed:

- An item always has exactly one type (see "Item" below).
- A topic has a **default type**, so placing is usually one confirmation. Under "Birthdays" a new entry is a date; under "To buy" it is a task; under "Quotes" it is a keepsake.
- A topic can be a **project topic**: it carries a state, a window, and a deadline, and the items under it are the project's steps and findings. "Raised beds" under Garden is one.
- Views can cut across the tree by type: every person, every date, every open task.

## Area

Examples: Puppet theater, Boat, House, Garden, Cookbook, People.

- An area has a **kind**, and the kind gives it starting topics. A *role* area (Puppet theater) has People, Schedule, Admin links, Money, Ideas, To-dos. An *asset* area (Boat) has Schedule, History, To buy, To-dos. An *area* area (House) has To schedule, History, Facts. The other kinds (work, reference, period) start with none.
- An area has a **state**: current or reference. Archiving is separate: any area can be archived, and when it is restored it comes back as current or reference, whichever it was.
- An area can link to folders on disk, repos, and URLs.
- An area or a topic can be added at any time, by naming it and picking its kind.
- Do next and the Inbox are not areas. Do next is a list that points into every area, and the Inbox is the queue of thoughts that have no place yet.

## Thought

One capture, as typed or sent: the text, the time, and the device. Its wording can be edited later; every earlier wording stays in its history.

Every thought is either **resolved** into one of the first three, or moved to the trash:

1. **Same as an existing item** → a repeat recorded on that item.
2. **Part of an existing item** → added to that item's notes.
3. **A new item** → typed and placed in an area, on its own or linked to a related item.
4. **None of these** → moved to the trash, and back to the Inbox if it is restored.

## Item

The unit that lives in an area. Each item has a **type**, and the type decides its fields and how it shows.

| Type | What it is | Fields beyond the title |
|---|---|---|
| Task | One thing to do | state, window, deadline |
| Routine | Something that recurs, such as watering the plants | rhythm, last done, next due (its deadline, which moves on each time it is done) |
| Fact | Reference information | value, source |
| Link | A URL worth keeping | what it is for |
| Person | Someone the user knows | birthday (which comes round every year), contact pointer, how the user knows them |
| Date | A fixed date | one date, and whether it comes round every year |
| Idea | Something to maybe do | none required; can be turned into a task or promoted to a project |
| Keepsake | A quote, memory, joke | who said it, when |
| File | A document or image | what it is |
| Secret pointer | Where a secret lives | the password-manager entry, never the secret |

Shared by all items: home area and topic, notes, links to other items, the thoughts it came from, and its full change history.

## Repeat

A record that the same thought came back. The app pulls up the existing node and the new thought is filed with it; a count and a date are the trace it leaves. Repeats make an item's weight visible ("6 times since Sept 1"). A heavily repeated, unscheduled item is the app's best signal that something needs a window or a decision, and it is offered for Do next.

## Project

A project is a topic marked as one. It has a state, a window, and a deadline as a task does, and its items are its steps, findings, people, and links. Promoting a task to a topic makes a project, with its history and its original thoughts.

## List

- A **list** is a view that gathers nodes from anywhere: Do next, "Summer tour 2025", "Everything waiting on Maria".
- **A list entry is a pointer, never a copy.** It can point at an item, a topic, or a whole area, and it shows the address, so every to-do leads to where the real thing lives. "Raised beds" on Do next opens that topic with all its items.
- **Lists have their own spot.** A list can be global (Do next, a period's list) or pinned inside an area (the puppet theater's mending list).
- An item lives in one place and appears in many lists. Ticking it anywhere ticks it everywhere.
- Every period has a generated list, with its "left to do" and "finished" halves always current.

## States of something to do

A task, a routine, or a project topic is open, waiting (on a person or an event), or done. Its window adds to that: unscheduled, scheduled, someday, or slipped (the window closed before it was done). Archived is separate from all of these.

## Provenance

Every item shows the thoughts that formed it. A thought that becomes none of these can be moved from the Inbox to the trash.

## Archive and delete

- **Archive hides and keeps.** It is the normal way to remove something from view, and it applies to items, projects, and whole areas. A thought is never archived.
- **Delete moves to the trash.** It applies to thoughts in the Inbox too, and restoring one puts it back there. Emptying the trash is a separate, deliberate act. It removes the rows for good, with the thoughts filed under them, and their text leaves the history too. It cannot be undone.
- **Everything else can be undone.** Every change is an event in a log, which holds the row before and after.
- **Scrub removes a secret.** If a password or key is captured by mistake, the user can scrub it: the text in the thought and in its history is replaced with a "scrubbed" mark, and the log records that a scrub happened. Other places that hold the same text can be chosen with it. Only the user can scrub, never an agent. See [sync.md](sync.md).

## The area's page

An area is shown as a page: its topics, their items in order, and short prose. Prose is a field of a topic, so the structure survives.
