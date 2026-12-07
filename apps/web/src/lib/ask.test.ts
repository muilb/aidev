import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { reviseDraft, answerParts, askCoordinatorLabel, askWho, askHint, askPlaceholder, canAskEnded, askButtonLabel, askStatus, canAsk, describeAskError, MAX_QUESTION_LENGTH, askCostNote, askCost } from './ask';

describe('asking the agent at an approval (B-102)', () => {
  it('explains a refused or failed question by its code', () => {
    const err = (code: string, error = 'server text') => new ApiError(error, 409, { error, code });
    expect(describeAskError(err('ask_in_progress'))).toMatch(/still answering/);
    expect(describeAskError(err('not_waiting'))).toMatch(/running again or has finished/);
    expect(describeAskError(err('no_worktree'))).toMatch(/no worktree/);
    expect(describeAskError(err('limit'))).toMatch(/number of questions/);
    expect(describeAskError(err('read_only'))).toMatch(/discarded/);
    expect(describeAskError(err('agent_error', 'quota exceeded'))).toBe('The agent could not answer. quota exceeded');
    expect(describeAskError(err('something_new', 'server text'))).toBe('server text');
    expect(describeAskError(new Error('network down'))).toBe('network down');
  });
  it('a turn of the thread shows the answer, why there is none, or that the agent is working', () => {
    expect(askStatus({ answer: 'Because.' })).toEqual({ text: 'Because.', tone: 'answer' });
    expect(askStatus({ answer: '' })).toEqual({ text: '', tone: 'answer' });
    expect(askStatus({ failed: { reason: 'read_only', detail: 'x' } })).toMatchObject({ tone: 'failed' });
    expect(askStatus({ failed: { reason: 'unknown', detail: 'the detail' } })).toEqual({ text: 'the detail', tone: 'failed' });
    expect(askStatus({})).toEqual({ text: 'Answering…', tone: 'pending' });
  });
  it('sends only a real question, one at a time', () => {
    expect(canAsk('why?', false)).toBe(true);
    expect(canAsk('   ', false)).toBe(false);
    expect(canAsk('why?', true)).toBe(false);
    expect(canAsk('x'.repeat(MAX_QUESTION_LENGTH + 1), false)).toBe(false);
  });
  it('the button counts the questions asked', () => {
    expect([askButtonLabel(0), askButtonLabel(2)]).toEqual(['Ask the agent', 'Ask the agent · 2']);
  });
  it('an ended session can be asked about when it failed or stopped, is not a coordinator and has a worktree', () => {
    expect(canAskEnded({ state: 'FAILED', worktreePath: '/w' })).toBe(true);
    expect(canAskEnded({ state: 'STOPPED', kind: 'session', worktreePath: '/w' })).toBe(true);
    expect(canAskEnded({ state: 'FAILED', worktreePath: null })).toBe(false);
    expect(canAskEnded({ state: 'FAILED', kind: 'coordinator', worktreePath: '/w' })).toBe(false);
    expect(canAskEnded({ state: 'PR_CREATED', worktreePath: '/w' })).toBe(false);
    expect(askPlaceholder('ended')).toContain('why it ended');
    expect(askHint('ended')).toContain('stays ended');
    expect(askHint('plan')).toContain('never changes the plan');
    expect(askHint('pr')).toContain('Request changes');
  });
  it('a question about a proposal goes to the coordinator (D-174)', () => {
    expect(askWho('proposal')).toBe('coordinator');
    expect(askWho('plan')).toBe('agent');
    // B-108: a roster agent that answered is named; a proposal is always the coordinator's
    expect(askWho('plan', 'planner')).toBe('@planner');
    expect(askWho('proposal', 'planner')).toBe('coordinator');
    expect(askCoordinatorLabel(0)).toBe('Ask the coordinator');
    expect(askCoordinatorLabel(2)).toBe('Ask the coordinator · 2');
    expect(askHint('proposal')).toContain('Revise');
    expect(askPlaceholder('proposal')).toContain('coordinator answers');
    expect(describeAskError(new ApiError('x', 409, { error: 'x', code: 'coordinator_busy' }))).toMatch(/middle of a turn/);
  });
  it('an answer shows **bold** and `code`; anything else stays as written', () => {
    expect(answerParts('- **API:** split `store` and `route`.')).toEqual([
      { text: '- ' },
      { text: 'API:', style: 'bold' },
      { text: ' split ' },
      { text: 'store', style: 'code' },
      { text: ' and ' },
      { text: 'route', style: 'code' },
      { text: '.' },
    ]);
    expect(answerParts('2 ** 3 and an open ` mark')).toEqual([{ text: '2 ** 3 and an open ` mark' }]);
    expect(answerParts('')).toEqual([]);
    // B-107: code inside bold, as agents write plan headings.
    expect(answerParts('**Dữ liệu (`app.js`)** và **Giao diện (`index.html`, `styles.css`)**')).toEqual([
      { text: 'Dữ liệu (', style: 'bold' },
      { text: 'app.js', style: 'code', bold: true },
      { text: ')', style: 'bold' },
      { text: ' và ' },
      { text: 'Giao diện (', style: 'bold' },
      { text: 'index.html', style: 'code', bold: true },
      { text: ', ', style: 'bold' },
      { text: 'styles.css', style: 'code', bold: true },
      { text: ')', style: 'bold' },
    ]);
    expect(answerParts('**an open ` mark in bold**')).toEqual([{ text: 'an open ` mark in bold', style: 'bold' }]);
  });
  it('"Revise…" starts from the last question; the hint says an answer never changes the proposal (D-175)', () => {
    expect(reviseDraft([{ question: 'why?' }, { question: 'split it once more' }])).toBe('split it once more');
    expect(reviseDraft([])).toBe('');
    expect(askHint('proposal')).toContain('never changes the proposal');
  });
});

