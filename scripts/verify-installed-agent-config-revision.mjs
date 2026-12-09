import assert from 'node:assert/strict';
import { createInstalledHarness, waitForBrowserHold } from './lib/installed-harness.mjs';

const { cli, mode, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-agent-config-',
  usage: 'node scripts/verify-installed-agent-config-revision.mjs /absolute/path/to/puddingteams [verify|browser-hold]',
  modes: ['verify', 'browser-hold'],
  defaultMode: 'verify',
});

try {
  await start();
  const create = await request('POST', '/api/agents', {
    name: 'fixture-worker', description: 'initial', enabled: false,
    invoke: { type: 'command', command: 'echo', runArgs: [] },
  });
  assert.equal(create.status, 200, JSON.stringify(create.body));

  const results = {};
  for (const name of ['manager', 'fixture-worker']) {
    const list = await request('GET', '/api/agents');
    assert.equal(list.status, 200);
    const initial = list.body.agents.find((agent) => agent.name === name);
    assert.ok(initial);
    const newer = await request('PUT', `/api/agents/${name}/config`, { expectedRevision: initial.extensionRevision, description: 'newer' });
    assert.equal(newer.status, 200, JSON.stringify(newer.body));
    const stale = await request('PUT', `/api/agents/${name}/config`, { expectedRevision: initial.extensionRevision, description: 'stale' });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    const missing = await request('PUT', `/api/agents/${name}/config`, { description: 'missing revision' });
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    const current = await request('GET', '/api/agents');
    assert.equal(current.body.agents.find((agent) => agent.name === name).description, 'newer');
    results[name] = { initialRevision: initial.extensionRevision, savedRevision: newer.body.revision, staleStatus: stale.status, missingRevisionStatus: missing.status };
  }
  const worker = (await request('GET', '/api/agents')).body.agents.find((agent) => agent.name === 'fixture-worker');
  const fullStale = await request('PUT', '/api/agents/fixture-worker', { ...worker, expectedRevision: worker.extensionRevision - 1, description: 'full stale' });
  assert.equal(fullStale.status, 409, JSON.stringify(fullStale.body));
  assert.equal((await request('GET', '/api/agents')).body.agents.find((agent) => agent.name === 'fixture-worker').description, 'newer');
  const fullCurrent = await request('PUT', '/api/agents/fixture-worker', { ...worker, expectedRevision: worker.extensionRevision, description: 'full current' });
  assert.equal(fullCurrent.status, 200, JSON.stringify(fullCurrent.body));
  const afterFull = (await request('GET', '/api/agents')).body.agents.find((agent) => agent.name === 'fixture-worker');
  assert.equal(afterFull.description, 'full current');
  assert.equal(Object.hasOwn(afterFull, 'expectedRevision'), false);
  console.log(JSON.stringify({ home, base, cli, mode, results, fullStaleStatus: fullStale.status, fullCurrentStatus: fullCurrent.status, revisionFieldPersisted: false }, null, 2));
  if (mode === 'browser-hold') await waitForBrowserHold();
} finally {
  await stop();
}
