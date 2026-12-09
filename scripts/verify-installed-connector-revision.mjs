import assert from 'node:assert/strict';
import { registerPuddingClawFixture } from './installed-worker-fixture.mjs';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { cli, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-connector-revision-',
  usage: 'node scripts/verify-installed-connector-revision.mjs /absolute/path/to/puddingteams',
});

try {
  await start();
  await registerPuddingClawFixture(base);
  const initial = await request('GET', '/api/agents');
  assert.equal(initial.status, 200);
  const agent = initial.body.agents.find((item) => item.name === 'puddingclaw');
  assert.ok(agent);
  const input = { extensionId: 'puddingclaw', connectorId: 'puddingclaw', transport: 'spawn', config: { command: 'puddingclaw' } };
  const saved = await request('PUT', '/api/agents/puddingclaw/connector', { ...input, expectedRevision: agent.extensionRevision });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const stale = await request('PUT', '/api/agents/puddingclaw/connector', { ...input, expectedRevision: agent.extensionRevision, config: { command: 'old' } });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'binding_conflict');
  const missing = await request('PUT', '/api/agents/puddingclaw/connector', input);
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  const current = await request('GET', '/api/agents');
  const persisted = current.body.agents.find((item) => item.name === 'puddingclaw');
  assert.deepEqual(persisted.connector.config, { command: 'puddingclaw' });
  assert.equal(persisted.extensionRevision, saved.body.revision);
  console.log(JSON.stringify({ home, cli, initialRevision: agent.extensionRevision, savedRevision: saved.body.revision, staleStatus: stale.status, missingRevisionStatus: missing.status, currentConfig: persisted.connector.config }, null, 2));
} finally {
  await stop();
}
