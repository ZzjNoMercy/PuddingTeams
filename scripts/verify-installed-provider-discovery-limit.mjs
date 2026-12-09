import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { closeServer, createInstalledHarness, listenServer } from './lib/installed-harness.mjs';

const { home, ok, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-provider-discovery-',
  usage: 'node scripts/verify-installed-provider-discovery-limit.mjs /absolute/path/to/installed/bin/puddingteams',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
  timeoutMs: 10_000,
  stopTimeoutMs: 30_000,
});
const upstream = createHttpServer((req, res) => {
  if (req.url === '/small/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
    return;
  }
  if (req.url === '/large/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fixture-model' }], padding: 'x'.repeat(1_100_000) }));
    return;
  }
  if (req.url === '/chunked/models') {
    res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
    res.write('{"data":[{"id":"fixture-model"}],"padding":"');
    res.write('x'.repeat(600_000));
    res.end(`${'x'.repeat(500_000)}"}`);
    return;
  }
  res.writeHead(404);
  res.end();
});
const upstreamBase = `http://127.0.0.1:${await listenServer(upstream)}`;
const post = (route, endpoint) => ok('POST', route, { baseUrl: `${upstreamBase}/${endpoint}` });
try {
  await start();
  const normal = await post('/api/providers/discover', 'small');
  assert.equal(normal.ok, true);
  assert.deepEqual(normal.models, [{ id: 'fixture-model' }]);
  for (const endpoint of ['large', 'chunked']) {
    const result = await post('/api/providers/discover', endpoint);
    assert.equal(result.ok, false, endpoint);
    assert.match(result.error ?? '', /过大/, endpoint);
    assert.deepEqual(result.models, [], endpoint);
  }
  const test = await post('/api/providers/test', 'large');
  assert.equal(test.ok, true);
  assert.equal(Object.hasOwn(test, 'body'), false);
  console.log(JSON.stringify({ home, normalModels: normal.models.length, oversizedModesRejected: ['content-length', 'chunked'], connectionTestStatusOnly: true }, null, 2));
} finally {
  await stop();
  await closeServer(upstream);
}
