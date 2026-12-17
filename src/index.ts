/** Network policies use @dsh-plugin/dsh-config-api handles; HTTP/SSE bridge and React form come from dsh-config-api. */
import { existsSync } from 'node:fs';
import z from '@deepseek-ai/schemastery';
import {
  ConfigStore,
  defaultConfigRoutePrefix,
  detectProfileDir,
  registerPluginConfigs,
  type ConfigHandle,
} from '@dsh-plugin/dsh-config-api/host';
import {
  createConfigTemplate,
  createConnectionTemplate,
  createLegacyConfigTemplate,
  POLICY_CONFIG_ID,
  CONNECTION_CONFIG_ID,
} from './config-template.js';
import { patchGlobal } from './patch.js';
import { createTransport, DEFAULT_PROXY_CONNECT_TIMEOUT_MS, DEFAULT_REQUEST_IDLE_TIMEOUT_MS } from './proxy/request.js';
import { installPiAiTimeout } from './pi-ai-timeout.js';
import { probeProxy } from './probe.js';
import { toProxy, loadConfig, configPath } from './legacy-config.js';
import { fetchWithRetry } from './retry.js';
import { installStreamRetry } from './stream-retry.js';
import { applyUserAgent, shouldRewriteUA, DEFAULT_UA, type FetchType } from './ua.js';

interface BrowserPeerLike {
  principal?: { kind?: string };
  signal?: AbortSignal;
}

interface WebServerService {
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    auth?: 'required' | 'anonymous' | 'deny';
    handler: (req: unknown, res: unknown, peer?: BrowserPeerLike) => void | Promise<void>;
  }): () => void;
}

interface ConnectionService {
  admit?(req: unknown): { peer: BrowserPeerLike } | { rejection: 401 | 403 };
  authorizeIndex?(req: unknown, res: unknown): boolean;
}

type Context = {
  root?: unknown;
  get?(name: string): unknown;
  inject?(names: string[], callback: (ctx: Context) => unknown): unknown;
  on?(event: string, listener: (...args: any[]) => any, options?: { global?: boolean }): (() => void) | undefined;
  effect(factory: () => void | (() => void), label?: string): unknown;
  logger: {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error?(message: string, ...args: unknown[]): void;
  };
};

// ── 公共纯函数 re-export（测试 / 复用）──
export { applyUserAgent, shouldRewriteUA, DEFAULT_UA } from './ua.js';
export {
  fetchWithRetry,
  isRetryableNetworkError,
  isReplayableBody,
  retryDelayMs,
  DEFAULT_RETRYABLE_STATUS,
  sleep,
  type FetchRetryOptions,
} from './retry.js';
export { isNoProxy, proxiedFetch } from './proxy-fetch.js';
export type { NetProxy } from './proxy-fetch.js';
export { probeProxy, type ProbeResult } from './probe.js';
export { POLICY_CONFIG_ID, CONNECTION_CONFIG_ID } from './config-template.js';

/** Cordis / npm 插件名（诊断用）。 */
export const name = '@dsh-plugin/dsh-network-settings';

/** 插件标识，亦用于读取旧版合并配置。 */
export const PLUGIN_ID = 'dsh-network-settings';

/** 代理协议支持列表（与 dsh-net-proxy 保持一致）。 */
export const PROXY_PROTOCOLS = ['http', 'socks5'] as const;

/** 默认 NO_PROXY（回环直连）。 */
export const DEFAULT_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];

/**
 * 「网络设置」插件配置 / settings schema。字段默认值在此，供 UI 渲染。
 */
