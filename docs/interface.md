# Interface

Navigation on the left, areas in the center, content laid out by topic. The same data is shown through several views; the data and the tree stay the same when the view changes.

## Frame (always present)

- **Navigation:** Do next, Timeline, What changed, Inbox (with its count), Lists, By type, then the areas grouped as current, reference, and archived, and Trash and Settings at the foot. Archived is a flag, not a state: an archived area shows in the archived group, and returns to its current or reference group when restored.
- **Capture:** one key on desktop, one tap on Android, from any view.
- **Search:** across every node and every original thought.
- **Addresses:** a node shows where it lives (`Area › Topic › Item`), and each part leads there.

## Views

| View | Shows | Used for |
|---|---|---|
| **Do next** | Today's list and the candidates | Starting the day |
| **Timeline** | Past and future across periods, grouped by area | Seeing when things happen |
| **What changed** | What was added, finished, and slipped in a week, and what agents did | Looking back, undoing an agent's batch |
| **Inbox** | Thoughts with no place yet, each with its closest match | Getting to zero |
| **Lists** | Saved lists, global or pinned to an area, and each period's list | Master checklists |
| **By type** | Every person, date, link, or open task across the tree | Looking things up |
| **Areas** | Cards for every area, with counts of open items and what is scheduled | The overview |
| **Area page** | One area laid out as topics with their items in order | Reading and working inside one area |
| **Tree** | The whole tree in columns: areas, then the chosen area's topics, then the chosen topic's items | Moving fast, reordering, moving items between topics and areas |
| **Trash** | What was deleted, until the trash is emptied | Restoring, deleting for good |

## Item detail

Opens beside any view. Shows the type's fields, notes, window, deadline, links, the original thoughts it came from, how often it came back, and its history.

## Working in the tree

- Drag to reorder topics and items, or use the arrows or keys.
- Move an item to another topic or area.
- Promote an item to a topic, or a topic to an area, and the reverse.
- Select several items and schedule, move, or archive them together.
- On desktop, everything can be done from the keyboard. The keys are listed in [packages/web/README.md](../packages/web/README.md).

## Settings

- Whether the timeline opens where it was left or around today.
- The Do next limit.
- The time zone, the theme, the devices, the server's address, and the device token.
- In the Linux app, the agent tools and their local secret.

Shorthand has no screen. It is added and removed through the server's HTTP API (`/aliases`).

## Density

The app is dense on purpose. Counts, states, windows, and addresses are visible without opening things. Complexity is handled with consistent structure and good defaults, not by hiding features.

## Phone

The same data, one column at a time. The tree becomes drill-down: areas, then topics, then items. Capture and Do next are the two fastest paths.
