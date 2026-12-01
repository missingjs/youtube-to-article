import type { ArticleInput, StreamEvent } from '../shared/types';
import { OperationTimeoutError, withDeadline } from '../shared/timeout';
import { articleTitle, parseArticle } from './content';
import { ServiceError } from './errors';
import type { ArticleGenerator } from './gemini';
import type { TranscriptProvider } from './transcript';
import { createTranscriptLoader } from './transcript-cache';
import { createStore } from './store';

export async function generateAndSaveArticle(options: {
  db: D1Database;
  id: string;
  input: ArticleInput;
  deadlineAt: number;
  signal: AbortSignal;
  waitUntil: (task: Promise<unknown>) => void;
  send: (event: StreamEvent) => Promise<void>;
  generate: ArticleGenerator;
  transcript: TranscriptProvider;
  checkpointMs?: number;
  maxOutputBytes?: number;
}): Promise<void> {
  const store = createStore(options.db);
  let markdown = '';
  let bytes = 0;
  let lastSave = Date.now();
  const encoder = new TextEncoder();
  const inputBytes = encoder.encode(options.input.requirements).byteLength + 4096;
  const maxBytes = options.maxOutputBytes ?? 1_500_000;
  const checkActive = () => { throw new ServiceError('本次生成已失效，请重新生成。', 504); };
  let iterator: AsyncGenerator<string> | undefined;
  try {
    await withDeadline(options.deadlineAt, async signal => {
      const send = async (event: StreamEvent) => {
        signal.throwIfAborted();
        await options.send(event);
        signal.throwIfAborted();
      };
      await send({ type: 'created', id: options.id });
      await send({ type: 'status', message: options.input.source === 'sample' ? '读取预置样例字幕…' : '正在获取视频字幕…' });
      const transcript = await createTranscriptLoader(options.db, options.transcript)(options.input, {
        signal, deadlineAt: options.deadlineAt, waitUntil: options.waitUntil,
        onStatus: message => send({ type: 'status', message }),
      });
      signal.throwIfAborted();
      if (!await store.setArticleTranscript(options.id, transcript.id)) checkActive();
      await send({ type: 'status', message: '字幕已就绪，正在生成文章…' });
      iterator = options.generate(transcript.content, options.input.requirements, signal, options.input.model);
      while (true) {
        const step = await withDeadline(options.deadlineAt, () => iterator!.next(), signal);
        signal.throwIfAborted();
        if (step.done) break;
        if (typeof step.value !== 'string') throw new ServiceError('模型返回的正文格式无效。', 502);
        const next = markdown + step.value;
        const nextBytes = bytes + encoder.encode(step.value).byteLength;
        if (nextBytes > maxBytes || nextBytes + encoder.encode(articleTitle(next)).byteLength + inputBytes > 1_900_000) {
          throw new ServiceError('文章超过当前存储预算，请缩短生成要求后重试。', 502);
        }
        markdown = next; bytes = nextBytes;
        await send({ type: 'delta', text: step.value });
        if (Date.now() - lastSave >= (options.checkpointMs ?? 5000)) {
          signal.throwIfAborted();
          if (!await store.savePartial(options.id, markdown)) checkActive();
          lastSave = Date.now();
        }
      }
      signal.throwIfAborted();
      parseArticle(markdown);
      if (!await store.completeArticle(options.id, markdown)) checkActive();
      signal.throwIfAborted();
      const article = await store.getArticle(options.id);
      if (!article || article.status !== 'complete') checkActive();
      await send({ type: 'done', article: article! });
    }, options.signal);
  } catch (error) {
    const message = options.signal.aborted ? '生成已停止或连接中断，可重新生成。'
      : error instanceof OperationTimeoutError ? '文章生成超时，请重新生成。'
        : error instanceof ServiceError ? error.message : '文章生成或保存失败，请稍后重试。';
    const cleanup = store.failArticle(options.id, markdown, message);
    options.waitUntil(cleanup.catch(() => {}));
    await withDeadline(Date.now() + 2000, () => cleanup).catch(() => {});
    if (!options.signal.aborted) {
      await withDeadline(Date.now() + 1000, () => options.send({ type: 'error', message })).catch(() => {});
    }
  } finally {
    // 不等待可能忽略中止信号的生成器结束，已失效的任务无法再写入文章。
    if (iterator) void iterator.return(undefined).catch(() => {});
  }
}
