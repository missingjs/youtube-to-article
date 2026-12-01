import { describe, expect, it, vi } from 'vitest';
import { youtubeUrl } from '../server/content';
import { createSupadataClient, transcriptText } from '../server/transcript';

const canonical = 'https://www.youtube.com/watch?v=xRh2sVcNXQ8';
const signal = () => new AbortController().signal;

describe('YouTube 链接', () => {
  it.each([
    'https://www.youtube.com/watch?v=xRh2sVcNXQ8&t=30&list=abc#chapter',
    'http://youtube.com/watch?v=xRh2sVcNXQ8',
    'https://m.youtube.com/watch?v=xRh2sVcNXQ8',
    'https://youtu.be/xRh2sVcNXQ8?si=abc',
    'https://www.youtube.com/shorts/xRh2sVcNXQ8',
    'https://youtube.com/embed/xRh2sVcNXQ8/',
    'https://www.youtube.com/live/xRh2sVcNXQ8',
  ])('规范化受支持链接：%s', input => {
    expect(youtubeUrl(input)).toBe(canonical);
  });

  it.each([
    '', 'not a URL', 'ftp://youtube.com/watch?v=xRh2sVcNXQ8',
    'https://youtube.com.evil.test/watch?v=xRh2sVcNXQ8',
    'https://user:secret@youtube.com/watch?v=xRh2sVcNXQ8',
    'https://youtube.com:444/watch?v=xRh2sVcNXQ8',
    'https://youtube.com/watch?v=short',
    'https://youtu.be/xRh2sVcNXQ8/extra',
    'https://youtube.com/playlist?list=xRh2sVcNXQ8',
  ])('拒绝无效或非视频链接：%s', input => {
    expect(() => youtubeUrl(input)).toThrow();
  });
});

describe('字幕结果', () => {
  it('支持纯文本与分段文本，保留段落', () => {
    expect(transcriptText({ content: '  字幕\n正文  ' })).toBe('字幕\n正文');
    expect(transcriptText({ content: [{ text: '第一句' }, { text: '第二句' }] })).toBe('第一句\n第二句');
    expect(transcriptText({ content: 'a'.repeat(400_000) })).toHaveLength(400_000);
  });

  it.each([null, [], { content: '' }, { content: '  ' }, { content: [] }, { content: [{}] }, { content: 5 }])(
    '拒绝空字幕或非法结构', value => { expect(() => transcriptText(value)).toThrow(); },
  );

  it('超出 40 万字符报错，不静默截断', () => {
    expect(() => transcriptText({ content: '字'.repeat(400_001) })).toThrow('字幕过长');
  });
});

describe('Supadata 字幕客户端', () => {
  it('只获取已有字幕，向固定服务发送规范化链接及服务端密钥', async () => {
    const request = vi.fn(async () => Response.json({ content: '字幕正文' }));
    const load = createSupadataClient({ apiKey: 'test-only-key', fetch: request });
    expect(await load('https://youtu.be/xRh2sVcNXQ8?t=30', signal())).toBe('字幕正文');
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    const target = new URL(url);
    expect(target.origin).toBe('https://api.supadata.ai');
    expect(target.pathname).toBe('/v1/transcript');
    expect(target.searchParams.get('url')).toBe(canonical);
    expect(target.searchParams.get('mode')).toBe('native');
    expect(target.searchParams.get('text')).toBe('true');
    expect(init.headers).toEqual({ 'x-api-key': 'test-only-key' });
    expect(init.redirect).toBe('manual');
  });

  it.each([false, true])('轮询异步任务，支持结果嵌套：%s', async nested => {
    const responses = [
      Response.json({ jobId: 'job/one' }, { status: 202 }),
      Response.json({ status: 'queued' }),
      Response.json({ status: 'active' }),
      Response.json(nested
        ? { status: 'completed', result: { content: [{ text: '异步字幕' }] } }
        : { status: 'completed', content: '异步字幕' }),
    ];
    const request = vi.fn(async () => responses.shift()!);
    const load = createSupadataClient({ apiKey: 'test-key', fetch: request, pollMs: 1 });
    expect(await load(canonical, signal())).toBe('异步字幕');
    expect(request).toHaveBeenCalledTimes(4);
    expect((request.mock.calls[1] as unknown as [string])[0]).toBe('https://api.supadata.ai/v1/transcript/job%2Fone');
  });

  it.each([206, 401, 429, 503])('上游 HTTP %s 失败且不暴露返回体或密钥，不自动重试', async status => {
    const request = vi.fn(async () => new Response('test-only-key sensitive details', { status }));
    const load = createSupadataClient({ apiKey: 'test-only-key', fetch: request });
    const error = await load(canonical, signal()).catch(error => error);
    expect(error.status).toBe(status === 429 ? 429 : 502);
    expect(error.message).not.toContain('test-only-key');
    expect(error.message).not.toContain('sensitive');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('缺少配置时不发送请求', async () => {
    const request = vi.fn();
    const load = createSupadataClient({ fetch: request });
    await expect(load(canonical, signal())).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { jobId: '' }, { jobId: 123 }, { jobId: 'job', next: { status: 'failed', error: 'secret' } },
    { jobId: 'job', next: { status: 'unexpected' } },
  ])('拒绝无效任务、失败任务和未知状态', async data => {
    let calls = 0;
    const load = createSupadataClient({
      apiKey: 'test-key', pollMs: 1,
      fetch: async () => Response.json(calls++ === 0 ? data : data.next),
    });
    await expect(load(canonical, signal())).rejects.toMatchObject({ status: 502 });
  });

  it('非法 JSON 和过大响应被拒绝', async () => {
    for (const body of ['<html>error</html>', 'x'.repeat(4 * 1024 * 1024 + 1)]) {
      const load = createSupadataClient({ apiKey: 'test-key', fetch: async () => new Response(body) });
      await expect(load(canonical, signal())).rejects.toMatchObject({ status: 502 });
    }
  });

  it('独立截止等待覆盖忽略中止信号的 fetch 和响应体', async () => {
    const load = createSupadataClient({
      apiKey: 'test-key', timeoutMs: 20, fetch: () => new Promise(() => {}),
    });
    await expect(load(canonical, signal())).rejects.toMatchObject({ status: 504 });
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const stalled = createSupadataClient({
      apiKey: 'test-key', timeoutMs: 20, fetch: async () => new Response(body),
    });
    await expect(stalled(canonical, signal())).rejects.toMatchObject({ status: 504 });
    expect(cancel).toHaveBeenCalled();
  });

  it('网络错误不透传敏感诊断', async () => {
    const load = createSupadataClient({ apiKey: 'test-key', fetch: async () => { throw new Error('test-key'); } });
    await expect(load(canonical, signal())).rejects.toThrow('字幕服务响应异常');
  });
});
