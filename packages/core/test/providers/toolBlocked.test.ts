import { describe, expect, it } from 'vitest';
import { blockedToolCallEvent } from '../../src/index.js';
import { createHarness } from '../helpers.js';

describe('orchestrator: blocked tool calls', () => {
  it('records a distinct tool_blocked audit event next to the agent_event', async () => {
    const blocked = blockedToolCallEvent({
      toolName: 'Bash',
      toolInput: { command: 'sudo ls' },
      toolUseId: 't1',
      rule: 'denylist',
      ruleId: 'privilege',
      reason: 'command matches denylist rule "privilege"',
    });
    const h = createHarness({
      provider: {
        phases: {
          plan: { finalText: '1. do it' },
          implement: { events: [blocked, { type: 'tool_call', name: 'Bash', input: { command: 'ls' } }], files: { 'a.txt': 'a\n' }, finalText: 'done' },
          review: { finalText: '{"verdict":"pass","findings":[]}' },
        },
      },
    });
    try {
      const task = await h.run();
      const audit = h.audit.list({ taskId: task.id });
      const tb = audit.filter((e) => e.type === 'tool_blocked');
      expect(tb).toHaveLength(1);
      expect(tb[0]!.actor).toBe('claude');
      expect(tb[0]!.payload).toMatchObject({ name: 'Bash', phase: 'implement', blocked: { blocked: true, rule: 'denylist', ruleId: 'privilege' } });
      expect(audit.filter((e) => e.type === 'agent_event' && (e.payload as { event: { type: string } }).event.type === 'tool_call')).toHaveLength(2);
      expect(h.events.some((e) => e.type === 'tool_blocked')).toBe(true);
    } finally {
      h.close();
    }
  });
});
