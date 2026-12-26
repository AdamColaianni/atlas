/**
 * The database schema, as a list of versioned migrations. A migration is
 * never edited after it has shipped; changes are added as a new entry.
 */

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  /**
   * Set when the migration rebuilds tables that others point at. The runner
   * then turns foreign keys off around it and checks them all before commit.
   */
  readonly rebuildsTables?: boolean;
}

const NO_WINDOW_DATES = `window_start IS NULL AND window_end IS NULL`;
const NO_PERIOD = `period_id IS NULL`;
const NO_RELATIVE = `relative_to IS NULL AND relative_days IS NULL`;

const initial = `
CREATE TABLE periods (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL CHECK (length(trim(title)) > 0),
  start_date  TEXT NOT NULL CHECK (start_date IS date(start_date)),
  end_date    TEXT NOT NULL CHECK (end_date IS date(end_date)),
  archived_at TEXT,
  CHECK (start_date <= end_date)
) STRICT;

CREATE TABLE markers (
  id          TEXT PRIMARY KEY,
  external_id TEXT NOT NULL,
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  start_at    TEXT NOT NULL CHECK (date(start_at) IS NOT NULL),
  end_at      TEXT CHECK (end_at IS NULL OR date(end_at) IS NOT NULL),
  UNIQUE (source, external_id)
) STRICT;

CREATE TABLE nodes (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('area', 'topic', 'item')),
  parent_id     TEXT REFERENCES nodes (id),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  body          TEXT,
  position      TEXT NOT NULL,
  area_state    TEXT CHECK (area_state IN ('current', 'reference', 'archive')),
  area_kind     TEXT CHECK (area_kind IN ('role', 'asset', 'area', 'work', 'reference', 'period')),
  is_project    INTEGER CHECK (is_project IN (0, 1)),
  default_type  TEXT CHECK (default_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  item_type     TEXT CHECK (item_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  fields        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(fields) AND json_type(fields) = 'object'),
  status        TEXT CHECK (status IN ('open', 'waiting', 'done')),
  done_at       TEXT,
  window_kind   TEXT CHECK (window_kind IN ('day', 'week', 'month', 'period', 'relative', 'someday')),
  window_start  TEXT,
  window_end    TEXT,
  period_id     TEXT REFERENCES periods (id),
  relative_to   TEXT REFERENCES markers (id),
  relative_days INTEGER,
  deadline      TEXT CHECK (deadline IS NULL OR deadline IS date(deadline)),
  repeat_count  INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0),
  slip_count    INTEGER NOT NULL DEFAULT 0 CHECK (slip_count >= 0),
  privacy       TEXT CHECK (privacy IN ('any', 'local', 'none')),
  archived_at   TEXT,
  trashed_at    TEXT,
  merged_into   TEXT REFERENCES nodes (id),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,

  -- Rule 1: depth. An area has no parent; everything else has one.
  CONSTRAINT area_has_no_parent CHECK ((kind = 'area') = (parent_id IS NULL)),
  -- Rule 2: each kind carries only its own columns.
  CONSTRAINT area_columns CHECK ((kind = 'area') = (area_state IS NOT NULL) AND (kind = 'area') = (area_kind IS NOT NULL)),
  CONSTRAINT topic_columns CHECK ((kind = 'topic') = (is_project IS NOT NULL) AND (kind = 'topic' OR default_type IS NULL)),
  CONSTRAINT item_columns CHECK ((kind = 'item') = (item_type IS NOT NULL)),
  -- Status belongs to things to do: tasks, routines, and project topics.
  CONSTRAINT status_only_on_things_to_do CHECK (
    (status IS NOT NULL) = (
      (kind = 'item' AND item_type IS NOT NULL AND item_type IN ('task', 'routine'))
      OR (kind = 'topic' AND is_project IS 1)
    )
  ),
  CONSTRAINT done_at_matches_status CHECK ((status IS 'done') = (done_at IS NOT NULL)),
  CONSTRAINT routine_stays_open CHECK (NOT (item_type IS 'routine' AND status IS 'done')),
  -- An archived area is in the archive state, and the reverse.
  CONSTRAINT archived_area_state CHECK (kind <> 'area' OR (area_state IS 'archive') = (archived_at IS NOT NULL)),
  CONSTRAINT not_merged_into_self CHECK (merged_into IS NOT id),
  -- Rule 4: a window with a kind has consistent dates.
  CONSTRAINT window_shape CHECK (
    CASE COALESCE(window_kind, 'none')
      WHEN 'none' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'someday' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'day' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS window_start
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'week' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS date(window_start, '+6 days')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'month' THEN window_start IS NOT NULL AND window_start IS date(window_start, 'start of month')
        AND window_end IS date(window_start, '+1 month', '-1 day')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'period' THEN period_id IS NOT NULL AND ${NO_WINDOW_DATES} AND ${NO_RELATIVE}
      WHEN 'relative' THEN relative_to IS NOT NULL AND relative_days IS NOT NULL AND relative_days > 0
        AND ${NO_WINDOW_DATES} AND ${NO_PERIOD}
      ELSE 0
    END
  )
) STRICT;

CREATE INDEX nodes_by_parent ON nodes (parent_id, position);
CREATE INDEX nodes_by_period ON nodes (period_id) WHERE period_id IS NOT NULL;
CREATE INDEX nodes_by_status ON nodes (status) WHERE status IS NOT NULL;
CREATE INDEX nodes_by_item_type ON nodes (item_type) WHERE item_type IS NOT NULL;
CREATE INDEX nodes_by_done_at ON nodes (done_at) WHERE done_at IS NOT NULL;
CREATE INDEX nodes_trashed ON nodes (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX nodes_merged ON nodes (merged_into) WHERE merged_into IS NOT NULL;

-- Rule 1, the half a CHECK cannot see: a topic's parent is an area and an
-- item's parent is a topic.
CREATE TRIGGER nodes_parent_kind_insert BEFORE INSERT ON nodes
WHEN NEW.kind <> 'area'
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.parent_id)
    IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
END;

CREATE TRIGGER nodes_parent_kind_update BEFORE UPDATE OF parent_id, kind ON nodes
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> 'area'
    AND (SELECT kind FROM nodes WHERE id = NEW.parent_id)
      IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> OLD.kind
    AND EXISTS (SELECT 1 FROM nodes WHERE parent_id = OLD.id);
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE NEW.kind <> 'item'
    AND EXISTS (SELECT 1 FROM steps WHERE item_id = OLD.id);
END;

CREATE TABLE steps (
  id         TEXT PRIMARY KEY,
  item_id    TEXT NOT NULL REFERENCES nodes (id),
  title      TEXT NOT NULL CHECK (length(trim(title)) > 0),
  done_at    TEXT,
  position   TEXT NOT NULL,
  -- A removed step is kept until the trash is emptied, because nothing is
  -- hard-deleted before that.
  removed_at TEXT
) STRICT;

CREATE INDEX steps_by_item ON steps (item_id, position);

CREATE TRIGGER steps_item_kind_insert BEFORE INSERT ON steps
BEGIN
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.item_id) IS NOT 'item';
END;

CREATE TRIGGER steps_item_kind_update BEFORE UPDATE OF item_id ON steps
BEGIN
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.item_id) IS NOT 'item';
END;

CREATE TABLE thoughts (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
  captured_at TEXT NOT NULL,
  device      TEXT,
  source      TEXT NOT NULL CHECK (source IN ('app', 'signal', 'import', 'agent')),
  status      TEXT NOT NULL CHECK (status IN ('inbox', 'resolved', 'archived')),
  resolution  TEXT CHECK (resolution IN ('same', 'part', 'related', 'new', 'archived')),
  node_id     TEXT REFERENCES nodes (id),
  step_id     TEXT REFERENCES steps (id),
  CONSTRAINT resolution_matches_status CHECK (
    CASE status
      WHEN 'inbox' THEN resolution IS NULL AND node_id IS NULL AND step_id IS NULL
      WHEN 'resolved' THEN resolution IN ('same', 'part', 'related', 'new') AND node_id IS NOT NULL
      WHEN 'archived' THEN resolution IS 'archived' AND node_id IS NULL AND step_id IS NULL
      ELSE 0
    END
  ),
  CONSTRAINT step_only_for_part CHECK (step_id IS NULL OR resolution IS 'part')
) STRICT;

CREATE INDEX thoughts_by_status ON thoughts (status, captured_at);
CREATE INDEX thoughts_by_node ON thoughts (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX thoughts_by_step ON thoughts (step_id) WHERE step_id IS NOT NULL;

CREATE TABLE routine_log (
  id      TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES nodes (id),
  done_at TEXT NOT NULL
) STRICT;

CREATE INDEX routine_log_by_item ON routine_log (item_id, done_at);

CREATE TABLE lists (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL CHECK (length(trim(title)) > 0),
  kind        TEXT NOT NULL CHECK (kind IN ('manual', 'rule', 'period', 'system')),
  rule        TEXT CHECK (rule IS NULL OR (json_valid(rule) AND json_type(rule) = 'object')),
  area_id     TEXT REFERENCES nodes (id),
  period_id   TEXT REFERENCES periods (id),
  settings    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings) AND json_type(settings) = 'object'),
  archived_at TEXT,
  CONSTRAINT rule_only_on_rule_lists CHECK ((kind = 'rule') = (rule IS NOT NULL)),
  CONSTRAINT period_only_on_period_lists CHECK ((kind = 'period') = (period_id IS NOT NULL))
) STRICT;

-- Do next is the one system list. Each period has one list.
CREATE UNIQUE INDEX lists_one_system ON lists (kind) WHERE kind = 'system';
CREATE UNIQUE INDEX lists_one_per_period ON lists (period_id) WHERE period_id IS NOT NULL;
CREATE INDEX lists_by_area ON lists (area_id) WHERE area_id IS NOT NULL;

CREATE TABLE list_entries (
  list_id  TEXT NOT NULL REFERENCES lists (id),
  node_id  TEXT NOT NULL REFERENCES nodes (id),
  position TEXT NOT NULL,
  added_at TEXT NOT NULL,
  note     TEXT,
  PRIMARY KEY (list_id, node_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX list_entries_by_node ON list_entries (node_id);
CREATE INDEX list_entries_by_position ON list_entries (list_id, position);

CREATE TABLE links (
  id        TEXT PRIMARY KEY,
  from_node TEXT NOT NULL REFERENCES nodes (id),
  to_kind   TEXT NOT NULL CHECK (to_kind IN ('node', 'url', 'folder', 'repo', 'person', 'marker', 'thread')),
  to_ref    TEXT NOT NULL CHECK (length(to_ref) > 0),
  label     TEXT,
  UNIQUE (from_node, to_kind, to_ref),
  CHECK (NOT (to_kind IN ('node', 'person') AND to_ref = from_node))
) STRICT;

CREATE INDEX links_by_target ON links (to_kind, to_ref);

CREATE TABLE attachments (
  id         TEXT PRIMARY KEY,
  thought_id TEXT REFERENCES thoughts (id),
  node_id    TEXT REFERENCES nodes (id),
  filename   TEXT NOT NULL,
  mime       TEXT NOT NULL,
  sha256     TEXT NOT NULL CHECK (length(sha256) = 64),
  path       TEXT NOT NULL,
  CONSTRAINT belongs_to_one CHECK ((thought_id IS NULL) <> (node_id IS NULL))
) STRICT;

CREATE INDEX attachments_by_node ON attachments (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX attachments_by_thought ON attachments (thought_id) WHERE thought_id IS NOT NULL;

CREATE TABLE batches (
  id         TEXT PRIMARY KEY,
  actor      TEXT NOT NULL,
  summary    TEXT NOT NULL,
  started_at TEXT NOT NULL,
  undone_at  TEXT
) STRICT;

CREATE TABLE events (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  id        TEXT NOT NULL UNIQUE,
  at        TEXT NOT NULL,
  actor     TEXT NOT NULL,
  batch_id  TEXT REFERENCES batches (id),
  -- The rows written by one operation call share an op_id, which is what
  -- makes a single operation undoable without a batch.
  op_id     TEXT NOT NULL,
  op        TEXT NOT NULL,
  entity    TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before    TEXT CHECK (before IS NULL OR json_valid(before)),
  after     TEXT CHECK (after IS NULL OR json_valid(after)),
  CHECK (before IS NOT NULL OR after IS NOT NULL)
) STRICT;

CREATE INDEX events_by_entity ON events (entity, entity_id, seq);
CREATE INDEX events_by_batch ON events (batch_id, seq) WHERE batch_id IS NOT NULL;
CREATE INDEX events_by_op ON events (op_id, seq);

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'atlas:events_append_only');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'atlas:events_append_only');
END;

CREATE TABLE aliases (
  term      TEXT NOT NULL CHECK (length(term) > 0 AND term = lower(term)),
  expansion TEXT NOT NULL CHECK (length(expansion) > 0 AND expansion = lower(expansion)),
  PRIMARY KEY (term, expansion)
) STRICT, WITHOUT ROWID;

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value))
) STRICT, WITHOUT ROWID;

-- Full-text search over node titles, node bodies, and thought text.
-- search_docs gives each node and thought a stable integer row for FTS5.
CREATE TABLE search_docs (
  doc_id INTEGER PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('node', 'thought')),
  ref_id TEXT NOT NULL,
  UNIQUE (kind, ref_id)
) STRICT;

CREATE VIRTUAL TABLE search USING fts5 (
  title, body,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3 4'
);

CREATE VIRTUAL TABLE search_vocab USING fts5vocab (search, row);

CREATE TRIGGER search_node_insert AFTER INSERT ON nodes
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('node', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_update AFTER UPDATE OF title, body ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_delete AFTER DELETE ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id;
END;

CREATE TRIGGER search_thought_insert AFTER INSERT ON thoughts
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('thought', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_update AFTER UPDATE OF text ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_delete AFTER DELETE ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id;
END;

-- Every node with what it inherits from its place in the tree: its address,
-- whether an ancestor hides it, its effective privacy, and the dates of its
-- window once a period or a marker has been followed.
CREATE VIEW node_view AS
SELECT
  n.*,
  CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
  CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
  CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
  CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
  CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
  (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
  (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
  COALESCE(n.privacy, p.privacy, g.privacy, 'any') AS effective_privacy,
  CASE n.window_kind
    WHEN 'period' THEN pe.start_date
    WHEN 'relative' THEN date(m.start_at, '-' || n.relative_days || ' days')
    ELSE n.window_start
  END AS effective_start,
  CASE n.window_kind
    WHEN 'period' THEN pe.end_date
    WHEN 'relative' THEN date(m.start_at, '-1 day')
    ELSE n.window_end
  END AS effective_end
FROM nodes n
LEFT JOIN nodes p ON p.id = n.parent_id
LEFT JOIN nodes g ON g.id = p.parent_id
LEFT JOIN periods pe ON pe.id = n.period_id
LEFT JOIN markers m ON m.id = n.relative_to;
`;

