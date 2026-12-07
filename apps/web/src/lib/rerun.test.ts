import { describe, expect, it } from 'vitest';
import { canRerun, rerunErrorMessage, rerunHint } from './rerun';

describe('run again from the start (B-115)', () => {
  it('the button shows only when the server says the session can be run again', () => {
    expect(canRerun({ rerunBlocker: null })).toBe(true);
    expect(canRerun({ rerunBlocker: 'not_ended' })).toBe(false);
    expect(canRerun({ rerunBlocker: 'already_rerun' })).toBe(false);
    // an older server sends no field: no button
    expect(canRerun({})).toBe(false);
  });

  it('the hint says what happens; in an epic also what happens to the sessions that wait', () => {
    expect(rerunHint({ parentTaskId: null })).toBe('Starts a new session with the same settings on the current commit of the repository. This session and its branch stay as they are.');
    expect(rerunHint({ parentTaskId: 'e1' })).toMatch(/takes its place in the epic: sessions that wait for this one will wait for the new one\.$/);
  });

  it('a refused run-again shows the server\'s reason', () => {
    expect(rerunErrorMessage(400, { error: 'flow "x" is not committed yet. Commit the .aidev folder.', code: 'not_committed' }, 'f')).toBe('flow "x" is not committed yet. Commit the .aidev folder.');
    expect(rerunErrorMessage(409, { error: 'session #3 was already run again as session #9', code: 'already_rerun' }, 'f')).toBe('session #3 was already run again as session #9. Reload the page to see it.');
    expect(rerunErrorMessage(422, { error: 'model x is unavailable.' }, 'f')).toMatch(/^model x is unavailable\. Change the model in a new session/);
    expect(rerunErrorMessage(500, null, 'HTTP 500')).toBe('HTTP 500');
  });
});
