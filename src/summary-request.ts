import type { Summary } from '../shared/types';
import { parseSummary } from '../shared/summary';
import { readLimitedJSON } from '../shared/json';
import { OperationTimeoutError, withDeadline } from '../shared/timeout';
import { authorizedFetch } from './access';

export async function requestSummary(articleId: string, sectionId: string, parent: AbortSignal, options: {
  fetch?: typeof fetch; timeoutMs?: number;
} = {}): Promise<Summary> {
  try {
    return await withDeadline(Date.now() + (options.timeoutMs ?? 100_000), async signal => {
      const response = await (options.fetch ?? authorizedFetch)(`/api/articles/${encodeURIComponent(articleId)}/sections/${encodeURIComponent(sectionId)}/summary`, {
        method: 'POST', signal,
      });
      const data = await readLimitedJSON(response, signal);
      if (!response.ok) {
        const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : `章节总结请求失败（HTTP ${response.status}）。`;
        throw new Error(message);
      }
      return parseSummary(data);
    }, parent);
  } catch (error) {
    if (parent.aborted) throw parent.reason;
    if (error instanceof OperationTimeoutError) throw new Error('章节总结等待超时，请重试或重新读取已保存结果。');
    if (error instanceof SyntaxError) throw new Error('章节总结响应格式异常，请稍后重试。');
    if (error instanceof TypeError) throw new Error('章节总结连接异常，请稍后重试。');
    throw error;
  }
}