/**
 * Version 2. The view gains what an item takes from its topic's window, and
 * the server's devices get a table.
 *
 * - `topic_window_start`, `topic_window_end`, `topic_is_project`: the dates
 *   of the topic an item sits in, after following a period or a marker.
 * - `inherited_start`, `inherited_end`: set on an unfinished thing to do that
 *   has no window of its own and sits in a project topic that has dates.
 * - `window_outside_topic`: the item's own dates reach outside its topic's.
 */
const inheritedWindowsAndDevices = `
DROP VIEW node_view;

CREATE VIEW node_view AS
SELECT
  b.*,
  CASE WHEN b.inherits = 1 THEN b.topic_window_start END AS inherited_start,
  CASE WHEN b.inherits = 1 THEN b.topic_window_end END AS inherited_end,
  (b.kind = 'item'
    AND b.effective_start IS NOT NULL AND b.effective_end IS NOT NULL
    AND b.topic_window_start IS NOT NULL AND b.topic_window_end IS NOT NULL
    AND (b.effective_start < b.topic_window_start OR b.effective_end > b.topic_window_end)
  ) AS window_outside_topic
FROM (
  SELECT
    n.*,
    CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
    CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
    CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
    CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
    CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
    (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
    (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
    COALESCE(n.privacy, p.privacy, g.privacy, 'any') AS effective_privacy,
    CASE n.window_kind
      WHEN 'period' THEN pe.start_date
      WHEN 'relative' THEN date(m.start_at, '-' || n.relative_days || ' days')
      ELSE n.window_start
    END AS effective_start,
    CASE n.window_kind
      WHEN 'period' THEN pe.end_date
      WHEN 'relative' THEN date(m.start_at, '-1 day')
      ELSE n.window_end
    END AS effective_end,
    CASE WHEN n.kind = 'item' THEN p.is_project END AS topic_is_project,
    CASE WHEN n.kind = 'item' THEN
      CASE p.window_kind
        WHEN 'period' THEN ppe.start_date
        WHEN 'relative' THEN date(pm.start_at, '-' || p.relative_days || ' days')
        ELSE p.window_start
      END
    END AS topic_window_start,
    CASE WHEN n.kind = 'item' THEN
      CASE p.window_kind
        WHEN 'period' THEN ppe.end_date
        WHEN 'relative' THEN date(pm.start_at, '-1 day')
        ELSE p.window_end
      END
    END AS topic_window_end,
    (n.kind = 'item' AND n.window_kind IS NULL AND n.status IN ('open', 'waiting')
      AND p.is_project IS 1
      AND CASE p.window_kind WHEN 'period' THEN ppe.start_date WHEN 'relative' THEN pm.start_at ELSE p.window_start END IS NOT NULL
    ) AS inherits
  FROM nodes n
  LEFT JOIN nodes p ON p.id = n.parent_id
  LEFT JOIN nodes g ON g.id = p.parent_id
  LEFT JOIN periods pe ON pe.id = n.period_id
  LEFT JOIN markers m ON m.id = n.relative_to
  LEFT JOIN periods ppe ON ppe.id = p.period_id
  LEFT JOIN markers pm ON pm.id = p.relative_to
) b;

-- One row for each client allowed to call the server. Only a hash of the
-- token is kept. A revoked device stays as a record.
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (length(name) > 0 AND name = lower(name) AND name NOT GLOB '*[^a-z0-9_-]*'),
  kind         TEXT NOT NULL CHECK (kind IN ('desktop', 'phone', 'agent')),
  viewer       TEXT NOT NULL CHECK (viewer IN ('user', 'local-agent', 'remote-agent')),
  token_hash   TEXT NOT NULL CHECK (length(token_hash) = 64),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at   TEXT,
  -- An agent reads as an agent; a desktop or phone reads as the user.
  CONSTRAINT agent_reads_as_agent CHECK ((kind = 'agent') = (viewer <> 'user'))
) STRICT;

-- A name can be reused once the device that had it is revoked.
CREATE UNIQUE INDEX devices_active_name ON devices (name) WHERE revoked_at IS NULL;
`;


