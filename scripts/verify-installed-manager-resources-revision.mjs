import assert from 'node:assert/strict';
import { registerPiWorkerFixture } from './installed-worker-fixture.mjs';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { cli, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-manager-resources-',
  usage: 'node scripts/verify-installed-manager-resources-revision.mjs /absolute/path/to/puddingteams',
});
const readAgent = async (name) => {
  const list = await request('GET', '/api/agents');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const agent = list.body.agents.find((item) => item.name === name);
  assert.ok(agent, `missing ${name}`);
  return agent;
};

try {
  await start();
  await registerPiWorkerFixture(base);
  const manager = await readAgent('manager');
  const savedManager = await request('PATCH', '/api/agents/manager/manager', { expectedRevision: manager.extensionRevision, description: 'new manager' });
  assert.equal(savedManager.status, 200, JSON.stringify(savedManager.body));
  const staleManager = await request('PATCH', '/api/agents/manager/manager', { expectedRevision: manager.extensionRevision, description: 'old manager' });
  assert.equal(staleManager.status, 409, JSON.stringify(staleManager.body));
  const missingManager = await request('PATCH', '/api/agents/manager/manager', { description: 'missing revision' });
  assert.equal(missingManager.status, 400, JSON.stringify(missingManager.body));
  assert.equal((await readAgent('manager')).description, 'new manager');

  const results = {};
  for (const name of ['manager', 'pi-b']) {
    const agent = await readAgent(name);
    if (!agent.pinned && agent.connector?.connectorId !== 'pi') throw new Error(`${name} is not a Pi Agent`);
    const saved = await request('PUT', `/api/agents/${name}/pi-resources`, { expectedRevision: agent.extensionRevision, piResources: { enabledSkills: ['new'] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const stale = await request('PUT', `/api/agents/${name}/pi-resources`, { expectedRevision: agent.extensionRevision, piResources: { enabledSkills: ['old'] } });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    const missing = await request('PUT', `/api/agents/${name}/pi-resources`, { piResources: null });
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    const current = await readAgent(name);
    assert.deepEqual(current.piResources.enabledSkills, ['new']);
    results[name] = { initialRevision: agent.extensionRevision, savedRevision: saved.body.revision, staleStatus: stale.status, missingRevisionStatus: missing.status };
  }
  console.log(JSON.stringify({ home, cli, managerPatch: { initialRevision: manager.extensionRevision, savedRevision: savedManager.body.revision, staleStatus: staleManager.status, missingRevisionStatus: missingManager.status }, piResources: results }, null, 2));
} finally {
  await stop();
}
