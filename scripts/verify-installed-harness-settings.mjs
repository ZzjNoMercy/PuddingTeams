import assert from 'node:assert/strict';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { home, request: rawRequest, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-m1-harness-',
  usage: 'node scripts/verify-installed-harness-settings.mjs /absolute/path/to/installed/bin/puddingteams',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
  timeoutMs: 10_000,
  stopTimeoutMs: 30_000,
});
const request = (method, body) => rawRequest(method, '/api/settings/harness', body);
try {
  await start();
  const initial = await request('GET');
  assert.equal(initial.status, 200);
  assert.match(initial.body.revision, /^[a-f0-9]{64}$/);
  const missing = await request('PUT', { codeSearch: { defaultProvider: 'fff' } });
  assert.equal(missing.status, 428);
  const accepted = await request('PUT', { expectedRevision: initial.body.revision, codeSearch: { defaultProvider: 'fff' } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.notEqual(accepted.body.revision, initial.body.revision);
  const stale = await request('PUT', { expectedRevision: initial.body.revision, goalRecovery: { mode: 'manual' } });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.currentRevision, accepted.body.revision);
  const beforeRestart = await request('GET');
  assert.equal(beforeRestart.body.revision, accepted.body.revision);
  assert.equal(beforeRestart.body.harness.codeSearch.defaultProvider, 'fff');
  assert.equal(beforeRestart.body.harness.goalRecovery.mode, 'safe_auto');
  await stop();
  await start();
  const afterRestart = await request('GET');
  assert.equal(afterRestart.body.revision, accepted.body.revision);
  assert.equal(afterRestart.body.harness.goalRecovery.mode, 'safe_auto');
  const normalized = await request('PUT', { expectedRevision: afterRestart.body.revision, verification: { reviewers: { evidenceModel: '  provider/model  ' } } });
  assert.equal(normalized.status, 200, JSON.stringify(normalized.body));
  assert.equal(normalized.body.harness.verification.reviewers.evidenceModel, 'provider/model');
  assert.equal(normalized.body.revision, (await request('GET')).body.revision);
  console.log(JSON.stringify({ home, initialRevision: initial.body.revision, acceptedRevision: accepted.body.revision, staleStatus: stale.status, revisionStableAcrossRestart: true, normalizedRevisionMatchesGet: true }, null, 2));
} finally {
  await stop();
}
