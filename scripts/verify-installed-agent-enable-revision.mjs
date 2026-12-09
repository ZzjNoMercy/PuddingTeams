import assert from 'node:assert/strict';
import { registerPiWorkerFixture } from './installed-worker-fixture.mjs';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { cli, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-enable-revision-',
  usage: 'node scripts/verify-installed-agent-enable-revision.mjs /absolute/path/to/puddingteams',
});
const readAgent = async () => {
  const list = await request('GET', '/api/agents');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const agent = list.body.agents.find((item) => item.name === 'pi-b');
  assert.ok(agent);
  return agent;
};

try {
  await start();
  await registerPiWorkerFixture(base);
  const original = await readAgent();
  assert.equal(original.enabled, true);
  const disabled = await request('PUT', '/api/agents/pi-b/enabled', { enabled: false, expectedRevision: original.extensionRevision });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const stale = await request('PUT', '/api/agents/pi-b/enabled', { enabled: true, expectedRevision: original.extensionRevision });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'binding_conflict');
  const missing = await request('PUT', '/api/agents/pi-b/enabled', { enabled: true });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  const current = await readAgent();
  assert.equal(current.enabled, false);
  assert.equal(current.extensionRevision, disabled.body.revision);
  assert.equal(current.runConfigRevision, original.runConfigRevision ?? original.extensionRevision, '停用不得改变 Run 执行配置版本');
  console.log(JSON.stringify({ home, cli, initialRevision: original.extensionRevision, disabledRevision: disabled.body.revision, runConfigRevision: current.runConfigRevision, staleStatus: stale.status, missingRevisionStatus: missing.status, currentEnabled: current.enabled }, null, 2));
} finally {
  await stop();
}
