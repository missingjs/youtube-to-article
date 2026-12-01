import { describe, expect, it } from 'vitest';
import { requestArticle } from '../src/article-request';
import type { ArticleInput, StreamEvent } from '../shared/types';
import { defaultGeminiModel } from '../shared/model-options';

const input: ArticleInput = { source: 'sample', url: '', requirements: '', model: defaultGeminiModel };
async function collect(body: string, status = 200, contentType = 'text/event-stream') {
  const result: StreamEvent[] = [];
  const requestFetch: typeof fetch = async () => new Response(body, { status, headers: { 'Content-Type': contentType } });
  for await (const event of requestArticle(input, new AbortController().signal, requestFetch)) result.push(event);
  return result;
}

describe('浏览器文章请求', () => {
  it('忽略心跳，增量输出，并在明确完成事件后停止等待', async () => {
    const done = { type: 'done', article: { status: 'complete', markdown: '# 正文', sections: [] } };
    const result = await collect(`event: heartbeat\ndata: {}\n\ndata: {"type":"delta","text":"正文"}\n\ndata: ${JSON.stringify(done)}\n\n`);
    expect(result).toEqual([{ type: 'delta', text: '正文' }, done]);
  });

  it('没有完成事件的连接结束不能显示成功', async () => {
    await expect(collect('data: {"type":"delta","text":"部分正文"}\n\n')).rejects.toThrow('未确认文章生成完成');
  });

  it('显示 HTTP 错误和流内错误，拒绝非流响应', async () => {
    await expect(collect('{"error":"服务未配置"}', 503, 'application/json')).rejects.toThrow('服务未配置');
    await expect(collect('data: {"type":"error","message":"额度不足"}\n\n')).rejects.toThrow('额度不足');
    await expect(collect('<html></html>', 200, 'text/html')).rejects.toThrow('未收到可读取');
  });

  it.each(['null', '{"type":"delta","text":123}', '{"type":"done","article":null}', 'invalid'])('损坏事件给出可操作错误：%s', data => {
    return expect(collect(`data: ${data}\n\n`)).rejects.toThrow('数据格式无效');
  });
});
