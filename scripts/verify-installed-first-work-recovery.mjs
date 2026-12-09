import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInstalledHarness, parseInstalledArgs, startMockServer, waitForBrowserHold, waitUntil } from './lib/installed-harness.mjs';

const usage = 'node scripts/verify-installed-first-work-recovery.mjs /absolute/path/to/installed/bin/puddingteams [crash|drop|corrupt|postaccept|browser-hold|browser-crash-hold]';
const modes = ['crash', 'drop', 'corrupt', 'postaccept', 'browser-hold', 'browser-crash-hold'];
const { mode } = parseInstalledArgs(usage, { modes, defaultMode: 'crash' });
const preload = fileURLToPath(new URL('./fixture-fail-first-user.cjs', import.meta.url));
const { home, base, request, start, stop, markStopped } = await createInstalledHarness({
  prefix: 'puddingteams-m1-unaccepted-',
  usage,
  modes,
  defaultMode: 'crash',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
  stopTimeoutMs: 30_000,
  extraEnv: mode === 'browser-hold' ? {} : { PUDDINGTEAMS_FIXTURE_USER_WRITE: mode === 'browser-crash-hold' ? 'crash' : mode, NODE_OPTIONS: `--require=${preload}` },
});
let releaseModel = mode !== 'drop';
let modelRequests = 0;
const mock = await startMockServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
  modelRequests++;
  for await (const _ of req) { /* drain */ }
  if (!releaseModel) return;
  const chunk = (delta, finishReason = null) => JSON.stringify({ id: `fixture-${modelRequests}`, object: 'chat.completion.chunk', created: 1780000000, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finishReason }] });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${chunk({ role: 'assistant', content: 'retry accepted' })}\n\n`);
  res.write(`data: ${chunk({}, 'stop')}\n\n`);
  res.end('data: [DONE]\n\n');
});
const modelPort = mock.port;
try {
  await start();
  const catalog = await request('GET', '/api/providers/custom');
  assert.equal(catalog.status, 200);
  const provider = await request('PUT', '/api/providers/custom/fixture', { expectedRevision: catalog.body.revision, name: 'Local Fixture', baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', models: [{ id: 'fixture-model' }] });
  assert.equal(provider.status, 200, JSON.stringify(provider.body));
  const key = await request('POST', '/api/providers/fixture/key', { apiKey: 'fixture-only' });
  assert.equal(key.status, 200, JSON.stringify(key.body));
  const rooms = await request('GET', '/api/rooms');
  const manager = rooms.body.rooms.find((room) => room.type === 'solo');
  assert.ok(manager);
  const operationKey = 'installed-unaccepted-firstwork-0001';
  const payload = { content: '冻结后未持久接纳的首发', modelRef: 'fixture/fixture-model', attachments: [{ filename: 'draft.txt', data: Buffer.from('attachment bytes').toString('base64') }], workspaceId: manager.workspace?.id ?? null, cwdSnapshot: manager.cwdSnapshot };
  const send = () => request('POST', `/api/rooms/${manager.id}/new-work`, payload, operationKey);
  if (mode === 'browser-crash-hold') {
    console.log(JSON.stringify({ home, base, modelPort, managerRoomId: manager.id, mode, stage: 'ready_for_browser' }, null, 2));
    const marker = path.join(home, 'first-user-write-injected');
    await waitUntil(() => readFile(marker).catch(() => null), { timeoutMs: 5 * 60 * 1000, intervalMs: 100, message: 'browser did not reach injected first user write' });
    markStopped();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await start();
    console.log(JSON.stringify({ home, base, mode, stage: 'restarted_after_first_write_crash' }, null, 2));
    await waitForBrowserHold(10 * 60 * 1000);
  } else if (mode === 'browser-hold') {
    console.log(JSON.stringify({ home, base, modelPort, managerRoomId: manager.id, mode }, null, 2));
    await waitForBrowserHold();
  } else if (mode === 'postaccept') {
    const accepted = await send();
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const sessionId = accepted.body.sessionId;
    await waitUntil(async () => (await request('GET', `/api/sessions/${sessionId}/messages`)).body.messages?.some((message) => message.role === 'assistant'), { timeoutMs: 10_000, intervalMs: 100 });
    const listed = await request('GET', '/api/sessions');
    const file = listed.body.sessions.find((item) => item.id === sessionId)?.sessionFile;
    assert.ok(file);
    const entries = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(entries.filter((entry) => entry.type === 'message' && entry.message?.role === 'user').length, 1);
    await writeFile(file, `${entries.filter((entry) => !(entry.type === 'message' && entry.message?.role === 'user')).map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    const replay = await send();
    assert.equal(replay.status, 400, JSON.stringify(replay.body));
    assert.match(replay.body.error, /首次发送尚未写入会话记录/);
    assert.equal(replay.body.sessionId, sessionId);
    assert.equal((await readdir(path.join(home, 'uploads', sessionId))).length, 1);
    console.log(JSON.stringify({ home, sessionId, mode, firstStatus: accepted.status, replayStatus: replay.status, durableUsersAfterFault: 0, frozenUploads: 1 }, null, 2));
  } else if (mode === 'corrupt') {
    const first = await send();
    assert.equal(first.status, 400, JSON.stringify(first.body));
    assert.match(first.body.error, /首次发送尚未写入会话记录/);
    const replay = await send();
    assert.equal(replay.status, 409, JSON.stringify(replay.body));
    assert.equal(replay.body.code, 'first_message_conflict');
    assert.equal(replay.body.sessionId, first.body.sessionId);
    const files = (await readdir(path.join(home, 'sessions'))).filter((name) => name.includes(first.body.sessionId));
    assert.equal(files.length, 1);
    const entries = (await readFile(path.join(home, 'sessions', files[0]), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const users = entries.filter((entry) => entry.type === 'message' && entry.message?.role === 'user');
    assert.equal(users.length, 1);
    assert.match(JSON.stringify(users[0].message.content), /fixture: another user intent/);
    assert.equal((await readdir(path.join(home, 'uploads', first.body.sessionId))).length, 1);
    console.log(JSON.stringify({ home, sessionId: first.body.sessionId, mode, firstStatus: first.status, replayStatus: replay.status, durableUsers: users.length, frozenUploads: 1 }, null, 2));
  } else {
  let firstStatus;
  let liveRetryStatus = null;
  let sessionId;
  if (mode === 'crash') {
    let disconnected = false;
    try { await send(); }
    catch { disconnected = true; }
    assert.equal(disconnected, true, 'first request should lose the connection when its isolated server is killed');
    firstStatus = 'connection_lost';
    markStopped();
  } else {
    const first = await send();
    assert.equal(first.status, 400, JSON.stringify(first.body));
    assert.match(first.body.error, /首次发送尚未写入会话记录/);
    sessionId = first.body.sessionId;
    firstStatus = first.status;
  }
  assert.equal((await readFile(path.join(home, 'first-user-write-injected'), 'utf8')).endsWith('.jsonl'), true);
  const uploadIds = await readdir(path.join(home, 'uploads'));
  assert.equal(uploadIds.length, 1);
  sessionId ??= uploadIds[0];
  assert.equal(sessionId, uploadIds[0]);
  const uploadDir = path.join(home, 'uploads', sessionId);
  const abandoned = await readdir(uploadDir);
  assert.equal(abandoned.length, 1);
  const sessionFiles = (await readdir(path.join(home, 'sessions'))).filter((name) => name.includes(sessionId));
  assert.equal(sessionFiles.length, 1);
  const before = (await readFile(path.join(home, 'sessions', sessionFiles[0]), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // Pi 1.x persists a system entry and may record the stream-fence error even
  // though the injected user append failed. The intent, not setup, must be absent.
  assert.equal(before.filter((entry) => entry.type === 'message' && entry.message?.role === 'user').length, 0);
  assert.equal(modelRequests, 0, 'an unpersisted first intent must not reach the provider');
  if (mode === 'drop') {
    const inFlight = await send();
    assert.equal(inFlight.status, 400, JSON.stringify(inFlight.body));
    assert.match(inFlight.body.error, /首次发送(仍在处理|尚未写入会话记录)/);
    liveRetryStatus = inFlight.status;
    assert.deepEqual(await readdir(uploadDir), abandoned);
    const pidState = JSON.parse(await readFile(path.join(home, 'run', 'server.pid'), 'utf8'));
    process.kill(pidState.pid, 'SIGKILL');
    markStopped();
    releaseModel = true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await start();
  const replay = await send();
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.sessionId, sessionId);
  await waitUntil(async () => (await request('GET', `/api/sessions/${sessionId}/messages`)).body.messages?.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('retry accepted')), { timeoutMs: 20_000, intervalMs: 100, message: 'retry must complete the real model turn, not only persist a user' });
  const finalReply = true;
  assert.ok(modelRequests > 0);
  const retained = await readdir(uploadDir);
  assert.equal(retained.length, 1);
  assert.notEqual(retained[0], abandoned[0]);
  const sessionList = await request('GET', '/api/sessions');
  const session = sessionList.body.sessions.find((item) => item.id === sessionId);
  assert.ok(session?.sessionFile);
  const entries = (await readFile(session.sessionFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const users = entries.filter((entry) => entry.type === 'message' && entry.message?.role === 'user');
  assert.equal(users.length, 1);
  console.log(JSON.stringify({ home, sessionId, mode, firstStatus, liveRetryStatus, replayStatus: replay.status, uploadsAfterFirst: abandoned.length, uploadsAfterReplay: retained.length, abandonedRemoved: true, durableUsers: users.length, modelRequests, finalReply, injectedCrash: true }, null, 2));
  }
} finally {
  await stop();
  await mock.close();
}
