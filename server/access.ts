import type { Bindings } from './config';
import type { AccessPolicy } from '../shared/types';
import { ServiceError } from './errors';

type GenerationKind = 'article' | 'summary';
const encoder = new TextEncoder();

function limit(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 100000) {
    throw new ServiceError('演示额度配置无效，请联系部署者。', 503);
  }
  return Number(value);
}

export function accessPolicy(env: Bindings): AccessPolicy {
  if (env.GENERATION_ENABLED !== undefined && !['true', 'false'].includes(env.GENERATION_ENABLED)) {
    throw new ServiceError('生成开关配置无效，请联系部署者。', 503);
  }
  return {
    configured: Boolean(env.DEMO_PASSWORD && env.DEMO_PASSWORD.length >= 12 && env.DEMO_PASSWORD.length <= 1024),
    generationEnabled: env.GENERATION_ENABLED !== 'false',
    limits: {
      articlePerMinute: limit(env.ARTICLE_RATE_LIMIT, 2), summaryPerMinute: limit(env.SUMMARY_RATE_LIMIT, 10),
      articlesPerDay: limit(env.DAILY_ARTICLE_LIMIT, 20), summariesPerDay: limit(env.DAILY_SUMMARY_LIMIT, 100),
    },
  };
}

function configuredPassword(env: Bindings): string {
  if (!accessPolicy(env).configured) throw new ServiceError('演示口令尚未配置，当前仅开放阅读。', 503);
  return env.DEMO_PASSWORD!;
}

function checkTransport(request: Request): void {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new ServiceError('请输入 HTTPS 地址后使用演示口令。', 403);
  }
}

async function equalPassword(input: string, expected: string): Promise<boolean> {
  const hashes = await Promise.all([input, expected].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))));
  const [one, two] = hashes.map(hash => new Uint8Array(hash));
  let difference = 0;
  for (let i = 0; i < one.length; i++) difference |= one[i] ^ two[i];
  return difference === 0;
}

async function signingKey(password: string) {
  return crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function createDemoToken(password: string): Promise<{ token: string; expiresAt: number }> {
  const expires = Math.floor(Date.now() / 1000) + 8 * 3600;
  const payload = `v1.${expires}.${crypto.randomUUID().replaceAll('-', '')}`;
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(password), encoder.encode(payload)));
  const encoded = btoa(String.fromCharCode(...signature)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return { token: `${payload}.${encoded}`, expiresAt: expires * 1000 };
}

async function validToken(token: string, password: string): Promise<boolean> {
  const match = /^(v1\.(\d{10})\.[a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || Number(match[2]) <= Math.floor(Date.now() / 1000)) return false;
  const signature = Uint8Array.from(atob(match[3].replaceAll('-', '+').replaceAll('_', '/') + '='), char => char.charCodeAt(0));
  return crypto.subtle.verify('HMAC', await signingKey(password), signature, encoder.encode(match[1]));
}

async function subject(request: Request, env: Bindings): Promise<string> {
  // 只使用 Cloudflare 覆盖的真实连接 IP，不信任 X-Forwarded-For。缺失时共用一个受限桶。
  const address = request.headers.get('CF-Connecting-IP')?.slice(0, 128) ?? 'unknown';
  const key = await crypto.subtle.importKey('raw', encoder.encode(configuredPassword(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hash = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(address)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function consume(db: D1Database, scope: string, subject: string, max: number, seconds: number, message: string): Promise<void> {
  const now = Date.now();
  const bucket = Math.floor(now / (seconds * 1000));
  const retryAfter = Math.max(1, Math.ceil(((bucket + 1) * seconds * 1000 - now) / 1000));
  if (max === 0) throw new ServiceError(message, 429, retryAfter);
  const result = await db.prepare(`
    INSERT INTO usage_counters (scope, bucket, subject, count, expires_at)
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (scope, bucket, subject) DO UPDATE SET count = usage_counters.count + 1
    WHERE usage_counters.count < ?
  `).bind(scope, bucket, subject, (bucket + 2) * seconds * 1000, max).run();
  if (result.meta.changes !== 1) throw new ServiceError(message, 429, retryAfter);
}

export async function unlockDemo(request: Request, env: Bindings, password: unknown): Promise<{ token: string; expiresAt: number }> {
  checkTransport(request);
  const expected = configuredPassword(env);
  await consume(env.DB, 'unlock-minute', await subject(request, env), limit(env.UNLOCK_RATE_LIMIT, 5), 60, '口令尝试过于频繁，请稍后再试。');
  if (typeof password !== 'string' || password.length > 1024 || !await equalPassword(password, expected)) {
    throw new ServiceError('演示口令不正确。', 401);
  }
  return createDemoToken(expected);
}

export async function requireGenerationAccess(request: Request, env: Bindings, kind: GenerationKind): Promise<void> {
  checkTransport(request);
  const expected = configuredPassword(env);
  const authorization = request.headers.get('Authorization') ?? '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!await validToken(token, expected)) {
    await consume(env.DB, 'unlock-minute', await subject(request, env), limit(env.UNLOCK_RATE_LIMIT, 5), 60, '口令尝试过于频繁，请稍后再试。');
    throw new ServiceError('请先输入演示口令解锁生成。', 401);
  }
  const limits = accessPolicy(env).limits;
  await consume(env.DB, `${kind}-minute`, await subject(request, env), kind === 'article' ? limits.articlePerMinute : limits.summaryPerMinute,
    60, '请求过于频繁，请稍后再试。');
}

export async function reserveGeneration(env: Bindings, kind: GenerationKind): Promise<void> {
  const policy = accessPolicy(env);
  if (!policy.generationEnabled) throw new ServiceError('演示生成暂时关闭，已保存结果仍可阅读。', 503);
  await consume(env.DB, `${kind}-day`, 'global', kind === 'article' ? policy.limits.articlesPerDay : policy.limits.summariesPerDay,
    86400, kind === 'article' ? '今日文章生成额度已用完，请明天再试。' : '今日新总结额度已用完，请明天再试。');
}
