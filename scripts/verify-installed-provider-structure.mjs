import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { home, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-provider-structure-',
  usage: 'node scripts/verify-installed-provider-structure.mjs /absolute/path/to/installed/bin/puddingteams',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
  timeoutMs: 10_000,
  stopTimeoutMs: 30_000,
});
const agentDir = path.join(home, 'agent-dir');
try {
  await start();
  const initial = await request('GET', '/api/providers/custom');
  assert.equal(initial.status, 200);
  const valid = await request('PUT', '/api/providers/custom/fixture', { expectedRevision: initial.body.revision, name: 'Fixture', baseUrl: 'http://127.0.0.1/v1', api: 'openai-completions', models: [{ id: 'model' }] });
  assert.equal(valid.status, 200, JSON.stringify(valid.body));
  const file = path.join(agentDir, 'models.json');
  const malformed = '{"providers":{"fixture":{"models":[null]}}}\n';
  await writeFile(file, malformed);
  const listed = await request('GET', '/api/providers/custom');
  assert.equal(listed.status, 422);
  assert.equal(listed.body.code, 'provider_catalog_invalid');
  const save = await request('PUT', '/api/providers/custom/another', { expectedRevision: initial.body.revision, name: 'Another', baseUrl: 'http://127.0.0.1/v1', api: 'openai-completions', models: [{ id: 'model' }] });
  assert.equal(save.status, 422);
  assert.match(save.body.error, /models.json providers/);
  const remove = await request('DELETE', '/api/providers/custom/fixture', undefined, { 'x-expected-revision': initial.body.revision });
  assert.equal(remove.status, 422);
  assert.match(remove.body.error, /models.json providers/);
  assert.equal(await readFile(file, 'utf8'), malformed, 'malformed external bytes must not be rewritten');
  console.log(JSON.stringify({ home, listedStatus: listed.status, saveStatus: save.status, deleteStatus: remove.status, originalBytesPreserved: true }, null, 2));
} finally {
  await stop();
}