/**
 * The date a relative window counts back from, for the node aliased `a`
 * (with its parent `ap` and grandparent `ag`): its deadline, else, for a
 * `date` item, the `date` in its fields. Null when the anchor is trashed
 * (itself or above), merged away, or has no date, so the window has no dates.
 */
function anchorDate(a: string, ap: string, ag: string): string {
  const fieldDate = `json_extract(${a}.fields, '$.date')`;
  return `CASE WHEN ${a}.id IS NOT NULL AND ${a}.trashed_at IS NULL AND ${ap}.trashed_at IS NULL AND ${ag}.trashed_at IS NULL
      AND ${a}.merged_into IS NULL
    THEN COALESCE(${a}.deadline, CASE WHEN ${a}.item_type = 'date' AND ${fieldDate} IS date(${fieldDate}) THEN ${fieldDate} END)
  END`;
}

/**
 * Version 3.
 *
 * - Calendar markers are gone: the `markers` table, the `marker` link kind,
 *   and relative windows that pointed at a marker (cleared here).
 * - A relative window is anchored on a node: `relative_to` points at
 *   `nodes`, and the window is the `relative_days` days ending the day before
 *   the anchor's date (its deadline, else a `date` item's `fields.date`).
 * - Effective privacy is the strictest of the node's own value and every
 *   ancestor's, so an open item under a private topic stays private.
 * - Thoughts get their own `privacy`, and `signal` leaves the sources
 *   (thoughts that had it become `import`).
 *
 * Dropping the markers, the links to markers, and the relative windows that
 * pointed at a marker loses those rows. The event log keeps what they held,
 * and undo refuses an event for the `markers` table with `undo_conflict`.
 */
const nodeAnchorsAndPrivacy = `
DROP VIEW node_view;

CREATE TABLE nodes_new (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('area', 'topic', 'item')),
  parent_id     TEXT REFERENCES nodes (id),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  body          TEXT,
  position      TEXT NOT NULL,
  area_state    TEXT CHECK (area_state IN ('current', 'reference', 'archive')),
  area_kind     TEXT CHECK (area_kind IN ('role', 'asset', 'area', 'work', 'reference', 'period')),
  is_project    INTEGER CHECK (is_project IN (0, 1)),
  default_type  TEXT CHECK (default_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  item_type     TEXT CHECK (item_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  fields        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(fields) AND json_type(fields) = 'object'),
  status        TEXT CHECK (status IN ('open', 'waiting', 'done')),
  done_at       TEXT,
  window_kind   TEXT CHECK (window_kind IN ('day', 'week', 'month', 'period', 'relative', 'someday')),
  window_start  TEXT,
  window_end    TEXT,
  period_id     TEXT REFERENCES periods (id),
  relative_to   TEXT REFERENCES nodes (id),
  relative_days INTEGER,
  deadline      TEXT CHECK (deadline IS NULL OR deadline IS date(deadline)),
  repeat_count  INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0),
  slip_count    INTEGER NOT NULL DEFAULT 0 CHECK (slip_count >= 0),
  privacy       TEXT CHECK (privacy IN ('any', 'local', 'none')),
  archived_at   TEXT,
  trashed_at    TEXT,
  merged_into   TEXT REFERENCES nodes (id),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,

  CONSTRAINT area_has_no_parent CHECK ((kind = 'area') = (parent_id IS NULL)),
  CONSTRAINT area_columns CHECK ((kind = 'area') = (area_state IS NOT NULL) AND (kind = 'area') = (area_kind IS NOT NULL)),
  CONSTRAINT topic_columns CHECK ((kind = 'topic') = (is_project IS NOT NULL) AND (kind = 'topic' OR default_type IS NULL)),
  CONSTRAINT item_columns CHECK ((kind = 'item') = (item_type IS NOT NULL)),
  CONSTRAINT status_only_on_things_to_do CHECK (
    (status IS NOT NULL) = (
      (kind = 'item' AND item_type IS NOT NULL AND item_type IN ('task', 'routine'))
      OR (kind = 'topic' AND is_project IS 1)
    )
  ),
  CONSTRAINT done_at_matches_status CHECK ((status IS 'done') = (done_at IS NOT NULL)),
  CONSTRAINT routine_stays_open CHECK (NOT (item_type IS 'routine' AND status IS 'done')),
  CONSTRAINT archived_area_state CHECK (kind <> 'area' OR (area_state IS 'archive') = (archived_at IS NOT NULL)),
  CONSTRAINT not_merged_into_self CHECK (merged_into IS NOT id),
  CONSTRAINT not_anchored_on_self CHECK (relative_to IS NOT id),
  CONSTRAINT window_shape CHECK (
    CASE COALESCE(window_kind, 'none')
      WHEN 'none' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'someday' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'day' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS window_start
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'week' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS date(window_start, '+6 days')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'month' THEN window_start IS NOT NULL AND window_start IS date(window_start, 'start of month')
        AND window_end IS date(window_start, '+1 month', '-1 day')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'period' THEN period_id IS NOT NULL AND ${NO_WINDOW_DATES} AND ${NO_RELATIVE}
      WHEN 'relative' THEN relative_to IS NOT NULL AND relative_days IS NOT NULL AND relative_days > 0
        AND ${NO_WINDOW_DATES} AND ${NO_PERIOD}
      ELSE 0
    END
  )
) STRICT;

INSERT INTO nodes_new (rowid, id, kind, parent_id, title, body, position, area_state, area_kind, is_project, default_type,
  item_type, fields, status, done_at, window_kind, window_start, window_end, period_id, relative_to, relative_days, deadline,
  repeat_count, slip_count, privacy, archived_at, trashed_at, merged_into, created_at, updated_at)
SELECT rowid, id, kind, parent_id, title, body, position, area_state, area_kind, is_project, default_type,
  item_type, fields, status, done_at,
  CASE WHEN window_kind = 'relative' THEN NULL ELSE window_kind END,
  window_start, window_end, period_id, NULL, NULL, deadline,
  repeat_count, slip_count, privacy, archived_at, trashed_at, merged_into, created_at, updated_at
FROM nodes;

DROP TABLE nodes;
ALTER TABLE nodes_new RENAME TO nodes;

CREATE INDEX nodes_by_parent ON nodes (parent_id, position);
CREATE INDEX nodes_by_period ON nodes (period_id) WHERE period_id IS NOT NULL;
CREATE INDEX nodes_by_anchor ON nodes (relative_to) WHERE relative_to IS NOT NULL;
CREATE INDEX nodes_by_status ON nodes (status) WHERE status IS NOT NULL;
CREATE INDEX nodes_by_item_type ON nodes (item_type) WHERE item_type IS NOT NULL;
CREATE INDEX nodes_by_done_at ON nodes (done_at) WHERE done_at IS NOT NULL;
CREATE INDEX nodes_trashed ON nodes (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX nodes_merged ON nodes (merged_into) WHERE merged_into IS NOT NULL;

CREATE TRIGGER nodes_parent_kind_insert BEFORE INSERT ON nodes
WHEN NEW.kind <> 'area'
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.parent_id)
    IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
END;

CREATE TRIGGER nodes_parent_kind_update BEFORE UPDATE OF parent_id, kind ON nodes
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> 'area'
    AND (SELECT kind FROM nodes WHERE id = NEW.parent_id)
      IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> OLD.kind
    AND EXISTS (SELECT 1 FROM nodes WHERE parent_id = OLD.id);
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE NEW.kind <> 'item'
    AND EXISTS (SELECT 1 FROM steps WHERE item_id = OLD.id);
END;

CREATE TRIGGER search_node_insert AFTER INSERT ON nodes
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('node', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_update AFTER UPDATE OF title, body ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_delete AFTER DELETE ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id;
END;

CREATE TABLE thoughts_new (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
  captured_at TEXT NOT NULL,
  device      TEXT,
  source      TEXT NOT NULL CHECK (source IN ('app', 'import', 'agent')),
  status      TEXT NOT NULL CHECK (status IN ('inbox', 'resolved', 'archived')),
  resolution  TEXT CHECK (resolution IN ('same', 'part', 'related', 'new', 'archived')),
  node_id     TEXT REFERENCES nodes (id),
  step_id     TEXT REFERENCES steps (id),
  -- Which agents may read it. Null means any; the node it is filed under can make it stricter.
  privacy     TEXT CHECK (privacy IN ('any', 'local', 'none')),
  CONSTRAINT resolution_matches_status CHECK (
    CASE status
      WHEN 'inbox' THEN resolution IS NULL AND node_id IS NULL AND step_id IS NULL
      WHEN 'resolved' THEN resolution IN ('same', 'part', 'related', 'new') AND node_id IS NOT NULL
      WHEN 'archived' THEN resolution IS 'archived' AND node_id IS NULL AND step_id IS NULL
      ELSE 0
    END
  ),
  CONSTRAINT step_only_for_part CHECK (step_id IS NULL OR resolution IS 'part')
) STRICT;

INSERT INTO thoughts_new (rowid, id, text, captured_at, device, source, status, resolution, node_id, step_id, privacy)
SELECT rowid, id, text, captured_at, device, CASE WHEN source = 'signal' THEN 'import' ELSE source END,
  status, resolution, node_id, step_id, NULL
FROM thoughts;

DROP TABLE thoughts;
ALTER TABLE thoughts_new RENAME TO thoughts;

CREATE INDEX thoughts_by_status ON thoughts (status, captured_at);
CREATE INDEX thoughts_by_node ON thoughts (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX thoughts_by_step ON thoughts (step_id) WHERE step_id IS NOT NULL;

CREATE TRIGGER search_thought_insert AFTER INSERT ON thoughts
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('thought', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_update AFTER UPDATE OF text ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_delete AFTER DELETE ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id;
END;

CREATE TABLE links_new (
  id        TEXT PRIMARY KEY,
  from_node TEXT NOT NULL REFERENCES nodes (id),
  to_kind   TEXT NOT NULL CHECK (to_kind IN ('node', 'url', 'folder', 'repo', 'person', 'thread')),
  to_ref    TEXT NOT NULL CHECK (length(to_ref) > 0),
  label     TEXT,
  UNIQUE (from_node, to_kind, to_ref),
  CHECK (NOT (to_kind IN ('node', 'person') AND to_ref = from_node))
) STRICT;

INSERT INTO links_new (rowid, id, from_node, to_kind, to_ref, label)
SELECT rowid, id, from_node, to_kind, to_ref, label FROM links WHERE to_kind <> 'marker';

DROP TABLE links;
ALTER TABLE links_new RENAME TO links;
CREATE INDEX links_by_target ON links (to_kind, to_ref);

DROP TABLE markers;

-- Every node with what it inherits from its place in the tree: its address,
-- whether an ancestor hides it, its effective privacy (the strictest along
-- the path), and the dates of its window once a period or an anchor node has
-- been followed. Items also get their topic's dates and what they inherit.
CREATE VIEW node_view AS
SELECT
  b.*,
  CASE WHEN b.inherits = 1 THEN b.topic_window_start END AS inherited_start,
  CASE WHEN b.inherits = 1 THEN b.topic_window_end END AS inherited_end,
  (b.kind = 'item'
    AND b.effective_start IS NOT NULL AND b.effective_end IS NOT NULL
    AND b.topic_window_start IS NOT NULL AND b.topic_window_end IS NOT NULL
    AND (b.effective_start < b.topic_window_start OR b.effective_end > b.topic_window_end)
  ) AS window_outside_topic
FROM (
  SELECT
    c.*,
    CASE c.window_kind
      WHEN 'period' THEN c.period_start
      WHEN 'relative' THEN date(c.anchor_date, '-' || c.relative_days || ' days')
      ELSE c.window_start
    END AS effective_start,
    CASE c.window_kind
      WHEN 'period' THEN c.period_end
      WHEN 'relative' THEN date(c.anchor_date, '-1 day')
      ELSE c.window_end
    END AS effective_end,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN date(c.p_anchor_date, '-' || c.p_relative_days || ' days')
        ELSE c.p_window_start
      END
    END AS topic_window_start,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_end
        WHEN 'relative' THEN date(c.p_anchor_date, '-1 day')
        ELSE c.p_window_end
      END
    END AS topic_window_end,
    (c.kind = 'item' AND c.window_kind IS NULL AND c.status IN ('open', 'waiting')
      AND c.topic_is_project IS 1
      AND CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN c.p_anchor_date
        ELSE c.p_window_start
      END IS NOT NULL
    ) AS inherits
  FROM (
    SELECT
      n.*,
      CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
      CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
      CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
      CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
      CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
      (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
      (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
      CASE
        WHEN 'none' IN (n.privacy, p.privacy, g.privacy) THEN 'none'
        WHEN 'local' IN (n.privacy, p.privacy, g.privacy) THEN 'local'
        ELSE 'any'
      END AS effective_privacy,
      CASE WHEN n.kind = 'item' THEN p.is_project END AS topic_is_project,
      pe.start_date AS period_start,
      pe.end_date AS period_end,
      ${anchorDate('a', 'ap', 'ag')} AS anchor_date,
      p.window_kind AS p_window_kind,
      p.window_start AS p_window_start,
      p.window_end AS p_window_end,
      p.relative_days AS p_relative_days,
      ppe.start_date AS p_period_start,
      ppe.end_date AS p_period_end,
      ${anchorDate('pa', 'pap', 'pag')} AS p_anchor_date
    FROM nodes n
    LEFT JOIN nodes p ON p.id = n.parent_id
    LEFT JOIN nodes g ON g.id = p.parent_id
    LEFT JOIN periods pe ON pe.id = n.period_id
    LEFT JOIN nodes a ON a.id = n.relative_to
    LEFT JOIN nodes ap ON ap.id = a.parent_id
    LEFT JOIN nodes ag ON ag.id = ap.parent_id
    LEFT JOIN periods ppe ON ppe.id = p.period_id
    LEFT JOIN nodes pa ON pa.id = p.relative_to
    LEFT JOIN nodes pap ON pap.id = pa.parent_id
    LEFT JOIN nodes pag ON pag.id = pap.parent_id
  ) c
) b;
`;

