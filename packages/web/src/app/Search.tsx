import { SEARCH_PAGE, useSearchView, useNavigation, useRoutineState, type NodeRow } from '../index.js';
import { Card, Lock, Empty, Yearly, typeLabel } from '../ui/controls.js';
import { RoutineSummary } from '../ui/row.js';
import { Icon } from '../ui/icons.js';
import { usePaging } from './paging.js';
import { ServerNote } from './NodeDetails.js';
import { useDoNextKey, useRowKeys, useVisit } from './Rows.js';
function SearchRoutine({ row }: { row: NodeRow }) {
  const routine = useRoutineState(row.node);
  return <RoutineSummary row={row} routine={routine.data} />;
}

export default function Search() {
  const { route, select } = useNavigation(),
    query = route.name === 'search' ? route.query : '',
    view = useSearchView(query),
    { data } = view,
    { more, status } = usePaging(view, 'results'),
    visit = useVisit();
  useRowKeys(true, true);
  const problem = useDoNextKey(data?.hits.map((hit) => hit.row) ?? [], view.actions);
  return (
    <>
      <h1>Search · {query}</h1>
      {status}
      {problem}
      {data && (
        <Card label="Search results" header={data.total + (data.total === 1 ? ' result' : ' results')}>
          {data.hits.map((hit) => (
            <button data-cursor="" data-i={hit.openId} className="lineup entry" key={hit.key} onClick={() => (hit.row ? visit(hit.row) : select(hit.openId))}>
              <span>
                {hit.private && <Lock label={hit.row?.privateLabel ?? undefined} />}
                {hit.kind === 'node' && <Yearly row={hit.row} />}
                {hit.kind === 'thought' ? hit.thought.text : hit.matched === 'notes' ? hit.snippet.map((s) => s.text).join('') : hit.row.title}
                {hit.kind === 'thought' && <ServerNote thought={hit.thought} />}
                {hit.kind === 'node' && hit.row.rhythm && <SearchRoutine row={hit.row} />}
                <span className="meta">
                  {typeLabel(hit.kindLabel)}
                  {hit.archived && ' · Archived'} · {hit.where}
                </span>
              </span>
              <Icon name="right" />
            </button>
          ))}
          {data.hasMore && more('search-more', 'Show ' + Math.min(SEARCH_PAGE, data.total - data.hits.length) + ' more', view.actions.loadMore)}
          {!data.hits.length && <Empty>No matches.</Empty>}
        </Card>
      )}
    </>
  );
}
