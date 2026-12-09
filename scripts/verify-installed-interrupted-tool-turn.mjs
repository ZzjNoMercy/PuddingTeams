import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { closeServer, createInstalledHarness, execFileAsync, listenServer, waitUntil } from './lib/installed-harness.mjs';

const { cli, mode, home, port, ok, start, stop, markStopped } = await createInstalledHarness({
  prefix: 'puddingteams-interrupted-tool-',
  usage: 'node scripts/verify-installed-interrupted-tool-turn.mjs /absolute/path/to/puddingteams [after-tool|during-tool]',
  modes: ['after-tool', 'during-tool'],
  defaultMode: 'after-tool',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
});
const sockets = new Set();
const content = '请读取项目 README，随后总结';
const key = 'tool-turn-crash-0001';
const readPath = mode === 'during-tool' ? path.join(home, 'blocked-read.fifo') : path.resolve(import.meta.dirname, '../README.md');
if (mode === 'during-tool') await execFileAsync('/usr/bin/mkfifo', [readPath]);
let phase = 'initial';
let toolRequests = 0;
let continuationRequests = 0;
let modelRequests = 0;
let readToolAvailable = false;
const model = createHttpServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  modelRequests += 1;
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const names = (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
  const isTitle = JSON.stringify(body).includes('请为下面这段对话');
  const hasToolResult = (body.messages ?? []).some((message) => message.role === 'tool');
  const id = `fixture-${modelRequests}`;
  const send = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1780000000, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
  if (!isTitle && !hasToolResult) {
    readToolAvailable = names.includes('read');
    assert.ok(readToolAvailable, 'Manager must expose the read-only tool');
    toolRequests += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-read-fixture', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: readPath }) } }] });
    send({}, 'tool_calls');
    res.end('data: [DONE]\n\n');
    return;
  }
  if (!isTitle && hasToolResult) {
    continuationRequests += 1;
    return; // Hold the final reply until the real server is killed.
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ role: 'assistant', content: 'fixture title' });
  send({}, 'stop');
  res.end('data: [DONE]\n\n');
});
model.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const modelPort = await listenServer(model);
const waitFor = (fn, label) => waitUntil(fn, { timeoutMs: 15_000, message: `timeout waiting for ${label}` });
let ws;
const frames = [];
try {
  await start();
  const catalog = await ok('GET', '/api/providers/custom');
  await ok('PUT', '/api/providers/custom/fixture', { expectedRevision: catalog.revision, name: 'Local Fixture', baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', models: [{ id: 'fixture-model' }] });
  await ok('POST', '/api/providers/fixture/key', { apiKey: 'fixture-only' });
  const solo = (await ok('GET', '/api/rooms')).rooms.find((room) => room.type === 'solo');
  assert.ok(solo?.activeSession);
  const sessionId = solo.activeSession;
  await ok('POST', `/api/sessions/${sessionId}/model`, { model: 'fixture/fixture-model' });
  if (mode === 'during-tool') {
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${sessionId}/ws`);
    ws.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))));
    await waitFor(() => frames.some((frame) => frame.type === 'session_ready'), 'WebSocket subscription');
  }
  await ok('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key });
  const live = await waitFor(async () => {
    const history = await ok('GET', `/api/sessions/${sessionId}/messages`);
    const toolUse = history.messages.some((message) => message.role === 'assistant' && message.stopReason === 'toolUse');
    return mode === 'during-tool'
      ? toolUse && frames.some((frame) => frame.type === 'tool_execution_start' && frame.toolCallId === 'call-read-fixture') ? history : undefined
      : continuationRequests > 0 && toolUse && history.messages.some((message) => message.role === 'toolResult') ? history : undefined;
  }, mode === 'during-tool' ? 'durable tool call and live tool execution' : 'durable tool call, tool result and second model request');
  assert.equal(live.running, true);
  if (mode === 'during-tool') {
    assert.equal(live.messages.some((message) => message.role === 'toolResult'), false);
    assert.equal(continuationRequests, 0);
  }
  const pid = JSON.parse(await readFile(path.join(home, 'run', 'server.pid'), 'utf8')).pid;
  process.kill(pid, 'SIGKILL');
  markStopped();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const requestsBeforeRestart = modelRequests;
  phase = 'restart';
  await start();
  phase = 'cold_read';
  const cold = await ok('GET', `/api/sessions/${sessionId}/messages`);
  phase = 'replay';
  const replay = await ok('POST', `/api/sessions/${sessionId}/messages`, { content }, { 'idempotency-key': key });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(cold.running, false);
  assert.deepEqual(cold.runningToolCallIds, [], 'cold restart must not claim the killed local tool is still running');
  assert.equal(cold.unansweredUserMessage, false);
  assert.equal(cold.unfinishedAssistantTurn, true);
  assert.equal(cold.messages.filter((message) => message.role === 'user' && JSON.stringify(message.content).includes(content)).length, 1);
  assert.equal(cold.messages.filter((message) => message.role === 'assistant' && message.stopReason === 'toolUse').length, 1);
  const results = cold.messages.filter((message) => message.role === 'toolResult');
  assert.equal(results.length, mode === 'during-tool' ? 0 : 1);
  if (mode === 'after-tool') {
    assert.equal(results[0].toolCallId, 'call-read-fixture');
    assert.equal(results[0].isError, false);
    assert.match(JSON.stringify(results[0].content), /PuddingTeams/);
  }
  const sessionFiles = (await readdir(path.join(home, 'sessions'))).filter((name) => name.endsWith('.jsonl'));
  assert.equal(sessionFiles.length, 1);
  const entries = (await readFile(path.join(home, 'sessions', sessionFiles[0]), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(entries.filter((entry) => entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.stopReason === 'toolUse').length, 1);
  assert.equal(entries.filter((entry) => entry.type === 'message' && entry.message?.role === 'toolResult').length, mode === 'during-tool' ? 0 : 1);
  assert.equal(replay.accepted, true);
  assert.equal(toolRequests, 1, 'same-key replay must not request a second tool call');
  assert.equal(modelRequests, requestsBeforeRestart, 'cold read and same-key replay must not request the model');
  console.log(JSON.stringify({ home, cli, mode, sessionId, readToolAvailable, toolRequests, continuationRequests, modelRequests, requestsBeforeRestart, liveRunning: live.running, coldRunning: cold.running, coldUnfinishedAssistantTurn: cold.unfinishedAssistantTurn, coldToolResults: results.length, replayAccepted: replay.accepted, phase }, null, 2));
} finally {
  ws?.close();
  await stop();
  for (const socket of sockets) socket.destroy();
  await closeServer(model);
}