/**
 * Version 4.
 *
 * - Privacy has two levels: `any` (an agent may read it) and `none` (only
 *   the user). `local` becomes `none`, on nodes and on thoughts.
 * - The `import` thought source is gone; such thoughts become `app`.
 * - Devices are a desktop or a phone. An agent acts through the desktop and
 *   has no device of its own, so the `agent` kind and the `viewer` column go,
 *   and agent device rows are removed. The event log keeps their record.
 *
 * Removing agent devices and folding the `import` source into `app` loses
 * that distinction for good.
 */
const twoPrivacyLevels = `
DROP VIEW node_view;

CREATE TABLE nodes_new (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('area', 'topic', 'item')),
  parent_id     TEXT REFERENCES nodes (id),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  body          TEXT,
  position      TEXT NOT NULL,
  area_state    TEXT CHECK (area_state IN ('current', 'reference', 'archive')),
  area_kind     TEXT CHECK (area_kind IN ('role', 'asset', 'area', 'work', 'reference', 'period')),
  is_project    INTEGER CHECK (is_project IN (0, 1)),
  default_type  TEXT CHECK (default_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  item_type     TEXT CHECK (item_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  fields        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(fields) AND json_type(fields) = 'object'),
  status        TEXT CHECK (status IN ('open', 'waiting', 'done')),
  done_at       TEXT,
  window_kind   TEXT CHECK (window_kind IN ('day', 'week', 'month', 'period', 'relative', 'someday')),
  window_start  TEXT,
  window_end    TEXT,
  period_id     TEXT REFERENCES periods (id),
  relative_to   TEXT REFERENCES nodes (id),
  relative_days INTEGER,
  deadline      TEXT CHECK (deadline IS NULL OR deadline IS date(deadline)),
  repeat_count  INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0),
  slip_count    INTEGER NOT NULL DEFAULT 0 CHECK (slip_count >= 0),
  privacy       TEXT CHECK (privacy IN ('any', 'none')),
  archived_at   TEXT,
  trashed_at    TEXT,
  merged_into   TEXT REFERENCES nodes (id),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,

  CONSTRAINT area_has_no_parent CHECK ((kind = 'area') = (parent_id IS NULL)),
  CONSTRAINT area_columns CHECK ((kind = 'area') = (area_state IS NOT NULL) AND (kind = 'area') = (area_kind IS NOT NULL)),
  CONSTRAINT topic_columns CHECK ((kind = 'topic') = (is_project IS NOT NULL) AND (kind = 'topic' OR default_type IS NULL)),
  CONSTRAINT item_columns CHECK ((kind = 'item') = (item_type IS NOT NULL)),
  CONSTRAINT status_only_on_things_to_do CHECK (
    (status IS NOT NULL) = (
      (kind = 'item' AND item_type IS NOT NULL AND item_type IN ('task', 'routine'))
      OR (kind = 'topic' AND is_project IS 1)
    )
  ),
  CONSTRAINT done_at_matches_status CHECK ((status IS 'done') = (done_at IS NOT NULL)),
  CONSTRAINT routine_stays_open CHECK (NOT (item_type IS 'routine' AND status IS 'done')),
  CONSTRAINT archived_area_state CHECK (kind <> 'area' OR (area_state IS 'archive') = (archived_at IS NOT NULL)),
  CONSTRAINT not_merged_into_self CHECK (merged_into IS NOT id),
  CONSTRAINT not_anchored_on_self CHECK (relative_to IS NOT id),
  CONSTRAINT window_shape CHECK (
    CASE COALESCE(window_kind, 'none')
      WHEN 'none' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'someday' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'day' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS window_start
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'week' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS date(window_start, '+6 days')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'month' THEN window_start IS NOT NULL AND window_start IS date(window_start, 'start of month')
        AND window_end IS date(window_start, '+1 month', '-1 day')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'period' THEN period_id IS NOT NULL AND ${NO_WINDOW_DATES} AND ${NO_RELATIVE}
      WHEN 'relative' THEN relative_to IS NOT NULL AND relative_days IS NOT NULL AND relative_days > 0
        AND ${NO_WINDOW_DATES} AND ${NO_PERIOD}
      ELSE 0
    END
  )
) STRICT;

INSERT INTO nodes_new (rowid, id, kind, parent_id, title, body, position, area_state, area_kind, is_project, default_type,
  item_type, fields, status, done_at, window_kind, window_start, window_end, period_id, relative_to, relative_days, deadline,
  repeat_count, slip_count, privacy, archived_at, trashed_at, merged_into, created_at, updated_at)
SELECT rowid, id, kind, parent_id, title, body, position, area_state, area_kind, is_project, default_type,
  item_type, fields, status, done_at, window_kind, window_start, window_end, period_id, relative_to, relative_days, deadline,
  repeat_count, slip_count, CASE WHEN privacy = 'local' THEN 'none' ELSE privacy END, archived_at, trashed_at, merged_into,
  created_at, updated_at
FROM nodes;

DROP TABLE nodes;
ALTER TABLE nodes_new RENAME TO nodes;

CREATE INDEX nodes_by_parent ON nodes (parent_id, position);
CREATE INDEX nodes_by_period ON nodes (period_id) WHERE period_id IS NOT NULL;
CREATE INDEX nodes_by_anchor ON nodes (relative_to) WHERE relative_to IS NOT NULL;
CREATE INDEX nodes_by_status ON nodes (status) WHERE status IS NOT NULL;
CREATE INDEX nodes_by_item_type ON nodes (item_type) WHERE item_type IS NOT NULL;
CREATE INDEX nodes_by_done_at ON nodes (done_at) WHERE done_at IS NOT NULL;
CREATE INDEX nodes_trashed ON nodes (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX nodes_merged ON nodes (merged_into) WHERE merged_into IS NOT NULL;

CREATE TRIGGER nodes_parent_kind_insert BEFORE INSERT ON nodes
WHEN NEW.kind <> 'area'
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.parent_id)
    IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
END;

CREATE TRIGGER nodes_parent_kind_update BEFORE UPDATE OF parent_id, kind ON nodes
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> 'area'
    AND (SELECT kind FROM nodes WHERE id = NEW.parent_id)
      IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> OLD.kind
    AND EXISTS (SELECT 1 FROM nodes WHERE parent_id = OLD.id);
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE NEW.kind <> 'item'
    AND EXISTS (SELECT 1 FROM steps WHERE item_id = OLD.id);
END;

CREATE TRIGGER search_node_insert AFTER INSERT ON nodes
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('node', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_update AFTER UPDATE OF title, body ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_delete AFTER DELETE ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id;
END;

CREATE TABLE thoughts_new (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
  captured_at TEXT NOT NULL,
  device      TEXT,
  source      TEXT NOT NULL CHECK (source IN ('app', 'agent')),
  status      TEXT NOT NULL CHECK (status IN ('inbox', 'resolved', 'archived')),
  resolution  TEXT CHECK (resolution IN ('same', 'part', 'related', 'new', 'archived')),
  node_id     TEXT REFERENCES nodes (id),
  step_id     TEXT REFERENCES steps (id),
  -- Whether an agent may read it. Null means any; the node it is filed under can make it stricter.
  privacy     TEXT CHECK (privacy IN ('any', 'none')),
  CONSTRAINT resolution_matches_status CHECK (
    CASE status
      WHEN 'inbox' THEN resolution IS NULL AND node_id IS NULL AND step_id IS NULL
      WHEN 'resolved' THEN resolution IN ('same', 'part', 'related', 'new') AND node_id IS NOT NULL
      WHEN 'archived' THEN resolution IS 'archived' AND node_id IS NULL AND step_id IS NULL
      ELSE 0
    END
  ),
  CONSTRAINT step_only_for_part CHECK (step_id IS NULL OR resolution IS 'part')
) STRICT;

INSERT INTO thoughts_new (rowid, id, text, captured_at, device, source, status, resolution, node_id, step_id, privacy)
SELECT rowid, id, text, captured_at, device, CASE WHEN source = 'import' THEN 'app' ELSE source END,
  status, resolution, node_id, step_id, CASE WHEN privacy = 'local' THEN 'none' ELSE privacy END
FROM thoughts;

DROP TABLE thoughts;
ALTER TABLE thoughts_new RENAME TO thoughts;

CREATE INDEX thoughts_by_status ON thoughts (status, captured_at);
CREATE INDEX thoughts_by_node ON thoughts (node_id) WHERE node_id IS NOT NULL;
CREATE INDEX thoughts_by_step ON thoughts (step_id) WHERE step_id IS NOT NULL;

CREATE TRIGGER search_thought_insert AFTER INSERT ON thoughts
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('thought', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_update AFTER UPDATE OF text ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = NEW.id), NEW.text, '');
END;

CREATE TRIGGER search_thought_delete AFTER DELETE ON thoughts
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'thought' AND ref_id = OLD.id;
END;

CREATE TABLE devices_new (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (length(name) > 0 AND name = lower(name) AND name NOT GLOB '*[^a-z0-9_-]*'),
  kind         TEXT NOT NULL CHECK (kind IN ('desktop', 'phone')),
  token_hash   TEXT NOT NULL CHECK (length(token_hash) = 64),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at   TEXT
) STRICT;

INSERT INTO devices_new (rowid, id, name, kind, token_hash, created_at, last_seen_at, revoked_at)
SELECT rowid, id, name, kind, token_hash, created_at, last_seen_at, revoked_at FROM devices WHERE kind <> 'agent';

DROP TABLE devices;
ALTER TABLE devices_new RENAME TO devices;

-- A name can be reused once the device that had it is revoked.
CREATE UNIQUE INDEX devices_active_name ON devices (name) WHERE revoked_at IS NULL;

CREATE VIEW node_view AS
SELECT
  b.*,
  CASE WHEN b.inherits = 1 THEN b.topic_window_start END AS inherited_start,
  CASE WHEN b.inherits = 1 THEN b.topic_window_end END AS inherited_end,
  (b.kind = 'item'
    AND b.effective_start IS NOT NULL AND b.effective_end IS NOT NULL
    AND b.topic_window_start IS NOT NULL AND b.topic_window_end IS NOT NULL
    AND (b.effective_start < b.topic_window_start OR b.effective_end > b.topic_window_end)
  ) AS window_outside_topic
FROM (
  SELECT
    c.*,
    CASE c.window_kind
      WHEN 'period' THEN c.period_start
      WHEN 'relative' THEN date(c.anchor_date, '-' || c.relative_days || ' days')
      ELSE c.window_start
    END AS effective_start,
    CASE c.window_kind
      WHEN 'period' THEN c.period_end
      WHEN 'relative' THEN date(c.anchor_date, '-1 day')
      ELSE c.window_end
    END AS effective_end,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN date(c.p_anchor_date, '-' || c.p_relative_days || ' days')
        ELSE c.p_window_start
      END
    END AS topic_window_start,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_end
        WHEN 'relative' THEN date(c.p_anchor_date, '-1 day')
        ELSE c.p_window_end
      END
    END AS topic_window_end,
    (c.kind = 'item' AND c.window_kind IS NULL AND c.status IN ('open', 'waiting')
      AND c.topic_is_project IS 1
      AND CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN c.p_anchor_date
        ELSE c.p_window_start
      END IS NOT NULL
    ) AS inherits
  FROM (
    SELECT
      n.*,
      CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
      CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
      CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
      CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
      CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
      (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
      (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
      CASE WHEN 'none' IN (n.privacy, p.privacy, g.privacy) THEN 'none' ELSE 'any' END AS effective_privacy,
      CASE WHEN n.kind = 'item' THEN p.is_project END AS topic_is_project,
      pe.start_date AS period_start,
      pe.end_date AS period_end,
      ${anchorDate('a', 'ap', 'ag')} AS anchor_date,
      p.window_kind AS p_window_kind,
      p.window_start AS p_window_start,
      p.window_end AS p_window_end,
      p.relative_days AS p_relative_days,
      ppe.start_date AS p_period_start,
      ppe.end_date AS p_period_end,
      ${anchorDate('pa', 'pap', 'pag')} AS p_anchor_date
    FROM nodes n
    LEFT JOIN nodes p ON p.id = n.parent_id
    LEFT JOIN nodes g ON g.id = p.parent_id
    LEFT JOIN periods pe ON pe.id = n.period_id
    LEFT JOIN nodes a ON a.id = n.relative_to
    LEFT JOIN nodes ap ON ap.id = a.parent_id
    LEFT JOIN nodes ag ON ag.id = ap.parent_id
    LEFT JOIN periods ppe ON ppe.id = p.period_id
    LEFT JOIN nodes pa ON pa.id = p.relative_to
    LEFT JOIN nodes pap ON pap.id = pa.parent_id
    LEFT JOIN nodes pag ON pag.id = pap.parent_id
  ) c
) b;
`;

