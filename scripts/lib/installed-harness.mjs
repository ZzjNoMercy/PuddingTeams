import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const execFileAsync = promisify(execFile);

export function parseInstalledArgs(usage, { modes, defaultMode } = {}) {
  const cli = process.argv[2];
  const mode = modes ? (process.argv[3] ?? defaultMode) : process.argv[3];
  if (!cli || !path.isAbsolute(cli) || (modes && !modes.includes(mode))) {
    throw new Error(`Usage: ${usage}`);
  }
  return { cli, mode };
}

export async function listenServer(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

export async function closeServer(server, sockets) {
  if (sockets) for (const socket of sockets) socket.destroy();
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
}

export async function startMockServer(handler) {
  const sockets = new Set();
  const server = createHttpServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const port = await listenServer(server);
  return { server, port, close: () => closeServer(server, sockets) };
}

export async function reservePort() {
  const server = createTcpServer();
  const port = await listenServer(server);
  await closeServer(server);
  return port;
}

export async function createInstalledEnv(prefix, {
  agentDirName = 'agent-dir',
  offline = true,
  pathOverride,
  extraEnv = {},
  baseEnv,
} = {}) {
  const tmpRoot = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir();
  const home = await mkdtemp(path.join(tmpRoot, prefix));
  const env = baseEnv
    ? { ...baseEnv, PUDDINGTEAMS_HOME: home, PI_CODING_AGENT_DIR: path.join(home, agentDirName), ...extraEnv }
    : {
        ...process.env,
        ...(pathOverride ? { PATH: pathOverride } : {}),
        HOME: home,
        PUDDINGTEAMS_HOME: home,
        PI_CODING_AGENT_DIR: path.join(home, agentDirName),
        ...(offline ? { PI_OFFLINE: '1' } : {}),
        ...extraEnv,
      };
  return { home, env };
}

export function createInstalledClient(base, {
  timeoutMs = 15_000,
  idempotency = 'none',
  alwaysJsonContentType = false,
} = {}) {
  const request = async (method, route, body, extra) => {
    const headers = {};
    if (alwaysJsonContentType || body !== undefined) headers['content-type'] = 'application/json';
    if (typeof extra === 'string') {
      headers['idempotency-key'] = extra;
    } else if (
      typeof idempotency === 'function'
        ? idempotency(method, route, body)
        : idempotency === 'always' || (idempotency === 'messages' && route.endsWith('/messages'))
    ) {
      headers['idempotency-key'] = randomUUID();
    }
    if (extra && typeof extra === 'object') Object.assign(headers, extra);
    const response = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };

  const ok = async (method, route, body, extra) => {
    const result = await request(method, route, body, extra);
    assert.equal(result.status, 200, `${method} ${route}: ${JSON.stringify(result.body)}`);
    return result.body;
  };

  return { request, ok };
}

export async function waitUntil(fn, { timeoutMs = 20_000, intervalMs = 50, message = 'fixture wait timed out' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
}

export async function waitForBrowserHold(timeoutMs = 15 * 60_000) {
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

export async function createInstalledHarness(options) {
  const { cli, mode } = parseInstalledArgs(options.usage, { modes: options.modes, defaultMode: options.defaultMode });
  const { home, env } = await createInstalledEnv(options.prefix, options);
  const port = await reservePort();
  const base = `http://127.0.0.1:${port}`;
  const { request, ok } = createInstalledClient(base, options);
  let started = false;
  const runCli = (args, runOpts = {}) => execFileAsync(cli, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env,
    timeout: 30_000,
    ...runOpts,
  });
  const start = async (extraEnv) => {
    const result = await runCli(['start', '--port', String(port)], {
      ...(extraEnv ? { env: { ...env, ...extraEnv } } : {}),
      timeout: options.startTimeoutMs ?? 30_000,
    });
    started = true;
    return result;
  };
  const stop = async () => {
    if (!started) return;
    started = false;
    await runCli(['stop'], { timeout: options.stopTimeoutMs ?? 20_000 }).catch(() => undefined);
  };
  const markStopped = () => { started = false; };
  return { cli, mode, home, env, port, base, request, ok, runCli, start, stop, markStopped };
}
