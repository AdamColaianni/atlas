import { useUndo, useCommand } from '../index.js';
import { Quiet } from '../ui/controls.js';
import { useAction } from '../ui/feedback.js';

export function Undo() {
  const undo = useUndo();
  const action = useAction();
  const run = () => {
    void action.run(undo.undo);
  };
  useCommand('undo', run, undo.last !== null);
  return (
    <>
      {undo.last && (
        <Quiet id="back" disabled={action.busy} onClick={run}>
          Undo
        </Quiet>
      )}
      {action.problem}
    </>
  );
}