/**
 * Whether the node aliased `a` (with its parent `ap` and grandparent `ag`)
 * is hidden from agents: any privacy along the path other than `any` or null.
 */
function hiddenPath(a: string, ap: string, ag: string): string {
  return `(COALESCE(${a}.privacy, 'any') <> 'any' OR COALESCE(${ap}.privacy, 'any') <> 'any' OR COALESCE(${ag}.privacy, 'any') <> 'any')`;
}

/**
 * Version 5. `node_view` says which dates an agent may not see:
 * `own_dates_hidden` for a relative window anchored on a node hidden from
 * agents, and `topic_dates_hidden` for an item under a project topic whose
 * relative window is anchored on one. The reads leave those dates out for an
 * agent. Nothing is stored differently and no row changes.
 */
const agentDates = `
DROP VIEW node_view;

CREATE VIEW node_view AS
SELECT
  b.*,
  CASE WHEN b.inherits = 1 THEN b.topic_window_start END AS inherited_start,
  CASE WHEN b.inherits = 1 THEN b.topic_window_end END AS inherited_end,
  (b.kind = 'item'
    AND b.effective_start IS NOT NULL AND b.effective_end IS NOT NULL
    AND b.topic_window_start IS NOT NULL AND b.topic_window_end IS NOT NULL
    AND (b.effective_start < b.topic_window_start OR b.effective_end > b.topic_window_end)
  ) AS window_outside_topic,
  -- Dates an agent may not see: a relative window whose anchor is hidden from
  -- agents, and, for an item, a project topic's window that counts back from one.
  (b.window_kind IS 'relative' AND b.anchor_hidden = 1) AS own_dates_hidden,
  (b.kind = 'item' AND b.p_window_kind IS 'relative' AND b.p_anchor_hidden = 1) AS topic_dates_hidden
FROM (
  SELECT
    c.*,
    CASE c.window_kind
      WHEN 'period' THEN c.period_start
      WHEN 'relative' THEN date(c.anchor_date, '-' || c.relative_days || ' days')
      ELSE c.window_start
    END AS effective_start,
    CASE c.window_kind
      WHEN 'period' THEN c.period_end
      WHEN 'relative' THEN date(c.anchor_date, '-1 day')
      ELSE c.window_end
    END AS effective_end,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN date(c.p_anchor_date, '-' || c.p_relative_days || ' days')
        ELSE c.p_window_start
      END
    END AS topic_window_start,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_end
        WHEN 'relative' THEN date(c.p_anchor_date, '-1 day')
        ELSE c.p_window_end
      END
    END AS topic_window_end,
    (c.kind = 'item' AND c.window_kind IS NULL AND c.status IN ('open', 'waiting')
      AND c.topic_is_project IS 1
      AND CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN c.p_anchor_date
        ELSE c.p_window_start
      END IS NOT NULL
    ) AS inherits
  FROM (
    SELECT
      n.*,
      CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
      CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
      CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
      CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
      CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
      (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
      (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
      CASE WHEN 'none' IN (n.privacy, p.privacy, g.privacy) THEN 'none' ELSE 'any' END AS effective_privacy,
      CASE WHEN n.kind = 'item' THEN p.is_project END AS topic_is_project,
      pe.start_date AS period_start,
      pe.end_date AS period_end,
      ${anchorDate('a', 'ap', 'ag')} AS anchor_date,
      p.window_kind AS p_window_kind,
      p.window_start AS p_window_start,
      p.window_end AS p_window_end,
      p.relative_days AS p_relative_days,
      ppe.start_date AS p_period_start,
      ppe.end_date AS p_period_end,
      ${anchorDate('pa', 'pap', 'pag')} AS p_anchor_date,
      (n.relative_to IS NOT NULL AND ${hiddenPath('a', 'ap', 'ag')}) AS anchor_hidden,
      (p.relative_to IS NOT NULL AND ${hiddenPath('pa', 'pap', 'pag')}) AS p_anchor_hidden
    FROM nodes n
    LEFT JOIN nodes p ON p.id = n.parent_id
    LEFT JOIN nodes g ON g.id = p.parent_id
    LEFT JOIN periods pe ON pe.id = n.period_id
    LEFT JOIN nodes a ON a.id = n.relative_to
    LEFT JOIN nodes ap ON ap.id = a.parent_id
    LEFT JOIN nodes ag ON ag.id = ap.parent_id
    LEFT JOIN periods ppe ON ppe.id = p.period_id
    LEFT JOIN nodes pa ON pa.id = p.relative_to
    LEFT JOIN nodes pap ON pap.id = pa.parent_id
    LEFT JOIN nodes pag ON pag.id = pap.parent_id
  ) c
) b;
`;

