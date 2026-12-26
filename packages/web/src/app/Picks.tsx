import { useState } from 'react';
import { filterPicks, type PickRow } from '../index.js';
import { RowMarks } from '../ui/controls.js';

export function MoveWarning({ destination }: { destination: PickRow }) {
  return 'exposes' in destination && destination.exposes === true
    ? <span className="meta action">Agents will be able to read this.</span>
    : null;
}

export function Picks({
  choices,
  chosen,
  change,
  multiple = false,
}: {
  choices: readonly PickRow[];
  chosen: readonly string[];
  change: (ids: string[]) => void;
  multiple?: boolean;
}) {
  const [query, set] = useState('');
  return (
    <>
      <input
        className="control"
        type="search"
        aria-label="Filter choices"
        placeholder="Filter by name or area"
        value={query}
        onChange={(e) => set(e.target.value)}
        data-filter=""
      />
      <div className="group choices">
        {filterPicks(choices, query).map((p) => (
          <label className="choice" key={p.id}>
            <input
              name="target"
              type={multiple ? 'checkbox' : 'radio'}
              checked={chosen.includes(p.id)}
              onChange={(e) => change(multiple ? (e.target.checked ? [...chosen, p.id] : chosen.filter((id) => id !== p.id)) : [p.id])}
            />
            <span>
              <RowMarks row={p.row} />
              {p.title}
              <span className="meta">
                {p.kindLabel} · {p.address}
              </span>
              <MoveWarning destination={p} />
            </span>
          </label>
        ))}
      </div>
    </>
  );
}
