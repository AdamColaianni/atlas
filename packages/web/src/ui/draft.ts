import { useEffect, useRef, useState } from 'react';

/** What a field that saves itself holds: the text as typed, until it is saved or put back. */
export function useDraft(saved: string, initial = saved) {
  const [draft, setDraft] = useState(initial);
  const was = useRef(saved);
  /** Sent, and not answered yet or refused: leaving the field does not send it again. */
  const sent = useRef<string | null>(null);
  useEffect(() => {
    // A value that arrives from elsewhere does not replace one that is being typed.
    setDraft((now) => (now === was.current || now === sent.current ? saved : now));
    was.current = saved;
    sent.current = null;
  }, [saved]);
  // A saved value that has just arrived is shown in the same render it arrives in, not one render later: the
  // effect above catches the stored draft up afterwards. Otherwise the field is drawn once with the old value
  // (empty, for a value read from elsewhere) beside rows that already show what came with it.
  const following = saved !== was.current && (draft === was.current || draft === sent.current);
  return {
    draft: following ? saved : draft,
    type: (text: string) => {
      sent.current = null;
      setDraft(text);
    },
    restore: () => setDraft(saved),
    /** Hands `text` over to be saved, unless it is what is saved, or was sent already. `again` sends it all the same. */
    send: (text: string, save: (text: string) => void, again = false) => {
      if (text === saved || (text === sent.current && !again)) return;
      sent.current = text;
      save(text);
    },
  };
}
