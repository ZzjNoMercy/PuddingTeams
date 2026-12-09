import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInstalledHarness, parseInstalledArgs } from './lib/installed-harness.mjs';

const usage = 'node scripts/verify-installed-mcp-secret-sigkill.mjs /absolute/path/to/puddingteams';
const { cli } = parseInstalledArgs(usage);
const childPath = path.join(process.cwd(), 'apps/server/scripts/mcp-secret-sigkill-child.ts');
const results = [];

for (const phase of ['before-catalog', 'after-catalog']) {
  const { home, ok, start, stop } = await createInstalledHarness({ prefix: 'puddingteams-mcp-secret-', usage });
  const child = spawnSync(process.execPath, ['--import', 'tsx', childPath, home, 'update', phase], {
    cwd: path.join(process.cwd(), 'apps/server'), encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(child.signal, 'SIGKILL', `${phase}: ${child.status}\n${child.stderr}`);
  try {
    await start();
    const server = (await ok('GET', '/api/extensions/mcp/servers')).servers.find((item) => item.id === 'docs');
    const expected = phase === 'before-catalog' ? 'Old' : 'New';
    assert.equal(server?.displayName, expected);
    assert.deepEqual(server?.secretKeys, ['API_TOKEN']);
    await assert.rejects(() => access(path.join(home, 'secrets', 'mcp', 'binding-transaction.json')), { code: 'ENOENT' });
    results.push({ phase, home, expectedCatalog: expected, pendingCleared: true });
  } finally {
    await stop();
  }
}
{
  const { home, ok, start, stop } = await createInstalledHarness({ prefix: 'puddingteams-mcp-agent-', usage });
  const agentChild = spawnSync(process.execPath, ['--import', 'tsx', path.join(process.cwd(), 'apps/server/scripts/mcp-agent-sigkill-child.ts'), home], {
    cwd: path.join(process.cwd(), 'apps/server'), encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(agentChild.signal, 'SIGKILL', `agent: ${agentChild.status}\n${agentChild.stderr}`);
  const before = JSON.parse(await readFile(path.join(home, 'state', 'agents.json'), 'utf8')).agents.find((item) => item.name === 'pi-b');
  assert.ok(before);
  try {
    await start();
    const after = (await ok('GET', '/api/agents')).agents.find((item) => item.name === 'pi-b');
    assert.equal(after.extensionRevision, before.extensionRevision + 1);
    assert.equal(after.runConfigRevision, before.runConfigRevision + 1);
    await assert.rejects(() => access(path.join(home, 'state', 'mcp-mutation-pending.json')), { code: 'ENOENT' });
    results.push({ phase: 'after-catalog-before-agent-revision', home, beforeRevision: before.runConfigRevision, afterRevision: after.runConfigRevision, pendingCleared: true });
  } finally {
    await stop();
  }
}
console.log(JSON.stringify({ cli, results }, null, 2));
