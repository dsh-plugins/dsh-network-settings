import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import { createServer as createTcpServer, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { MockAgent } from 'undici';
import { apply, Config, CONNECTION_CONFIG_ID, POLICY_CONFIG_ID, proxiedFetch, type PluginConfig } from '../lib/index.js';

const BRIDGE_PREFIX = '/api/dsh-config/dsh-network-settings';
const CONNECTION_KEYS = new Set(['proxyEnabled', 'proxyProtocol', 'proxyHost', 'proxyPort', 'proxyUsername', 'proxyPassword']);

async function callConfigBridge(
  handler: (req: any, res: any, peer?: any) => Promise<void> | void,
  method: string,
  url: string,
  body?: unknown,
): Promise<any> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const headers: Record<string, string> = { host: 'localhost:1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const req = {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield payload;
    },
  };
  let status = 200;
  let raw = '';
  const listeners = new Map<string, Array<() => void>>();
  const res: any = {
    destroyed: false,
    writableEnded: false,
    set statusCode(code: number) { status = code; },
    get statusCode() { return status; },
    setHeader() {},
    writeHead(code: number) { status = code; return res; },
    on(event: string, cb: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return res;
    },
    removeListener() { return res; },
    end(chunk?: string) {
      if (chunk !== undefined) raw += chunk;
      res.writableEnded = true;
      for (const cb of listeners.get('close') ?? []) cb();
    },
  };
  await handler(req, res, { principal: { kind: 'owner' } });
  const parsed = JSON.parse(raw);
  if (status >= 400 || !parsed.ok) {
    throw new Error(`config bridge failed (${status}): ${raw}`);
  }
  return parsed.value;
}

async function mountPlugin(t: TestContext, initial: PluginConfig) {
  const original = globalThis.fetch;
  const previousHome = process.env.DSH_HOME;
  const dir = await mkdtemp(join(tmpdir(), 'network-policy-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: {} } }));
  process.env.DSH_HOME = dir;
  const cleanups: (() => void)[] = [];
  let bridgeHandler: any;
  const webServer = {
    register(route: { path: string; handler: any }) {
      if (route.path === BRIDGE_PREFIX) bridgeHandler = route.handler;
      return () => { if (bridgeHandler === route.handler) bridgeHandler = undefined; };
    },
  };
  t.after(async () => {
    for (const off of cleanups.reverse()) off();
    globalThis.fetch = original;
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  const ctx: any = {
    baseUrl: pathToFileURL(join(dir, 'package.json')).href,
    effect(fn: () => (() => void) | void) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    get: (name: string) => name === 'webServer' ? webServer : undefined,
    inject: (_names: string[], cb: (scope: any) => void) => cb(ctx),
    logger: { info() {}, warn() {}, error() {} },
  };
  await apply(ctx, initial);
  return async (patch: Partial<PluginConfig>) => {
    const connPatch: Record<string, unknown> = {};
    const policyPatch: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (CONNECTION_KEYS.has(key)) connPatch[key] = val;
      else policyPatch[key] = val;
    }
    const views = (await callConfigBridge(bridgeHandler, 'GET', BRIDGE_PREFIX)) as any[];
    if (Object.keys(policyPatch).length > 0) {
      const view = views.find(v => v.template.id === POLICY_CONFIG_ID);
      await callConfigBridge(bridgeHandler, 'POST', `${BRIDGE_PREFIX}/${POLICY_CONFIG_ID}`, {
        value: { ...view.value, ...policyPatch },
        expectedRevision: view.revision,
      });
    }
    if (Object.keys(connPatch).length > 0) {
      const view = views.find(v => v.template.id === CONNECTION_CONFIG_ID);
      await callConfigBridge(bridgeHandler, 'POST', `${BRIDGE_PREFIX}/${CONNECTION_CONFIG_ID}`, {
        value: { ...view.value, ...connPatch },
        expectedRevision: view.revision,
      });
    }
  };
}

async function listen(t: TestContext, server: Server | ReturnType<typeof createTcpServer> | Http2SecureServer): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    for (const socket of sockets) {
      socket.destroy();
    }
  }));
  return (server.address() as { port: number }).port;
}

