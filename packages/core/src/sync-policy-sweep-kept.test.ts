import { describe, expect, test } from 'vitest';
import { latestEventSeq } from './events.js';
import { applyForSync } from './sync-policy.js';
import { STATES, TYPED, device, kept, mayVanish, setUp } from './sync-sweep-cases.js';

/**
 * "No typed text is lost": every operation that carries typed text, against
 * every target state built generically, leaves each typed string in some
 * node, step, thought, or note afterwards. There are two exceptions
 * (`mayVanish`): text aimed at a place a scrub erased, from a device that had
 * not seen the scrub, and a file for a thought that emptying the trash
 * deleted. The sweep runs twice: once for a device that had seen nothing of
 * what happened to the target, and once for a device that had seen all of it,
 * for which the first exception does not exist.
 */

describe('sweep: no typed text is lost, whatever happened to the target', () => {
  for (const [stateName, state] of Object.entries(STATES)) {
    test(stateName, () => {
      const lost: string[] = [];
      for (const [opName, typed] of Object.entries(TYPED)) {
        const s = setUp(stateName);
        state(s);
        const [name, input] = typed.send(s);
        const result = applyForSync(s.f.db, device(s.batch !== undefined ? { batchId: s.batch } : {}), name, input);
        if (mayVanish(stateName, opName, typed)) continue;
        for (const token of typed.tokens) {
          if (!kept(s.f.db, token)) lost.push(`${opName}: ${token} (${result.outcome} ${result.code ?? ''})`);
        }
        // The resolution's own thought is kept too, unless emptying the trash deleted it.
        // (A new wording replaces the old one, which the log keeps.)
        const replaced = opName === 'editThought';
        if (typed.thought === true && !replaced && stateName !== 'thoughtDeleted' && !kept(s.f.db, 'TOKTHOUGHT')) lost.push(`${opName}: TOKTHOUGHT`);
      }
      expect(lost).toEqual([]);
    });
  }
});

describe('sweep: no typed text is lost from a device that had seen what happened to the target', () => {
  for (const [stateName, state] of Object.entries(STATES)) {
    test(stateName, () => {
      const lost: string[] = [];
      for (const [opName, typed] of Object.entries(TYPED)) {
        const s = setUp(stateName);
        state(s);
        const [name, input] = typed.send(s);
        const seen = { baseSeq: latestEventSeq(s.f.db) };
        const result = applyForSync(s.f.db, device(s.batch !== undefined ? { ...seen, batchId: s.batch } : seen), name, input);
        if (mayVanish(stateName, opName, typed, true)) continue;
        for (const token of typed.tokens) {
          if (!kept(s.f.db, token)) lost.push(`${opName}: ${token} (${result.outcome} ${result.code ?? ''})`);
        }
        // The resolution's own thought is kept too, unless emptying the trash deleted it.
        // (A new wording replaces the old one, which the log keeps.)
        const replaced = opName === 'editThought';
        // A scrub erased the thought's own wording; that is the scrub, not a loss.
        const erased = stateName === 'thoughtDeleted' || stateName === 'thoughtScrubbed';
        if (typed.thought === true && !replaced && !erased && !kept(s.f.db, 'TOKTHOUGHT')) lost.push(`${opName}: TOKTHOUGHT`);
      }
      expect(lost).toEqual([]);
    });
  }
});
