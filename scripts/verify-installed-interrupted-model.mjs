import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { closeServer, createInstalledHarness, listenServer, waitUntil } from './lib/installed-harness.mjs';

const { cli, home, ok, start, stop, markStopped } = await createInstalledHarness({
  prefix: 'puddingteams-interrupted-model-',
  usage: 'node scripts/verify-installed-interrupted-model.mjs /absolute/path/to/puddingteams',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
});
const sockets = new Set();
let modelRequests = 0;
let phase = 'initial';
const modelCalls = [];
const model = createHttpServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
  modelRequests += 1;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = JSON.parse(raw);
  const title = body.messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes('你是对话标题生成器'));
  modelCalls.push({ phase, kind: title ? 'title' : 'main', hasUserIntent: raw.includes(content), size: raw.length });
  // Title generation is separate best-effort work. Only the real conversation
  // request is held open; counting exactly one total request races the title.
  if (title) {
    const chunk = (delta, finishReason = null) => JSON.stringify({ id: 'title', object: 'chat.completion.chunk', created: 1780000000, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finishReason }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${chunk({ role: 'assistant', content: '模型中断验证' })}\n\n`);
    res.write(`data: ${chunk({}, 'stop')}\n\n`);
    res.end('data: [DONE]\n\n');
  }
});
model.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const modelPort = await listenServer(model);
const waitFor = (fn, label) => waitUntil(fn, { timeoutMs: 15_000, message: `timeout waiting for ${label}` });
const key = 'ordinary-running-crash-0001';
const content = '模型请求已开始后中断';
try {
  await start();
  const catalog = await ok('GET', '/api/providers/custom');
  await ok('PUT', '/api/providers/custom/fixture', { expectedRevision: catalog.revision, name: 'Local Fixture', baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', models: [{ id: 'fixture-model' }] });
  await ok('POST', '/api/providers/fixture/key', { apiKey: 'fixture-only' });
  const solo = (await ok('GET', '/api/rooms')).rooms.find((room) => room.type === 'solo');
  assert.ok(solo?.activeSession);
  const sessionId = solo.activeSession;
  await ok('POST', `/api/sessions/${sessionId}/model`, { model: 'fixture/fixture-model' });
  await ok('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key });
  await waitFor(() => modelCalls.some(call => call.kind === 'main' && call.hasUserIntent), 'complete main conversation request');
  await waitFor(() => modelCalls.some(call => call.kind === 'title'), 'separate title request');
  assert.equal(modelCalls.filter(call => call.kind === 'main').length, 1, 'exactly one main request before interruption');
  const live = await ok('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(live.running, true);
  const pid = JSON.parse(await readFile(path.join(home, 'run', 'server.pid'), 'utf8')).pid;
  process.kill(pid, 'SIGKILL');
  markStopped();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const requestsBeforeRestart = modelRequests;
  phase = 'restart';
  await start();
  phase = 'cold_read';
  const cold = await ok('GET', `/api/sessions/${sessionId}/messages`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  phase = 'replay';
  const replay = await ok('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const users = cold.messages.filter((message) => message.role === 'user' && JSON.stringify(message.content).includes(content));
  const assistants = cold.messages.filter((message) => message.role === 'assistant');
  assert.equal(users.length, 1);
  assert.equal(cold.running, false);
  assert.equal(cold.unansweredUserMessage, true);
  assert.equal(assistants.length, 0);
  assert.equal(modelRequests, requestsBeforeRestart, 'cold read and same-key replay must not request the model');
  assert.equal(modelCalls.filter(call => call.kind === 'main').length, 1);
  console.log(JSON.stringify({ home, cli, sessionId, modelRequests, modelCalls, liveRunning: live.running, coldRunning: cold.running, coldUnansweredUserMessage: cold.unansweredUserMessage, coldUsers: users.length, coldAssistants: assistants.length, replayAccepted: replay.accepted, coldCustomTypes: cold.messages.filter((message) => message.customType).map((message) => message.customType) }, null, 2));
} finally {
  await stop();
  for (const socket of sockets) socket.destroy();
  await closeServer(model);
}