test('全局 fetch 保留 Request 鉴权，代理重定向重新匹配直连规则', { timeout: 10000 }, async t => {
  const configure = await mountPlugin(t, Config({ userAgent: 'network-test', retryEnabled: false }));

  let redirectedAuth: string | undefined;
  const targetPort = await listen(t, createServer(async (req, res) => {
    if (req.url === '/redirected') {
      redirectedAuth = req.headers.authorization;
      res.end('direct');
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    res.statusCode = req.headers.authorization === 'Bearer example' ? 200 : 401;
    res.end(JSON.stringify({ method: req.method, body, ua: req.headers['user-agent'] }));
  }));
  const target = `http://127.0.0.1:${targetPort}`;
  const request = () => new Request(target, {
    method: 'POST',
    headers: { authorization: 'Bearer example' },
    body: 'payload',
  });
  const direct = await fetch(request());
  assert.equal(direct.status, 200);
  assert.deepEqual(await direct.json(), { method: 'POST', body: 'payload', ua: 'network-test' });
  const override = await fetch(request(), { headers: { 'x-test': 'example' } });
  assert.equal(override.status, 401);
  await override.body?.cancel();

  const proxyPaths: string[] = [];
  const proxyPort = await listen(t, createServer(async (req, res) => {
    proxyPaths.push(req.url!);
    if (req.url?.endsWith('/redirect')) {
      res.writeHead(302, { location: target + '/redirected' }).end();
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    res.statusCode = req.headers.authorization === 'Bearer example' ? 200 : 401;
    res.end(JSON.stringify({ method: req.method, body, ua: req.headers['user-agent'] }));
  }));
  await configure({ proxyEnabled: true, proxyHost: '127.0.0.1', proxyPort, proxyNoProxy: [] });
  const proxied = await fetch(request());
  assert.equal(proxied.status, 200);
  assert.deepEqual(await proxied.json(), { method: 'POST', body: 'payload', ua: 'network-test' });
  assert.deepEqual(proxyPaths, [target + '/']);

  const remote = 'http://example.invalid/redirect';
  await configure({ proxyNoProxy: [`127.0.0.1:${targetPort}`] });
  const redirected = await fetch(remote, { headers: { authorization: 'Bearer example' } });
  assert.equal(await redirected.text(), 'direct');
  assert.equal(redirectedAuth, undefined);
  assert.deepEqual(proxyPaths, [target + '/', remote]);
  assert.equal(await (await fetch(new Request(remote))).text(), 'direct');
  const manual = await fetch(remote, { redirect: 'manual' });
  assert.equal(manual.status, 302);
  await manual.body?.cancel();

  const dispatcher = new MockAgent();
  dispatcher.disableNetConnect();
  t.after(() => dispatcher.close());
  dispatcher.get('http://example.invalid').intercept({ path: '/caller' }).reply(200, 'caller dispatcher');
  dispatcher.get('http://example.invalid').intercept({ path: '/request' }).reply(200, 'request dispatcher');
  const callerInit = { dispatcher };
  assert.equal(await (await fetch('http://example.invalid/caller', callerInit)).text(), 'caller dispatcher');
  assert.equal(await (await fetch(new Request('http://example.invalid/request', callerInit))).text(), 'request dispatcher');
});

test('代理和直连分别限制首包和流式空闲时间，持续输出不受总时长限制', { timeout: 20000 }, async t => {
  const firstAttempts = new Map<string, number>();
  const streamAttempts = new Map<string, number>();
  const port = await listen(t, createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://example.invalid').pathname;
    if (path.startsWith('/first')) {
      const count = (firstAttempts.get(path) ?? 0) + 1;
      firstAttempts.set(path, count);
      if (count === 2) {
        res.end('retried');
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('start');
    if (path.startsWith('/stall')) {
      streamAttempts.set(path, (streamAttempts.get(path) ?? 0) + 1);
      return;
    }
    let remaining = 16;
    const interval = setInterval(() => {
      res.write('.');
      if (--remaining === 0) {
        clearInterval(interval);
        res.end('end');
      }
    }, 100);
    res.on('close', () => clearInterval(interval));
  }));

  const configure = await mountPlugin(t, Config({
    retryEnabled: true, maxRetries: 1, requestIdleTimeoutMs: 240, proxyEnabled: false,
    proxyPort: port, proxyNoProxy: [],
  }));

  for (const mode of ['direct', 'proxy']) {
    const proxyEnabled = mode === 'proxy';
    if (proxyEnabled) await configure({ proxyEnabled: true });
    const base = proxyEnabled ? 'http://example.invalid' : `http://127.0.0.1:${port}`;
    assert.equal(await (await fetch(base + '/first-' + mode)).text(), 'retried');
    assert.equal(firstAttempts.get('/first-' + mode), 2);
    const stalled = await fetch(base + '/stall-' + mode);
    await assert.rejects(stalled.text(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'UND_ERR_BODY_TIMEOUT');
    assert.equal(streamAttempts.get('/stall-' + mode), 1);
    assert.equal(await (await fetch(base + '/active')).text(), 'start' + '.'.repeat(16) + 'end');
  }
});

test('SOCKS5 对 HTTP 目标先协商隧道，完整读取可变长度握手响应', { timeout: 8000 }, async t => {
  const targetPort = await listen(t, createServer((req, res) => res.end(req.headers.authorization)));
  let target = '';
  const proxyPort = await listen(t, createTcpServer(socket => {
    socket.once('data', greeting => {
      assert.deepEqual(greeting, Buffer.from([5, 1, 0]));
      socket.write(Buffer.from([5, 0]));
      socket.once('data', request => {
        assert.equal(request[3], 3);
        const length = request[4];
        target = request.subarray(5, 5 + length).toString();
        const upstream = connect({ host: '127.0.0.1', port: request.readUInt16BE(5 + length) });
        upstream.once('connect', () => {
          socket.write(Buffer.from([5, 0, 0, 3, 3, 102, 111, 111, 0, 0]));
          socket.pipe(upstream).pipe(socket);
        });
        socket.once('close', () => upstream.destroy());
        upstream.once('error', error => socket.destroy(error));
      });
    });
  }));
  const response = await proxiedFetch(
    new Request(`http://example.invalid:${targetPort}/`, { headers: { authorization: 'Bearer example' } }),
    {},
    { protocol: 'socks5', host: '127.0.0.1', port: proxyPort, noProxy: [], timeout: 1000, connectTimeout: 1000 },
    fetch,
  );
  assert.equal(await response.text(), 'Bearer example');
  assert.equal(target, 'example.invalid');
});

test('取消 SOCKS5 请求时释放尚未建立的隧道', { timeout: 5000 }, async t => {
  const server = createTcpServer();
  const port = await listen(t, server);
  const connected = once(server, 'connection');
  const controller = new AbortController();
  const request = proxiedFetch('http://example.invalid', { signal: controller.signal }, {
    protocol: 'socks5', host: '127.0.0.1', port, connectTimeout: 60000,
  }, fetch);
  const [socket] = await connected as [Socket];
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(2000) });
  socket.resume();
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await closed;
});

test('HTTPS CONNECT 保留 HTTP/2、鉴权与空闲超时', { timeout: 10000 }, async t => {
  const candidates = ['openssl'];
  if (process.platform === 'win32' && process.env.ProgramFiles) {
    candidates.push(join(process.env.ProgramFiles, 'Git/usr/bin/openssl.exe'));
  }
  const openssl = candidates.find(command => spawnSync(command, ['version']).status === 0);
  if (!openssl) {
    t.skip('需要 OpenSSL 生成临时 TLS 证书');
    return;
  }
  const folder = await mkdtemp(join(tmpdir(), 'network-connect-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const keyPath = join(folder, 'key.pem');
  const certPath = join(folder, 'cert.pem');
  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' });
  const key = await readFile(keyPath);
  const cert = await readFile(certPath, 'utf8');
  const originalCAs = getCACertificates('default');
  setDefaultCACertificates([...originalCAs, cert]);
  t.after(() => setDefaultCACertificates(originalCAs));

  const upstream = createSecureServer({ key, cert });
  upstream.on('stream', (stream, headers) => {
    assert.equal(headers['proxy-authorization'], undefined);
    if (headers[':path'] === '/headers') {
      return;
    }
    stream.respond({ ':status': 200 });
    if (headers[':path'] === '/body') {
      stream.write('start');
    } else {
      stream.end(String(headers.authorization));
    }
  });
  const upstreamPort = await listen(t, upstream);
  const proxy = createServer();
  const authorization: unknown[] = [];
  proxy.on('connect', (req, socket, head) => {
    authorization.push(req.headers['proxy-authorization']);
    const target = connect({ port: upstreamPort, host: '127.0.0.1' });
    target.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      target.write(head);
      socket.pipe(target).pipe(socket);
    });
    socket.once('close', () => target.destroy());
    target.once('error', () => socket.destroy());
  });
  const port = await listen(t, proxy);
  const cfg: NetProxy = { protocol: 'http', host: '127.0.0.1', port, username: 'example', password: 'example', timeout: 250 };
  const url = `https://127.0.0.1:${upstreamPort}`;
  const result = await proxiedFetch(url, { headers: { authorization: 'Bearer example' } }, cfg, fetch);
  assert.equal(await result.text(), 'Bearer example');
  await assert.rejects(proxiedFetch(url + '/headers', {}, cfg, fetch), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'UND_ERR_HEADERS_TIMEOUT');
  const stalled = await proxiedFetch(url + '/body', {}, cfg, fetch);
  await assert.rejects(stalled.text(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'UND_ERR_BODY_TIMEOUT');
  assert.deepEqual(authorization, Array(3).fill('Basic ' + Buffer.from('example:example').toString('base64')));
});
