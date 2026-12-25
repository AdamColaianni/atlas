import { useSearchView, useNavigation } from '../index.js';
import { Card, Lock, Empty } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { ReadStatus } from '../ui/feedback.js';
import { useRowKeys, useVisit } from './Rows.js';
export default function Search() {
  const { route, select } = useNavigation(),
    query = route.name === 'search' ? route.query : '',
    view = useSearchView(query),
    visit = useVisit();
  useRowKeys(true, true);
  return (
    <>
      <h1>Search · {query}</h1>
      <ReadStatus view={view} label="results" />
      {view.data && (
        <Card label="Search results" header={view.data.hits.length + ' results'}>
          {view.data.hits.map((hit) => (
            <button data-cursor="" className="lineup entry" key={hit.key} onClick={() => (hit.row ? visit(hit.row) : select(hit.openId))}>
              <span>
                {hit.private && <Lock label={hit.row?.privateLabel ?? undefined} />}
                {hit.kind === 'thought' ? hit.thought.text : hit.matched === 'notes' ? hit.snippet.map((s) => s.text).join('') : hit.row.title}
                <span className="meta">
                  {hit.kindLabel}
                  {hit.archived && ' · Archived'} · {hit.where}
                </span>
              </span>
              <Icon name="right" />
            </button>
          ))}
          {!view.data.hits.length && <Empty>No matches.</Empty>}
        </Card>
      )}
    </>
  );
}