/**
 * Version 6.
 *
 * - One archive flag. `area_state` is `current` or `reference`; whether an
 *   area is archived is `archived_at`, as for every node. An area that was
 *   in the `archive` state keeps its `archived_at` (set from `updated_at` if
 *   it was missing) and becomes `current`, and the constraint that tied the
 *   two together goes. A `wasArea` entry in `fields` that remembered the
 *   archive state remembers `current`.
 * - The device is recorded apart from the actor. The actor is `user`,
 *   `agent:<name>`, or `system`; `user:desktop` and `user:phone` become
 *   `user`, in `events`, in `batches`, and in the copies of batch rows the
 *   event log holds. `events.device_id` and `batches.device_id` name the
 *   device a change or a batch came from. Old rows did not record one, so
 *   they stay null.
 *
 * The events table is append-only. Its triggers are dropped for the rewrite
 * of the actor and created again; nothing else in it changes. Which device
 * an old `user:desktop` was cannot be recovered.
 */
const deviceAndOneArchiveFlag = `
DROP VIEW node_view;

CREATE TABLE nodes_new (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('area', 'topic', 'item')),
  parent_id     TEXT REFERENCES nodes (id),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  body          TEXT,
  position      TEXT NOT NULL,
  area_state    TEXT CHECK (area_state IN ('current', 'reference')),
  area_kind     TEXT CHECK (area_kind IN ('role', 'asset', 'area', 'work', 'reference', 'period')),
  is_project    INTEGER CHECK (is_project IN (0, 1)),
  default_type  TEXT CHECK (default_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  item_type     TEXT CHECK (item_type IN ('task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer')),
  fields        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(fields) AND json_type(fields) = 'object'),
  status        TEXT CHECK (status IN ('open', 'waiting', 'done')),
  done_at       TEXT,
  window_kind   TEXT CHECK (window_kind IN ('day', 'week', 'month', 'period', 'relative', 'someday')),
  window_start  TEXT,
  window_end    TEXT,
  period_id     TEXT REFERENCES periods (id),
  relative_to   TEXT REFERENCES nodes (id),
  relative_days INTEGER,
  deadline      TEXT CHECK (deadline IS NULL OR deadline IS date(deadline)),
  repeat_count  INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0),
  slip_count    INTEGER NOT NULL DEFAULT 0 CHECK (slip_count >= 0),
  privacy       TEXT CHECK (privacy IN ('any', 'none')),
  archived_at   TEXT,
  trashed_at    TEXT,
  merged_into   TEXT REFERENCES nodes (id),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,

  CONSTRAINT area_has_no_parent CHECK ((kind = 'area') = (parent_id IS NULL)),
  CONSTRAINT area_columns CHECK ((kind = 'area') = (area_state IS NOT NULL) AND (kind = 'area') = (area_kind IS NOT NULL)),
  CONSTRAINT topic_columns CHECK ((kind = 'topic') = (is_project IS NOT NULL) AND (kind = 'topic' OR default_type IS NULL)),
  CONSTRAINT item_columns CHECK ((kind = 'item') = (item_type IS NOT NULL)),
  CONSTRAINT status_only_on_things_to_do CHECK (
    (status IS NOT NULL) = (
      (kind = 'item' AND item_type IS NOT NULL AND item_type IN ('task', 'routine'))
      OR (kind = 'topic' AND is_project IS 1)
    )
  ),
  CONSTRAINT done_at_matches_status CHECK ((status IS 'done') = (done_at IS NOT NULL)),
  CONSTRAINT routine_stays_open CHECK (NOT (item_type IS 'routine' AND status IS 'done')),
  CONSTRAINT not_merged_into_self CHECK (merged_into IS NOT id),
  CONSTRAINT not_anchored_on_self CHECK (relative_to IS NOT id),
  CONSTRAINT window_shape CHECK (
    CASE COALESCE(window_kind, 'none')
      WHEN 'none' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'someday' THEN ${NO_WINDOW_DATES} AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'day' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS window_start
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'week' THEN window_start IS NOT NULL AND window_start IS date(window_start) AND window_end IS date(window_start, '+6 days')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'month' THEN window_start IS NOT NULL AND window_start IS date(window_start, 'start of month')
        AND window_end IS date(window_start, '+1 month', '-1 day')
        AND ${NO_PERIOD} AND ${NO_RELATIVE}
      WHEN 'period' THEN period_id IS NOT NULL AND ${NO_WINDOW_DATES} AND ${NO_RELATIVE}
      WHEN 'relative' THEN relative_to IS NOT NULL AND relative_days IS NOT NULL AND relative_days > 0
        AND ${NO_WINDOW_DATES} AND ${NO_PERIOD}
      ELSE 0
    END
  )
) STRICT;

-- An area in the old archive state is archived (by its archived_at, set from
-- updated_at if it was missing) and current. A wasArea entry that remembered
-- the archive state remembers current instead.
INSERT INTO nodes_new (rowid, id, kind, parent_id, title, body, position, area_state, area_kind, is_project, default_type,
  item_type, fields, status, done_at, window_kind, window_start, window_end, period_id, relative_to, relative_days, deadline,
  repeat_count, slip_count, privacy, archived_at, trashed_at, merged_into, created_at, updated_at)
SELECT rowid, id, kind, parent_id, title, body, position,
  CASE WHEN area_state = 'archive' THEN 'current' ELSE area_state END,
  area_kind, is_project, default_type, item_type,
  CASE WHEN json_extract(fields, '$.wasArea.areaState') = 'archive'
    THEN json_set(fields, '$.wasArea.areaState', 'current') ELSE fields END,
  status, done_at, window_kind, window_start, window_end, period_id, relative_to, relative_days, deadline,
  repeat_count, slip_count, privacy,
  CASE WHEN area_state = 'archive' THEN COALESCE(archived_at, updated_at) ELSE archived_at END,
  trashed_at, merged_into, created_at, updated_at
FROM nodes;

DROP TABLE nodes;
ALTER TABLE nodes_new RENAME TO nodes;

CREATE INDEX nodes_by_parent ON nodes (parent_id, position);
CREATE INDEX nodes_by_period ON nodes (period_id) WHERE period_id IS NOT NULL;
CREATE INDEX nodes_by_anchor ON nodes (relative_to) WHERE relative_to IS NOT NULL;
CREATE INDEX nodes_by_status ON nodes (status) WHERE status IS NOT NULL;
CREATE INDEX nodes_by_item_type ON nodes (item_type) WHERE item_type IS NOT NULL;
CREATE INDEX nodes_by_done_at ON nodes (done_at) WHERE done_at IS NOT NULL;
CREATE INDEX nodes_trashed ON nodes (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX nodes_merged ON nodes (merged_into) WHERE merged_into IS NOT NULL;

CREATE TRIGGER nodes_parent_kind_insert BEFORE INSERT ON nodes
WHEN NEW.kind <> 'area'
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE (SELECT kind FROM nodes WHERE id = NEW.parent_id)
    IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
END;

CREATE TRIGGER nodes_parent_kind_update BEFORE UPDATE OF parent_id, kind ON nodes
BEGIN
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> 'area'
    AND (SELECT kind FROM nodes WHERE id = NEW.parent_id)
      IS NOT (CASE NEW.kind WHEN 'topic' THEN 'area' ELSE 'topic' END);
  SELECT RAISE(ABORT, 'atlas:bad_parent')
  WHERE NEW.kind <> OLD.kind
    AND EXISTS (SELECT 1 FROM nodes WHERE parent_id = OLD.id);
  SELECT RAISE(ABORT, 'atlas:steps_need_item')
  WHERE NEW.kind <> 'item'
    AND EXISTS (SELECT 1 FROM steps WHERE item_id = OLD.id);
END;

CREATE TRIGGER search_node_insert AFTER INSERT ON nodes
BEGIN
  INSERT INTO search_docs (kind, ref_id) VALUES ('node', NEW.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_update AFTER UPDATE OF title, body ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  INSERT INTO search (rowid, title, body)
  VALUES ((SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = NEW.id), NEW.title, COALESCE(NEW.body, ''));
END;

CREATE TRIGGER search_node_delete AFTER DELETE ON nodes
BEGIN
  DELETE FROM search WHERE rowid = (SELECT doc_id FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id);
  DELETE FROM search_docs WHERE kind = 'node' AND ref_id = OLD.id;
END;

ALTER TABLE events ADD COLUMN device_id TEXT REFERENCES devices (id);
ALTER TABLE batches ADD COLUMN device_id TEXT REFERENCES devices (id);
CREATE INDEX events_by_device ON events (device_id, seq) WHERE device_id IS NOT NULL;

DROP TRIGGER events_no_update;

UPDATE events SET actor = 'user' WHERE actor LIKE 'user:%';
UPDATE events SET before = json_set(before, '$.actor', 'user')
  WHERE entity = 'batches' AND json_extract(before, '$.actor') LIKE 'user:%';
UPDATE events SET after = json_set(after, '$.actor', 'user')
  WHERE entity = 'batches' AND json_extract(after, '$.actor') LIKE 'user:%';
UPDATE batches SET actor = 'user' WHERE actor LIKE 'user:%';

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'atlas:events_append_only');
END;

CREATE VIEW node_view AS
SELECT
  b.*,
  CASE WHEN b.inherits = 1 THEN b.topic_window_start END AS inherited_start,
  CASE WHEN b.inherits = 1 THEN b.topic_window_end END AS inherited_end,
  (b.kind = 'item'
    AND b.effective_start IS NOT NULL AND b.effective_end IS NOT NULL
    AND b.topic_window_start IS NOT NULL AND b.topic_window_end IS NOT NULL
    AND (b.effective_start < b.topic_window_start OR b.effective_end > b.topic_window_end)
  ) AS window_outside_topic,
  -- Dates an agent may not see: a relative window whose anchor is hidden from
  -- agents, and, for an item, a project topic's window that counts back from one.
  (b.window_kind IS 'relative' AND b.anchor_hidden = 1) AS own_dates_hidden,
  (b.kind = 'item' AND b.p_window_kind IS 'relative' AND b.p_anchor_hidden = 1) AS topic_dates_hidden
FROM (
  SELECT
    c.*,
    CASE c.window_kind
      WHEN 'period' THEN c.period_start
      WHEN 'relative' THEN date(c.anchor_date, '-' || c.relative_days || ' days')
      ELSE c.window_start
    END AS effective_start,
    CASE c.window_kind
      WHEN 'period' THEN c.period_end
      WHEN 'relative' THEN date(c.anchor_date, '-1 day')
      ELSE c.window_end
    END AS effective_end,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN date(c.p_anchor_date, '-' || c.p_relative_days || ' days')
        ELSE c.p_window_start
      END
    END AS topic_window_start,
    CASE WHEN c.kind = 'item' THEN
      CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_end
        WHEN 'relative' THEN date(c.p_anchor_date, '-1 day')
        ELSE c.p_window_end
      END
    END AS topic_window_end,
    (c.kind = 'item' AND c.window_kind IS NULL AND c.status IN ('open', 'waiting')
      AND c.topic_is_project IS 1
      AND CASE c.p_window_kind
        WHEN 'period' THEN c.p_period_start
        WHEN 'relative' THEN c.p_anchor_date
        ELSE c.p_window_start
      END IS NOT NULL
    ) AS inherits
  FROM (
    SELECT
      n.*,
      CASE n.kind WHEN 'area' THEN n.id WHEN 'topic' THEN p.id ELSE g.id END AS area_id,
      CASE n.kind WHEN 'topic' THEN n.id WHEN 'item' THEN p.id END AS topic_id,
      CASE n.kind WHEN 'area' THEN n.title WHEN 'topic' THEN p.title ELSE g.title END AS area_title,
      CASE n.kind WHEN 'topic' THEN n.title WHEN 'item' THEN p.title END AS topic_title,
      CASE n.kind WHEN 'area' THEN n.area_state WHEN 'topic' THEN p.area_state ELSE g.area_state END AS home_area_state,
      (n.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR g.archived_at IS NOT NULL) AS is_archived,
      (n.trashed_at IS NOT NULL OR p.trashed_at IS NOT NULL OR g.trashed_at IS NOT NULL) AS is_trashed,
      CASE WHEN 'none' IN (n.privacy, p.privacy, g.privacy) THEN 'none' ELSE 'any' END AS effective_privacy,
      CASE WHEN n.kind = 'item' THEN p.is_project END AS topic_is_project,
      pe.start_date AS period_start,
      pe.end_date AS period_end,
      ${anchorDate('a', 'ap', 'ag')} AS anchor_date,
      p.window_kind AS p_window_kind,
      p.window_start AS p_window_start,
      p.window_end AS p_window_end,
      p.relative_days AS p_relative_days,
      ppe.start_date AS p_period_start,
      ppe.end_date AS p_period_end,
      ${anchorDate('pa', 'pap', 'pag')} AS p_anchor_date,
      (n.relative_to IS NOT NULL AND ${hiddenPath('a', 'ap', 'ag')}) AS anchor_hidden,
      (p.relative_to IS NOT NULL AND ${hiddenPath('pa', 'pap', 'pag')}) AS p_anchor_hidden
    FROM nodes n
    LEFT JOIN nodes p ON p.id = n.parent_id
    LEFT JOIN nodes g ON g.id = p.parent_id
    LEFT JOIN periods pe ON pe.id = n.period_id
    LEFT JOIN nodes a ON a.id = n.relative_to
    LEFT JOIN nodes ap ON ap.id = a.parent_id
    LEFT JOIN nodes ag ON ag.id = ap.parent_id
    LEFT JOIN periods ppe ON ppe.id = p.period_id
    LEFT JOIN nodes pa ON pa.id = p.relative_to
    LEFT JOIN nodes pap ON pap.id = pa.parent_id
    LEFT JOIN nodes pag ON pag.id = pap.parent_id
  ) c
) b;
`;