describe('askCostNote (B-107)', () => {
  it('says what a question costs: the size of the session when known, else an upper bound', () => {
    expect(askCostNote('ended', { tokens: 100_000, upTo: false })).toBe("Each question makes the agent read the whole session again: about 100k input tokens (the size of the session after its last turn). They count in the session's tokens and its token budget.");
    expect(askCostNote('plan', { tokens: 8200, upTo: false })).toContain('about 8.2k input tokens');
    expect(askCostNote('ended', { tokens: 319_800, upTo: true })).toContain('up to 320k input tokens (what its last turn read in all)');
    expect(askCostNote('pr')).toContain('about as many input tokens as its last turn, often tens of thousands');
    expect(askCostNote('ended', { tokens: 0, upTo: false })).toContain('often tens of thousands');
  });
  it('no note for a coordinator: its turns start from a short summary', () => {
    expect(askCostNote('proposal', { tokens: 50_000, upTo: false })).toBeUndefined();
  });
  it('askCost: the last implementer turn that reported tokens; its conversation size when the provider gives it', () => {
    const byTurn = [
      { role: 'implementer', inputTokens: 40_000, contextTokens: 9000 },
      { role: 'implementer', inputTokens: 319_800, contextTokens: 61_000 },
      { role: 'reviewer', inputTokens: 30_000, contextTokens: 30_000 },
      { role: 'implementer', inputTokens: 0 },
    ];
    expect(askCost({ tokens: { byTurn } })).toEqual({ tokens: 61_000, upTo: false });
    // a provider (or an older session) without the conversation size: everything the turn read, as an upper bound
    expect(askCost({ tokens: { byTurn: [{ role: 'implementer', inputTokens: 319_800 }] } })).toEqual({ tokens: 319_800, upTo: true });
    expect(askCost({ tokens: { byTurn: [] } })).toBeUndefined();
    expect(askCost(undefined)).toBeUndefined();
  });
});