export const Config = z.object({
  // ── UA 设置 ──
  /** UA 改写主开关：关闭时原样透传调用方的 User-Agent。 */
  uaEnabled: z.boolean().default(true),
  /** 应用到每条出站请求的 User-Agent 字符串。 */
  userAgent: z.string().default(DEFAULT_UA),
  // ── 网络代理 ──
  /** 代理总开关：关闭时直连（NO_PROXY 判定不生效）。 */
  proxyEnabled: z.boolean().default(false),
  /** 代理协议：http（HTTP CONNECT 隧道）/ socks5。 */
  proxyProtocol: z.string().default('http'),
  /** 代理地址。 */
  proxyHost: z.string().default('127.0.0.1'),
  /** 代理端口。 */
  proxyPort: z.number().default(7890),
  /** 代理用户名（可选）。 */
  proxyUsername: z.string().default(''),
  /** 代理密码（可选）。 */
  proxyPassword: z.string().default(''),
  /** NO_PROXY：命中则直连，默认排除本地回环。 */
  proxyNoProxy: z.array(z.string()).default(DEFAULT_NO_PROXY),
  /** 建立代理连接的超时（毫秒）。 */
  proxyTimeoutMs: z.number().min(1).max(3_600_000).default(DEFAULT_PROXY_CONNECT_TIMEOUT_MS),
  /** 等待响应头或下一段响应数据的空闲超时（毫秒）。 */
  requestIdleTimeoutMs: z.number().min(1).max(3_600_000).default(DEFAULT_REQUEST_IDLE_TIMEOUT_MS),
  // ── 请求重试 ──
  /** 控制本插件发起的自动重试。 */
  retryEnabled: z.boolean().default(true),
  /** 单次请求或模型步骤的重试次数上限，0 表示关闭本插件的重试。 */
  maxRetries: z.number().default(2),
});

/** 推断出的插件配置类型。 */
export type PluginConfig = typeof Config extends z<infer T> ? T : never;
/** 代理连接信息保存在本机配置档。 */
export type ProxyConnectionConfig = Pick<PluginConfig,
  'proxyEnabled' | 'proxyProtocol' | 'proxyHost' | 'proxyPort' | 'proxyUsername' | 'proxyPassword'>;
/** 可随整合包移植的网络策略。 */
export type NetworkPolicyConfig = Pick<PluginConfig,
  'uaEnabled' | 'userAgent' | 'proxyNoProxy' | 'proxyTimeoutMs' | 'requestIdleTimeoutMs' | 'retryEnabled' | 'maxRetries'>;

function configuredRetries(config: NetworkPolicyConfig): number {
  return config.retryEnabled === true ? Math.max(0, Math.floor(config.maxRetries || 0)) : 0;
}

/** 把 fetch input 归一化成字符串 URL（供 NO_PROXY 判定等使用）。 */
export function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof input === 'object' && input !== null) {
    const url = (input as { url?: unknown }).url;
    if (typeof url === 'string') return url;
  }
  return String(input);
}

/**
 * 迁移：读取旧 dsh-net-proxy 的 `net-proxy.json`，把其中的代理字段并入 base。
 * 旧文件提供初始默认值。已保存的配置档设置优先。
 */
export function legacyProxyMerge(entry: PluginConfig): PluginConfig {
  try {
    // 只有旧配置文件真实存在时才迁移（loadConfig 缺文件会返回默认值，
    // 不能把默认值当作已保存配置覆盖 entry）。
    if (!existsSync(configPath())) return entry;
    const legacy = loadConfig(configPath());
    if (legacy === null || typeof legacy !== 'object') return entry;
    const record = legacy as Record<string, unknown>;
    return {
      ...entry,
      proxyEnabled: record.enabled === true ? true : entry.proxyEnabled,
      proxyProtocol: typeof record.protocol === 'string' && record.protocol ? record.protocol : entry.proxyProtocol,
      proxyHost: typeof record.host === 'string' && record.host ? record.host : entry.proxyHost,
      proxyPort: record.port != null && Number.isFinite(Number(record.port)) ? Number(record.port) : entry.proxyPort,
      proxyUsername: typeof record.username === 'string' ? record.username : entry.proxyUsername,
      proxyPassword: typeof record.password === 'string' ? record.password : entry.proxyPassword,
      proxyNoProxy: Array.isArray(record.noProxy) ? (record.noProxy as string[]) : entry.proxyNoProxy,
    };
  } catch {
    return entry;
  }
}

/**
 * cordis 服务依赖：无硬性启动依赖；HTTP 探测接口在 `webServer` 可用时按需挂载。
 */
export const inject = [] as const;

