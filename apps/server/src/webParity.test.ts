/**
 * B-070: the web keeps copies of the provider list and the effort values (it does not import core). They must follow core's
 * `AGENT_PROVIDER_IDS` / `AGENT_EFFORTS` and the server's `AGENT_PROVIDERS`.
 */
import { AGENT_EFFORTS, AGENT_PROVIDER_IDS } from '@aidev/core';
import { describe, expect, it } from 'vitest';
import { EFFORT_OPTIONS, PROVIDER_IDS, PROVIDER_LABEL } from '../../web/src/lib/agentDefaults';
import { MODEL_CATALOG } from './models.js';
import { AGENT_PROVIDERS } from './settings.js';

describe('web copies of the provider data', () => {
  it('lists the same providers as core and the server', () => {
    expect([...PROVIDER_IDS]).toEqual([...AGENT_PROVIDER_IDS]);
    expect([...PROVIDER_IDS]).toEqual([...AGENT_PROVIDERS]);
    expect(Object.keys(PROVIDER_LABEL)).toEqual([...AGENT_PROVIDER_IDS]);
  });

  it('has the same effort values per provider as core', () => {
    for (const p of AGENT_PROVIDER_IDS) expect([...EFFORT_OPTIONS[p]]).toEqual([...AGENT_EFFORTS[p]]);
  });

  it('the model catalog suggests Copilot models', () => {
    expect(MODEL_CATALOG.filter((m) => m.provider === 'copilot').map((m) => m.model)).toEqual(['claude-sonnet-5.5', 'gpt-5.2']);
  });
});
