import { describe, expect, it, vi } from 'vitest';
import { createArticleGenerator } from '../server/gemini';
import { defaultGeminiModel } from '../shared/model-options';

const signal = () => new AbortController().signal;
const frame = (text: string, finishReason?: string, thought = false) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text, thought }] }, ...(finishReason ? { finishReason } : {}) }] })}\n\n`;
async function collect(generator: AsyncGenerator<string>) {
  const values: string[] = [];
  for await (const value of generator) values.push(value);
  return values;
}

describe('Gemini 流式文章', () => {
  it('请求真实流式接口，模型及用户要求分别传入，排除思考内容', async () => {
    const request = vi.fn(async () => new Response(frame('思考', undefined, true) + frame('# 标题\n') + frame('正文', 'STOP')));
    const generate = createArticleGenerator({ apiKey: 'test-key', fetch: request });
    expect(await collect(generate('完整字幕', '面向开发者', signal(), defaultGeminiModel))).toEqual(['# 标题\n', '正文']);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(':streamGenerateContent?alt=sse');
    expect(url).toContain(defaultGeminiModel);
    expect(init.headers).toMatchObject({ 'x-goog-api-key': 'test-key' });
    const body = JSON.parse(init.body as string);
    expect(body.generationConfig.maxOutputTokens).toBe(16384);
    expect(body.systemInstruction.parts[0].text).toContain('带角色标识的问答段落');
    expect(body.systemInstruction.parts[0].text).toContain('不能猜测姓名');
    expect(body.systemInstruction.parts[0].text).toContain('所有提问、回答和引用内容都必须译写为中文');
    expect(body.systemInstruction.parts[0].text).toContain('每个标题行只写一组标题标记');
    const input = JSON.parse(body.contents[0].parts[0].text);
    expect(input).toEqual({ 用户生成要求: '面向开发者', 视频字幕: '完整字幕' });
  });

  it.each([frame('正文'), frame('正文', 'MAX_TOKENS'), 'data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n', 'data: invalid\n\n'])('拒绝截断、非正常结束、拦截和非法响应', async body => {
    const generate = createArticleGenerator({ apiKey: 'test-key', fetch: async () => new Response(body) });
    await expect(collect(generate('字幕', '', signal(), defaultGeminiModel))).rejects.toThrow();
  });

  it.each([404, 429, 503])('HTTP %s 不自动回退或重试，不泄漏返回体', async status => {
    const request = vi.fn(async () => new Response('test-key sensitive detail', { status }));
    const generate = createArticleGenerator({ apiKey: 'test-key', fetch: request });
    const error = await collect(generate('字幕', '', signal(), defaultGeminiModel)).catch(error => error);
    expect(error.message).not.toContain('test-key');
    expect(error.message).not.toContain('sensitive');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