/**
 * Version 7. Sync.
 *
 * - `thoughts.note`: the note the server writes when it sends something to
 *   the Inbox instead of where it was aimed. `thoughts.note_about`: the id of
 *   the node or step the operation was aimed at, so that emptying the trash or
 *   scrubbing a title can find the notes that quote it.
 * - `sync_state`: small facts a copy keeps about itself (on a device: its id,
 *   the last server `seq` it applied, the server's default time zone).
 * - `sync_pending`: on a device, the operations the server has not answered,
 *   in the order they were run.
 * - `sync_ops`: on the server, every operation id a device sent and what
 *   became of it, so a repeat is answered and not run twice.
 *
 * The three sync tables are never logged in `events` and never synced. They
 * exist in every database so the schema version is one number everywhere.
 *
 * The event log stays append-only for every ordinary write. Two things in
 * core must change stored events: the replica functions (taking a device's
 * pending operations back out, renumbering them to the server's `seq`) and
 * the rewrite that removes scrubbed or emptied text from history. They do it
 * inside one transaction while a `sync_state` row named `events_unlocked`
 * exists, and remove the row before the transaction ends. The triggers check
 * a table in the same database because a trigger cannot see temporary ones.
 */
const sync = `
ALTER TABLE thoughts ADD COLUMN note TEXT;
ALTER TABLE thoughts ADD COLUMN note_about TEXT;
CREATE INDEX thoughts_by_note_about ON thoughts (note_about) WHERE note_about IS NOT NULL;

CREATE TABLE sync_state (
  key   TEXT PRIMARY KEY CHECK (length(key) > 0),
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE sync_pending (
  op_id    TEXT PRIMARY KEY CHECK (length(op_id) > 0),
  ord      INTEGER NOT NULL UNIQUE CHECK (ord > 0),
  name     TEXT NOT NULL CHECK (length(name) > 0),
  input    TEXT NOT NULL CHECK (json_valid(input)),
  at       TEXT NOT NULL,
  actor    TEXT NOT NULL CHECK (actor = 'user' OR actor = 'system' OR actor LIKE 'agent:_%'),
  batch_id TEXT,
  -- For a queued scrub: every row whose history it erased on this copy, as
  -- JSON [[entity, id], ...], kept across reruns so the server's answer can
  -- be checked against all of them.
  erased   TEXT CHECK (erased IS NULL OR json_valid(erased))
) STRICT;

CREATE TABLE sync_ops (
  op_id     TEXT PRIMARY KEY CHECK (length(op_id) > 0),
  device_id TEXT NOT NULL,
  actor     TEXT NOT NULL CHECK (actor = 'user' OR actor = 'system' OR actor LIKE 'agent:_%'),
  outcome   TEXT NOT NULL CHECK (outcome IN ('applied', 'redirected', 'dropped')),
  code      TEXT,
  at        TEXT NOT NULL,
  -- Kept only when the server gives up on an operation after repeated
  -- internal failures, so what the user typed is not lost.
  name      TEXT,
  input     TEXT CHECK (input IS NULL OR json_valid(input))
) STRICT;

CREATE INDEX sync_ops_by_device ON sync_ops (device_id, at);

-- Full-text entries of a deleted or changed row are removed for real, not
-- left behind under a delete marker until a merge (FTS5's persistent
-- secure-delete option, SQLite 3.42 and later).
INSERT INTO search (search, rank) VALUES ('secure-delete', 1);

DROP TRIGGER events_no_update;
DROP TRIGGER events_no_delete;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
WHEN NOT EXISTS (SELECT 1 FROM sync_state WHERE key = 'events_unlocked')
BEGIN
  SELECT RAISE(ABORT, 'atlas:events_append_only');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
WHEN NOT EXISTS (SELECT 1 FROM sync_state WHERE key = 'events_unlocked')
BEGIN
  SELECT RAISE(ABORT, 'atlas:events_append_only');
END;
`;

