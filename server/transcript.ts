import { youtubeUrl } from './content';
import { ServiceError } from './errors';
import { delay, OperationTimeoutError, withDeadline } from '../shared/timeout';

export const MAX_TRANSCRIPT_CHARS = 400_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ServiceError('字幕服务返回的数据格式无效，请重试。', 502);
  }
  return value as Record<string, unknown>;
}

export function transcriptText(value: unknown): string {
  const data = object(value);
  let content: string;
  if (typeof data.content === 'string') content = data.content;
  else if (Array.isArray(data.content)) {
    content = data.content.map(segment => {
      const item = object(segment);
      if (typeof item.text !== 'string') throw new ServiceError('字幕分段格式无效，请重试。', 502);
      return item.text;
    }).join('\n');
  } else throw new ServiceError('未获取到字幕，请选择有字幕的视频或使用样例字幕。', 502);

  if (content.length > MAX_TRANSCRIPT_CHARS) {
    throw new ServiceError('字幕过长，最多支持 40 万字符，请选择较短视频。', 502);
  }
  content = content.trim();
  if (!content) throw new ServiceError('未获取到字幕，请选择有字幕的视频或使用样例字幕。', 502);
  return content;
}

async function responseJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new ServiceError('字幕服务返回了空响应，请重试。', 502);
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  let complete = false;
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) { complete = true; break; }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new ServiceError('字幕服务响应过大，请选择较短视频。', 502);
      chunks.push(value);
    }
    signal.throwIfAborted();
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return object(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)));
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type TranscriptProvider = (url: string, signal: AbortSignal) => Promise<string>;
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function createSupadataClient(options: {
  apiKey?: string;
  fetch?: Fetch;
  timeoutMs?: number;
  pollMs?: number;
}): TranscriptProvider {
  const requestFetch = options.fetch ?? fetch;
  return async (input, parent) => {
    const url = youtubeUrl(input);
    if (!options.apiKey?.trim()) throw new ServiceError('字幕服务尚未配置，请联系部署者或使用样例字幕。', 503);
    try {
      return await withDeadline(Date.now() + (options.timeoutMs ?? 120_000), async signal => {
        async function request(path: string) {
          const response = await requestFetch(`https://api.supadata.ai/v1${path}`, {
            headers: { 'x-api-key': options.apiKey! }, signal, redirect: 'manual',
          });
          signal.throwIfAborted();
          if (response.status === 206) {
            void response.body?.cancel().catch(() => {});
            throw new ServiceError('该视频没有可获取的字幕，请更换视频或使用样例字幕。', 502);
          }
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            const hint = response.status === 429 ? '字幕服务额度不足或请求过于频繁，请稍后重试。' : '字幕服务请求失败，请检查配置、视频可访问性或稍后重试。';
            throw new ServiceError(`${hint}（HTTP ${response.status}）`, response.status === 429 ? 429 : 502);
          }
          return responseJson(response, signal);
        }

        let data = await request(`/transcript?${new URLSearchParams({ url, mode: 'native', text: 'true' })}`);
        if (data.jobId !== undefined) {
          if (typeof data.jobId !== 'string' || !data.jobId.trim() || data.jobId.length > 256) {
            throw new ServiceError('字幕任务标识无效，请重试。', 502);
          }
          const path = `/transcript/${encodeURIComponent(data.jobId)}`;
          while (true) {
            await delay(options.pollMs ?? 3000, signal);
            data = await request(path);
            if (data.status === 'failed') throw new ServiceError('字幕任务失败，请更换视频或稍后重试。', 502);
            if (data.status === 'completed') { data = object(data.result ?? data); break; }
            if (!['queued', 'active'].includes(String(data.status))) {
              throw new ServiceError('字幕任务状态无效，请重试。', 502);
            }
          }
        }
        return transcriptText(data);
      }, parent);
    } catch (error) {
      if (parent.aborted) throw parent.reason;
      if (error instanceof OperationTimeoutError) throw new ServiceError('字幕获取超时，请重试。', 504);
      if (error instanceof ServiceError) throw error;
      // 不透传上游正文或网络错误，防止把凭据写入日志或后续 API 响应。
      throw new ServiceError('字幕服务响应异常，请稍后重试。', 502);
    }
  };
}