/** 插件入口。 */
export async function apply(ctx: Context, injected: PluginConfig): Promise<void> {
  const base = legacyProxyMerge(Config(injected));
  const handles = await registerPluginConfigs(
    ctx,
    [createConfigTemplate(base), createConnectionTemplate(base)],
    { prefix: defaultConfigRoutePrefix(PLUGIN_ID), moduleUrl: import.meta.url },
  );
  const config = handles.get(POLICY_CONFIG_ID) as ConfigHandle<NetworkPolicyConfig>;
  const connection = handles.get(CONNECTION_CONFIG_ID) as ConfigHandle<ProxyConnectionConfig>;

  if (config.get().revision === 0 || connection.get().revision === 0) {
    const legacyStore = new ConfigStore(detectProfileDir(ctx, { moduleUrl: import.meta.url }));
    try {
      const legacy = await legacyStore.register<PluginConfig>(ctx, createLegacyConfigTemplate(PLUGIN_ID, base));
      const previous = legacy.get();
      legacy.dispose();

      if (previous.revision > 0) {
        const { proxyEnabled, proxyProtocol, proxyHost, proxyPort, proxyUsername, proxyPassword, ...policy } = previous.value;
        if (connection.get().revision === 0) {
          await connection.update({ proxyEnabled, proxyProtocol, proxyHost, proxyPort, proxyUsername, proxyPassword }, 0);
        }
        if (config.get().revision === 0) {
          await config.update(policy, 0);
        }
      }
    } finally {
      legacyStore.dispose();
    }
  }
  const current = (): PluginConfig => ({ ...config.get().value, ...connection.get().value });

  installPiAiTimeout(ctx, config);
  installStreamRetry(ctx, () => configuredRetries(config.get().value));

  if (typeof fetch !== 'function') {
    ctx.logger.warn('[dsh-network-settings] globalThis.fetch 不可用；网络设置失效');
    return;
  }

  ctx.effect(() => {
    let policyRevision = -1;
    let connectionRevision = -1;
    let transport: ReturnType<typeof createTransport> | undefined;
    const invalidateTransport = () => {
      transport?.retire();
      transport = undefined;
    };
    const unwatchPolicy = config.watch(invalidateTransport);
    const unwatchConnection = connection.watch(invalidateTransport);
    const handle = patchGlobal<FetchType>('fetch', original => (input, init) => {
      const snapshot = config.get();
      const proxySnapshot = connection.get();
      const cfg = snapshot.value;
      const proxyConfig = proxySnapshot.value;
      if (!transport || policyRevision !== snapshot.revision || connectionRevision !== proxySnapshot.revision) {
        transport?.retire();
        const proxy = proxyConfig.proxyEnabled ? {
          ...toProxy({
            protocol: proxyConfig.proxyProtocol,
            host: proxyConfig.proxyHost,
            port: proxyConfig.proxyPort,
            username: proxyConfig.proxyUsername,
            password: proxyConfig.proxyPassword,
            noProxy: cfg.proxyNoProxy,
          }),
          connectTimeout: cfg.proxyTimeoutMs,
        } : undefined;
        transport = createTransport(original, cfg.requestIdleTimeoutMs, proxy, error => {
          ctx.logger.warn('[dsh-network-settings] 释放代理连接池失败', error);
        });
        policyRevision = snapshot.revision;
        connectionRevision = proxySnapshot.revision;
      }
      const requestInit = shouldRewriteUA(cfg) ? applyUserAgent(init, cfg.userAgent.trim(), input) : init;
      const maxRetries = configuredRetries(cfg);
      return transport.run(send => fetchWithRetry(input, requestInit, send, {
        maxRetries,
        onRetry: (attempt, info) => {
          const reason = info.status !== undefined ? `HTTP ${info.status}` : String((info.error as Error | undefined)?.message ?? info.error);
          ctx.logger.info(`[dsh-network-settings] 自动重试 ${attempt}/${maxRetries}（${reason}），${info.delayMs}ms 后重发`);
        },
      }));
    });
    return () => {
      handle.dispose();
      unwatchPolicy();
      unwatchConnection();
      invalidateTransport();
    };
  }, 'dsh-network-settings: fetch network stack');

  // Diagnostics use the saved configuration; config writes belong to @dsh-plugin/dsh-config-api.
  const mountProbe = (scope: Context) => {
    const webServer = scope.get?.('webServer') as WebServerService | undefined;
    if (typeof webServer?.register !== 'function') return;
    const off = webServer.register({
      kind: 'exact',
      path: '/_dsh/dsh-network-settings/probe',
      auth: 'required',
      handler: (req: any, res: any, peer?: BrowserPeerLike) => {
        let resolvedPeer = peer;
        if (resolvedPeer === undefined) {
          const conn = scope.get?.('connection') as ConnectionService | undefined;
          if (typeof conn?.admit === 'function') {
            const admission = conn.admit(req);
            if ('rejection' in admission) { res.writeHead(admission.rejection); res.end(); return; }
            resolvedPeer = admission.peer;
          } else if (typeof conn?.authorizeIndex === 'function') {
            if (!conn.authorizeIndex(req, res)) return;
            resolvedPeer = { principal: { kind: 'owner' } };
          } else {
            res.writeHead(503); res.end(); return;
          }
        }
        if (resolvedPeer?.signal?.aborted) { res.writeHead(401); res.end(); return; }
        if (resolvedPeer?.principal?.kind !== undefined && resolvedPeer.principal.kind !== 'owner') {
          res.writeHead(403); res.end(); return;
        }
        const origin = req.headers?.origin;
        if (req.headers?.['sec-fetch-site'] === 'cross-site' || (origin && new URL(origin).host !== req.headers.host)) {
          res.writeHead(403); res.end(); return;
        }
        probeRoute(req, res, current);
      },
    });
    scope.effect(() => off, 'dsh-network-settings: probe route');
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], mountProbe);
  } else {
    mountProbe(ctx);
  }

  const cfg = current();
  ctx.logger.info(
    `[dsh-network-settings] 已加载（UA=${cfg.uaEnabled === true}, proxy=${cfg.proxyEnabled === true} ` +
    `${cfg.proxyEnabled === true ? `${cfg.proxyProtocol}://${cfg.proxyHost}:${cfg.proxyPort}` : ''}, ` +
    `retry=${configuredRetries(cfg)}）`,
  );
}

