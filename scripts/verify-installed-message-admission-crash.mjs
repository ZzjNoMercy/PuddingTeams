import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeServer, createInstalledHarness, listenServer, parseInstalledArgs } from './lib/installed-harness.mjs';

const usage = 'node scripts/verify-installed-message-admission-crash.mjs /absolute/path/to/puddingteams after_user|after_admission';
const { mode } = parseInstalledArgs(usage, { modes: ['after_user', 'after_admission'] });
const preload = fileURLToPath(new URL('./fixture-crash-message-admission.cjs', import.meta.url));
const { cli, home, request, ok, start, stop, markStopped } = await createInstalledHarness({
  prefix: `puddingteams-message-${mode}-`,
  usage,
  modes: ['after_user', 'after_admission'],
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
  extraEnv: { PUDDINGTEAMS_MESSAGE_CRASH_MODE: mode, NODE_OPTIONS: `--require=${preload}` },
});
const modelSockets = new Set();
let modelRequests = 0;
const model = createHttpServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
  modelRequests += 1;
  for await (const _ of req) { /* hold the model turn until the server is killed */ }
});
model.on('connection', (socket) => { modelSockets.add(socket); socket.on('close', () => modelSockets.delete(socket)); });
const modelPort = await listenServer(model);
const key = `ordinary-crash-${mode}-0001`;
const content = `普通消息 ${mode} 中断`;
try {
  await start();
  const catalog = await ok('GET', '/api/providers/custom');
  await ok('PUT', '/api/providers/custom/fixture', { expectedRevision: catalog.revision, name: 'Local Fixture', baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', models: [{ id: 'fixture-model' }] });
  await ok('POST', '/api/providers/fixture/key', { apiKey: 'fixture-only' });
  const solo = (await ok('GET', '/api/rooms')).rooms.find((room) => room.type === 'solo');
  assert.ok(solo?.activeSession);
  const sessionId = solo.activeSession;
  await ok('POST', `/api/sessions/${sessionId}/model`, { model: 'fixture/fixture-model' });
  let disconnected = false;
  try { await request('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key }); }
  catch { disconnected = true; }
  assert.equal(disconnected, true, 'SIGKILL must break the first HTTP response');
  markStopped();
  const markerFile = path.join(home, `ordinary-message-${mode}-killed`);
  const sessionFile = (await readFile(markerFile, 'utf8')).trim();
  assert.ok(sessionFile.endsWith('.jsonl'));
  const before = (await readFile(sessionFile, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const userBefore = before.filter((entry) => entry.type === 'message' && entry.message?.role === 'user' && JSON.stringify(entry.message.content).includes(content));
  const admissionsBefore = before.filter((entry) => entry.type === 'custom_message' && entry.customType === 'pudding:message_admission' && entry.details?.operationId === key);
  assert.equal(userBefore.length, 1);
  assert.equal(admissionsBefore.length, mode === 'after_user' ? 0 : 1);
  const requestsBeforeReplay = modelRequests;

  await start();
  const replay = await request('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key });
  assert.equal(replay.status, mode === 'after_user' ? 409 : 200, JSON.stringify(replay.body));
  if (mode === 'after_user') assert.equal(replay.body.code, 'message_delivery_unconfirmed');
  else assert.equal(replay.body.accepted, true);
  const after = (await readFile(sessionFile, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(after.filter((entry) => entry.type === 'message' && entry.message?.role === 'user' && JSON.stringify(entry.message.content).includes(content)).length, 1);
  assert.equal(after.filter((entry) => entry.type === 'custom_message' && entry.customType === 'pudding:message_admission' && entry.details?.operationId === key).length, admissionsBefore.length);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(modelRequests, requestsBeforeReplay, 'same-key replay must not call the model again');
  console.log(JSON.stringify({ home, cli, mode, sessionId, firstStatus: 'connection_lost', replayStatus: replay.status, durableUsers: 1, admissions: admissionsBefore.length, modelRequests, duplicateExecutionPrevented: true }, null, 2));
} finally {
  await stop();
  for (const socket of modelSockets) socket.destroy();
  await closeServer(model);
}
