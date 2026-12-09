import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { registerCodexFixture } from './installed-worker-fixture.mjs';
import { createInstalledHarness, waitForBrowserHold } from './lib/installed-harness.mjs';

// Real first-party Codex Connector rehearsal. The Teams Home and workspace are
// isolated; Codex uses the operator's existing login without copying auth files.
const workspace = await mkdtemp('/private/tmp/puddingteams-real-codex-workspace-');
const { mode, home, base, ok, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-real-codex-',
  usage: 'node scripts/verify-installed-real-codex-direct.mjs /absolute/path/to/puddingteams [verify|browser-hold]',
  modes: ['verify', 'browser-hold'],
  defaultMode: 'verify',
  agentDirName: 'pi-agent',
  cwd: workspace,
  timeoutMs: 30_000,
  idempotency: 'messages',
  baseEnv: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
  },
});
try {
  await start();
  await registerCodexFixture(base);
  const codex = (await ok('GET', '/api/agents')).agents.find((agent) => agent.name === 'codex');
  assert.ok(codex?.enabled, 'Codex fixture Worker must be enabled');
  assert.equal(codex.connector?.connectorId, 'codex');
  const options = (await ok('GET', '/api/agents/codex/connector/config-options/model')).options;
  assert.ok(Array.isArray(options) && options.length > 0, 'Codex must report account-available models');
  const model = (options.find((option) => option.isDefault) ?? options[0]).value;
  await ok('PUT', '/api/agents/codex/connector', {
    ...codex.connector,
    config: { sandbox: 'read-only', model },
    expectedRevision: codex.extensionRevision,
  });
  const createdWorkspace = (await ok('POST', '/api/workspaces', { path: workspace, name: 'isolated-codex-rehearsal' })).workspace;
  const room = (await ok('POST', '/api/rooms', { type: 'direct', members: ['codex'], workspaceId: createdWorkspace.id })).room;
  assert.equal(room.cwdSnapshot, workspace, 'Codex must run in the empty isolated workspace');
  const sessionId = room.activeSession;
  await ok('POST', `/api/sessions/${sessionId}/messages`, { content: '请只回答：REAL_CODEX_CONNECTOR_OK。不要修改文件。' });
  const deadline = Date.now() + 120_000;
  let outcome;
  let types = [];
  while (Date.now() < deadline) {
    const messages = (await ok('GET', `/api/sessions/${sessionId}/messages`)).messages;
    types = messages.filter((item) => item.role === 'custom').map((item) => item.customType);
    outcome = messages.find((item) => item.customType === 'pudding:task_result');
    if (outcome) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(outcome, `Codex direct result timed out; custom types: ${types.join(', ')}`);
  const serialized = JSON.stringify(outcome);
  assert.match(serialized, /REAL_CODEX_CONNECTOR_OK/, `Codex result did not contain expected answer: ${serialized.slice(0, 800)}`);
  console.log(JSON.stringify({ home, workspace, base, mode, roomId: room.id, sessionId, connector: codex.connector.connectorId, model, customTypes: types, resultMatched: true }, null, 2));
  if (mode === 'browser-hold') await waitForBrowserHold();
} finally {
  await stop();
}
