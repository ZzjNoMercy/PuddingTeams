import assert from 'node:assert/strict';
import { createInstalledHarness, waitForBrowserHold } from './lib/installed-harness.mjs';

const { cli, mode, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-mcp-revision-',
  usage: 'node scripts/verify-installed-mcp-revision.mjs /absolute/path/to/puddingteams [verify|browser-hold]',
  modes: ['verify', 'browser-hold'],
  defaultMode: 'verify',
});

try {
  await start();
  const created = await request('POST', '/api/extensions/mcp/servers', {
    id: 'fixture-docs',
    displayName: 'Fixture Docs',
    definition: { url: 'https://mcp.example.test' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const initial = await request('GET', '/api/agents/manager/mcp');
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.deepEqual(initial.body.serverIds, []);
  const selected = await request('PUT', '/api/agents/manager/mcp', {
    expectedRevision: initial.body.revision,
    serverIds: ['fixture-docs'],
  });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));

  const stale = await request('PUT', '/api/agents/manager/mcp', {
    expectedRevision: initial.body.revision,
    serverIds: [],
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'binding_conflict');
  const current = await request('GET', '/api/agents/manager/mcp');
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.deepEqual(current.body.serverIds, ['fixture-docs']);
  assert.equal(current.body.revision, selected.body.revision);

  const missingRevision = await request('PUT', '/api/agents/manager/mcp', { serverIds: [] });
  assert.equal(missingRevision.status, 400, JSON.stringify(missingRevision.body));
  const updated = await request('PUT', '/api/extensions/mcp/servers/fixture-docs', {
    displayName: 'Fixture Docs Updated',
    definition: { url: 'https://mcp-updated.example.test' },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const afterUpdate = await request('GET', '/api/agents/manager/mcp');
  assert.equal(afterUpdate.body.revision, selected.body.revision + 1, 'MCP 目录变化须使引用它的 Agent 修订失效');
  assert.deepEqual(afterUpdate.body.serverIds, ['fixture-docs']);
  console.log(JSON.stringify({ home, base, cli, mode, initialRevision: initial.body.revision, selectedRevision: selected.body.revision, catalogUpdateRevision: afterUpdate.body.revision, staleStatus: stale.status, staleCode: stale.body.code, currentServerIds: afterUpdate.body.serverIds, missingRevisionStatus: missingRevision.status }, null, 2));
  if (mode === 'browser-hold') await waitForBrowserHold();
} finally {
  await stop();
}
