import type { ArticleInput, StreamEvent } from '../shared/types';
import { readSSE } from '../shared/sse';
import { authorizedFetch } from './access';

export async function readJSON<T>(response: Response): Promise<T> {
  let data: T & { error?: string };
  try { data = await response.json() as T & { error?: string }; }
  catch { throw new Error('服务响应格式异常，请稍后重试。'); }
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）。`);
  return data;
}

export async function* requestArticle(input: ArticleInput, signal: AbortSignal, requestFetch = authorizedFetch): AsyncGenerator<StreamEvent> {
  const response = await requestFetch('/api/articles', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal,
  });
  if (!response.ok) { await readJSON(response); return; }
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('未收到可读取的文章生成流。');
  }
  for await (const message of readSSE(response.body, signal)) {
    if (message.event === 'heartbeat') continue;
    let event: StreamEvent;
    try {
      event = JSON.parse(message.data) as StreamEvent;
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new Error();
      if (event.type === 'delta' && typeof event.text !== 'string') throw new Error();
      if (event.type === 'created' && typeof event.id !== 'string') throw new Error();
      if ((event.type === 'status' || event.type === 'error') && typeof event.message !== 'string') throw new Error();
      if (event.type === 'done' && (!event.article || event.article.status !== 'complete' || typeof event.article.markdown !== 'string' || !Array.isArray(event.article.sections))) throw new Error();
    } catch {
      throw new Error('生成流数据格式无效，请重新读取已保存结果。');
    }
    if (event.type === 'error') throw new Error(event.message);
    if (!['created', 'status', 'delta', 'done'].includes(event.type)) throw new Error('生成流包含无效事件。');
    yield event;
    if (event.type === 'done') return;
  }
  throw new Error('连接中断，未确认文章生成完成。请重新读取已保存结果或重新生成。');
}
