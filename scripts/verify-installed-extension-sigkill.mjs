import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { cli, home, ok, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-extension-sigkill-',
  usage: 'node scripts/verify-installed-extension-sigkill.mjs /absolute/path/to/puddingteams',
});
const childPath = path.join(process.cwd(), 'apps/server/scripts/extension-sigkill-child.ts');
const child = spawnSync(process.execPath, ['--import', 'tsx', childPath, home], {
  cwd: path.join(process.cwd(), 'apps/server'), encoding: 'utf8', timeout: 30000,
});
assert.equal(child.signal, 'SIGKILL', `fixture child must die at revision write: ${child.status}\n${child.stderr}`);

const registry = JSON.parse(await readFile(path.join(home, 'extensions', 'registry.json'), 'utf8'));
const installed = registry.extensions.find((entry) => entry.manifest.id === 'fixture-extension');
assert.equal(installed?.version, '1.0.1', 'new Extension version must be durable before SIGKILL');
const agents = JSON.parse(await readFile(path.join(home, 'state', 'agents.json'), 'utf8'));
const before = agents.agents.find((agent) => agent.name === 'pi-b');
assert.ok(before);
assert.equal(before.extensionRevision, 2, 'Agent revision must still be old at SIGKILL');
assert.equal(before.runConfigRevision, 2);
const pendingPath = path.join(home, 'state', 'extension-mutation-pending.json');
const pending = JSON.parse(await readFile(pendingPath, 'utf8'));
assert.deepEqual(pending.agentIds, ['pi-b']);

try {
  await start();
  const after = (await ok('GET', '/api/agents')).agents.find((agent) => agent.name === 'pi-b');
  assert.equal(after.extensionRevision, before.extensionRevision + 1);
  assert.equal(after.runConfigRevision, before.runConfigRevision + 1);
  await assert.rejects(() => access(pendingPath), { code: 'ENOENT' });
  const extension = (await ok('GET', '/api/extensions/catalog?kind=capability')).extensions.find((entry) => entry.manifest.id === 'fixture-extension');
  assert.equal(extension?.version, '1.0.1');
  assert.equal(extension?.loaded, true);
  console.log(JSON.stringify({ home, cli, childSignal: child.signal, durableExtensionVersion: installed.version, revisionAtKill: before.runConfigRevision, revisionAfterRestart: after.runConfigRevision, pendingCleared: true }, null, 2));
} finally {
  await stop();
}