/**
 * 同源探测路由 handler（GET 探活 / POST 携带可选 proxy 覆盖执行连通探测）。
 * 探测只测不改：不会写入任何配置。
 */
export function probeRoute(
  req: {
    method?: string;
    on(event: 'data' | 'end', cb: (chunk?: string) => void): unknown;
  },
  res: {
    writeHead(code: number, headers?: Record<string, string>): unknown;
    end(body?: string): unknown;
  },
  getConfig: () => PluginConfig,
): void {
  const send = (code: number, obj: unknown): void => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'GET') {
    send(200, { ok: true });
    return;
  }
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk ?? '';
    });
    req.on('end', () => {
      let payload: Record<string, unknown> | null = null;
      try {
        payload = JSON.parse(body || '{}') as Record<string, unknown>;
      } catch {
        send(400, { ok: false, error: 'invalid json' });
        return;
      }
      const cfg = getConfig();
      const p = (payload && typeof payload.proxy === 'object' && payload.proxy !== null
        ? (payload.proxy as Record<string, unknown>)
        : {});
      const proxy = {
        ...toProxy({
          protocol: typeof p.protocol === 'string' && p.protocol ? p.protocol : cfg.proxyProtocol,
          host: typeof p.host === 'string' && p.host ? p.host : cfg.proxyHost,
          port: p.port != null && Number.isFinite(Number(p.port)) ? Number(p.port) : cfg.proxyPort,
          username: typeof p.username === 'string' ? p.username : cfg.proxyUsername,
          password: typeof p.password === 'string' ? p.password : cfg.proxyPassword,
          noProxy: cfg.proxyNoProxy,
        }),
        timeout: cfg.requestIdleTimeoutMs,
        connectTimeout: cfg.proxyTimeoutMs,
      };
      Promise.resolve(probeProxy(proxy)).then(
        (result) => send(200, result),
        (error: unknown) => send(200, { ok: false, error: String((error as Error | undefined)?.message ?? error) }),
      );
    });
    return;
  }
  send(405, { ok: false, error: 'method not allowed' });
}
