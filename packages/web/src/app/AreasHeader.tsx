import { useState, type ReactNode } from 'react';
import { Link, NEW_AREA_FORM, useNavigation, type AreasView, type TreeView } from '../index.js';
import { Button } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { NewPlace } from './Capture.js';

type Props = { page: 'areas'; view: AreasView } | { page: 'tree'; view: TreeView; reorder: ReactNode };

export function AreasHeader(props: Props) {
  const { navigate, selected } = useNavigation();
  const [open, setOpen] = useState(false);
  const tree = props.page === 'tree';
  const path = props.page === 'tree' ? props.view.data : null;
  return (
    <>
      <header className="head areas-head" data-page={props.page}>
        <div className="areas-title">
          <h1>{tree ? 'Tree' : 'All areas'}</h1>
          <p className="lede">{tree ? [path?.area?.title, path?.topic?.title].filter(Boolean).join(' › ') : 'Browse areas, topics and items.'}</p>
        </div>
        <div className="btns area-actions">
          {props.page === 'tree' && props.reorder}
          <div className="btns area-switch">
            <Button disabled={!props.view.data} onClick={() => setOpen(true)}>
              <Icon name="plus" />
              New area
            </Button>
            <div className="seg">
              {/* Keep an open detail beside either view so switching keeps the same right edge. */}
              <Link className={tree ? '' : 'on'} aria-current={tree ? undefined : 'page'} to={{ name: 'areas' }} selected={selected}>
                Cards
              </Link>
              <Link className={tree ? 'on' : ''} aria-current={tree ? 'page' : undefined} to={{ name: 'tree' }} selected={selected}>
                Tree
              </Link>
            </div>
          </div>
        </div>
      </header>
      {open && (
        <NewPlace
          data={{ newArea: NEW_AREA_FORM }}
          actions={props.view.actions}
          close={() => setOpen(false)}
          created={(areaId) => navigate({ name: 'area', areaId })}
        />
      )}
    </>
  );
}
