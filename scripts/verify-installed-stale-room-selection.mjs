import assert from 'node:assert/strict';
import { createInstalledHarness } from './lib/installed-harness.mjs';

const { cli, home, base, request, start, stop } = await createInstalledHarness({
  prefix: 'puddingteams-stale-room-selection-',
  usage: 'node scripts/verify-installed-stale-room-selection.mjs /absolute/path/to/puddingteams',
  pathOverride: '/opt/homebrew/bin:/usr/bin:/bin',
});
try {
  await start();
  const staleWorker = await request('POST', '/api/rooms', { type: 'direct', members: ['missing-fixture-worker'] });
  assert.equal(staleWorker.status, 400);
  assert.equal(staleWorker.body.code, 'worker_unavailable');
  const staleWorkspace = await request('POST', '/api/rooms', { type: 'direct', members: ['missing-fixture-worker'], workspaceId: 'missing-fixture-workspace' });
  assert.equal(staleWorkspace.status, 400);
  assert.equal(staleWorkspace.body.code, 'workspace_unavailable');
  const rooms = await request('GET', '/api/rooms');
  assert.equal(rooms.status, 200);
  assert.equal(rooms.body.rooms.filter((room) => room.type !== 'solo').length, 0);
  const page = await fetch(base + '/chats');
  assert.equal(page.status, 200);
  console.log(JSON.stringify({ home, cli, staleWorker: staleWorker.body.code, staleWorkspace: staleWorkspace.body.code, nonSoloRooms: 0, chatsPage: page.status }, null, 2));
} finally {
  await stop();
}
