import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { apply, Config } from '../lib/index.js';

const policyId = 'dsh-network-settings-policy';
const connectionId = 'dsh-network-settings-connection';
const configPrefix = '/api/dsh-config/dsh-network-settings';

async function callBridge(
  handler: (req: any, res: any, peer?: any) => Promise<void> | void,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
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
  return { status, body: JSON.parse(raw) };
}

test('迁移旧网络设置后，分别保存策略与代理凭据并保留重载前的修改', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'network-config-v2-'));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ dsh: { profile: {} } }));
  const configFile = (id: string) => join(directory, 'config', id, 'config.json');
  const legacyId = 'dsh-network-settings';
  const legacy = JSON.stringify({
    formatVersion: 1,
    revision: 1,
    value: {
      userAgent: 'migrated-test',
      proxyTimeoutMs: 60000,
      proxyUsername: 'legacy-user',
      proxyPassword: 'legacy-secret',
    },
  });
  await mkdir(join(directory, 'config', legacyId), { recursive: true });
  await writeFile(configFile(legacyId), legacy);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  const releases: (() => void)[] = [];
  const unload = () => {
    for (const off of releases.splice(0).reverse()) {
      off();
    }
  };
  const routes = new Map<string, { path: string; handler: any }>();
  const webServer = {
    register(route: { path: string; handler: any }) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => new Response(new Headers(init?.headers).get('user-agent'));
  const native = globalThis.fetch;
  const ctx: any = {
    baseUrl: pathToFileURL(join(directory, 'package.json')).href,
    effect(fn: () => (() => void) | void) { const off = fn(); if (off) releases.push(off); },
    get: (name: string) => name === 'webServer' ? webServer : undefined,
    inject: (_names: string[], cb: (scope: any) => void) => cb(ctx),
    logger: { info() {}, warn() {}, error() {} },
  };
  try {
    await apply(ctx, Config({ userAgent: 'initial-test', retryEnabled: false }));
    assert.equal(await (await fetch('http://example.invalid')).text(), 'migrated-test');
    const bridge = routes.get(configPrefix);
    assert.ok(bridge, 'config bridge route should be registered');
    assert(!routes.has('/_dsh/dsh-network-settings/settings'));

    const listRes = await callBridge(bridge.handler, 'GET', configPrefix);
    const views = listRes.body.value as any[];
    assert.deepEqual(views.map(view => view.template.id).sort(), [connectionId, policyId]);
    const policy = views.find(v => v.template.id === policyId)!;
    const connection = views.find(v => v.template.id === connectionId)!;
    assert.equal(policy.template.packageName, '@dsh-plugin/dsh-network-settings');
    assert.equal(connection.template.packageName, policy.template.packageName);
    assert.equal(policy.value.requestIdleTimeoutMs, 240000);
    assert.equal(policy.value.proxyTimeoutMs, 60000);
    assert.equal(connection.value.proxyUsername, 'legacy-user');
    assert(!JSON.stringify(connection).includes('legacy-secret'));
    const migrated = JSON.parse(await readFile(configFile(connectionId), 'utf8'));
    assert.equal(migrated.value.proxyPassword, 'legacy-secret');

    await callBridge(bridge.handler, 'POST', `${configPrefix}/${policyId}`, {
      value: { ...policy.value, userAgent: 'updated-test' },
      expectedRevision: policy.revision,
    });
    await callBridge(bridge.handler, 'POST', `${configPrefix}/${connectionId}`, {
      value: { ...connection.value, proxyPassword: 'updated-secret' },
      expectedRevision: connection.revision,
    });
    assert.equal(await (await fetch('http://example.invalid')).text(), 'updated-test');
    const updatedConn = (await callBridge(bridge.handler, 'GET', `${configPrefix}/${connectionId}`)).body.value;
    assert(!JSON.stringify(updatedConn).includes('updated-secret'));
    const savedPolicy = JSON.parse(await readFile(configFile(policyId), 'utf8'));
    assert.equal(savedPolicy.value.userAgent, 'updated-test');
    assert(!Object.hasOwn(savedPolicy.value, 'proxyUsername'));
    assert(!Object.hasOwn(savedPolicy.value, 'proxyPassword'));
    const savedConnection = JSON.parse(await readFile(configFile(connectionId), 'utf8'));
    assert.equal(savedConnection.value.proxyPassword, 'updated-secret');
    assert(!Object.hasOwn(savedConnection.value, 'userAgent'));

    const captured = globalThis.fetch;
    const foreign = (...args: Parameters<typeof fetch>) => captured(...args);
    globalThis.fetch = foreign;
    unload();
    assert.equal(globalThis.fetch, foreign);
    assert.equal(await (await fetch('http://example.invalid')).text(), '');
    assert.equal(routes.size, 0);
    assert.notEqual(native, captured);

    await mkdir(join(directory, 'config', legacyId), { recursive: true });
    await writeFile(configFile(legacyId), legacy);
    globalThis.fetch = native;
    await apply(ctx, Config({ userAgent: 'different-default', retryEnabled: false }));
    assert.equal(await (await fetch('http://example.invalid')).text(), 'updated-test');
    const reloadedViews = (await callBridge(routes.get(configPrefix)!.handler, 'GET', configPrefix)).body.value as any[];
    assert.equal(reloadedViews.find(v => v.template.id === policyId)!.revision, savedPolicy.revision);
    assert.equal(reloadedViews.find(v => v.template.id === connectionId)!.revision, savedConnection.revision);
    assert.equal(JSON.parse(await readFile(configFile(connectionId), 'utf8')).value.proxyPassword, 'updated-secret');
  } finally {
    unload();
    globalThis.fetch = original;
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  }
});