/**
 * Version 8. What sync needs to judge by what a device had seen.
 *
 * - `sync_pending.base`: the last server `seq` this copy had applied when
 *   the queued operation was made. It goes to the server with the operation
 *   and is kept through every rerun and every snapshot. An operation queued
 *   under version 7 has no record of it and takes the copy's last applied
 *   `seq` at the upgrade, the best estimate there is. (0, "had seen
 *   nothing", would drop a rename typed after seeing a scrub, and would make
 *   a queued emptying of the trash delete nothing another device made.)
 * - `sync_pending.refusals` and `sync_pending.held`: how many connections
 *   the server refused the operation's id on (`conflict_id`), and, once that
 *   is too many, the code it is held back under until the host asks for
 *   another try. Kept here so a restart does not send it again.
 */
const syncBase = `
ALTER TABLE sync_pending ADD COLUMN base INTEGER NOT NULL DEFAULT 0 CHECK (base >= 0);
-- An operation queued before this column existed did not record what the
-- copy had seen. The copy's last applied seq is the best estimate there is.
-- It can be a little high (the copy may have applied more since), but 0
-- would say a copy that has synced had seen nothing.
UPDATE sync_pending SET base = max(0, COALESCE((SELECT CAST(value AS INTEGER) FROM sync_state WHERE key = 'last_seq'), 0));
ALTER TABLE sync_pending ADD COLUMN refusals INTEGER NOT NULL DEFAULT 0 CHECK (refusals >= 0);
ALTER TABLE sync_pending ADD COLUMN held TEXT;
-- Whether the operation has gone out on any connection. An operation queued
-- before this column existed may have, so it defaults to yes.
ALTER TABLE sync_pending ADD COLUMN sent INTEGER NOT NULL DEFAULT 1 CHECK (sent IN (0, 1));
`;

/**
 * Version 9. Dropped changes (case U9 of docs/sync-operations.md).
 *
 * - `sync_dropped`: on a device, one row for each of its operations that the
 *   server dropped or refused after the device had shown it as made, and that
 *   the user would notice. The "what changed" view reads it for one quiet
 *   line. It is the device's own bookkeeping, like `sync_pending`: never
 *   logged in `events`, never synced, not in a snapshot, and empty on the
 *   server. It holds no typed text beyond the title of what the operation was
 *   aimed at, and a scrub or an emptied trash that covers a thing it names
 *   deletes the row (`forgetDropped` in scrub.ts).
 */
const syncDropped = `
CREATE TABLE sync_dropped (
  op_id    TEXT PRIMARY KEY CHECK (length(op_id) > 0),
  -- The registry name of the operation, such as moveNode.
  name     TEXT NOT NULL CHECK (length(name) > 0),
  -- The code the server answered with.
  code     TEXT NOT NULL CHECK (length(code) > 0),
  -- When this device heard the answer, and when the operation was made.
  at       TEXT NOT NULL,
  made_at  TEXT NOT NULL,
  actor    TEXT NOT NULL CHECK (actor = 'user' OR actor = 'system' OR actor LIKE 'agent:_%'),
  -- What it was aimed at: node, step, thought, list, period, batch, or operation.
  target_kind TEXT,
  target_id   TEXT,
  -- The title of that thing as the server held it. Never a thought's text.
  title    TEXT,
  -- Every id the operation named, by kind, as JSON: what must be readable
  -- for an agent to be shown the row, and what a scrub or an emptied trash
  -- matches against.
  refs     TEXT NOT NULL CHECK (json_valid(refs)),
  -- Who made the change it lost to, when this copy's log could tell.
  by_device_id TEXT,
  by_actor     TEXT,
  -- Whether an agent could read everything it named when it was recorded.
  agent_readable INTEGER NOT NULL DEFAULT 0 CHECK (agent_readable IN (0, 1)),
  CHECK ((target_kind IS NULL) = (target_id IS NULL))
) STRICT;

CREATE INDEX sync_dropped_by_at ON sync_dropped (at);
`;

/**
 * Version 10. A list that agents may not read though nothing it names is
 * hidden.
 *
 * A list has no privacy setting: it is hidden because the area it is pinned
 * to is. When that area is removed with the trash, or made a topic of an
 * area agents can read, the list would come out readable. It is unpinned and
 * archived instead, and `lists.hidden_from_agents` is set, which means
 * exactly "agents cannot read this list". Only those two operations set it
 * (`movePinnedLists`), only on a list with no pin, and pinning the list to an
 * area clears it, after which that area decides as for any list. It is a
 * column of the row, so the event log, undo and redo, a snapshot, and the
 * events a device applies all carry it. No list has it set before this
 * version.
 */
const listsHiddenFromAgents = `
ALTER TABLE lists ADD COLUMN hidden_from_agents INTEGER NOT NULL DEFAULT 0
  CHECK (hidden_from_agents IN (0, 1) AND (hidden_from_agents = 0 OR area_id IS NULL));
`;

/**
 * Version 11. Thoughts go to the trash; the archived state of a thought is
 * gone.
 *
 * No row of `thoughts` changes. `status = 'archived'` was the state of a
 * thought put away from the Inbox, filed under nothing, and it is now the
 * stored form of one in the trash (`TRASHED_THOUGHT` in events.ts), so every
 * thought that was archived is in the trash. The word has to stay: events
 * already in the log hold it, on the server and on every device, and are
 * written into rows as they are, undone, and handed back to a restored server.
 *
 * What changes is the name of an operation a device had queued. Under its
 * old name the server would not know it, and the thought would come back to
 * the Inbox. The version itself matters too: a server at 11 turns away an
 * app at 10, which would show these thoughts as archived.
 */
const thoughtsInTrash = `
UPDATE sync_pending SET name = 'trashThought' WHERE name = 'archiveThought';
UPDATE sync_dropped SET name = 'trashThought' WHERE name = 'archiveThought';
`;

export const migrations: readonly Migration[] = [
  { version: 1, name: 'initial schema', sql: initial },
  { version: 2, name: 'inherited windows and devices', sql: inheritedWindowsAndDevices },
  { version: 3, name: 'node anchors, strict privacy, thought privacy, no markers', sql: nodeAnchorsAndPrivacy, rebuildsTables: true },
  { version: 4, name: 'two privacy levels, no agent devices, no import source', sql: twoPrivacyLevels, rebuildsTables: true },
  { version: 5, name: 'dates hidden from agents', sql: agentDates },
  { version: 6, name: 'device apart from actor, one archive flag', sql: deviceAndOneArchiveFlag, rebuildsTables: true },
  { version: 7, name: 'sync', sql: sync },
  { version: 8, name: 'what a device had seen, and held operations', sql: syncBase },
  { version: 9, name: 'dropped changes', sql: syncDropped },
  { version: 10, name: 'lists hidden from agents', sql: listsHiddenFromAgents },
  { version: 11, name: 'thoughts in the trash', sql: thoughtsInTrash },
];
