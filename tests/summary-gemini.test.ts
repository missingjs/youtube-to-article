import { describe, expect, it, vi } from 'vitest';
import { createSummaryGenerator } from '../server/gemini';
import { summaryKeys, parseSummary } from '../shared/summary';
import { summary } from './summary-fixture';

const context = { transcript: '完整字幕', markdown: '完整文章', section: { id: 'section-1', title: '章节标题', markdown: '章节正文' }, model: 'gemini-3.5-flash-lite' };
const signal = () => new AbortController().signal;
const result = (text: string, finishReason = 'STOP') => ({ candidates: [{ finishReason, content: { parts: [{ text: '隐藏思考', thought: true }, { text }] } }] });

describe('总结结构', () => {
  it('固定六字段及顺序，去掉额外字段并清理首尾空格', () => {
    const value = parseSummary({ ...summary, Who: '  人物  ', extra: '忽略' });
    expect(Object.keys(value)).toEqual(summaryKeys);
    expect(value.Who).toBe('人物');
  });
  it.each([null, [], {}, { ...summary, Who: '' }, { ...summary, When: 123 }, { ...summary, How: '字'.repeat(50000) }])('拒绝不完整或超长结构', value => {
    expect(() => parseSummary(value)).toThrow();
  });
});

describe('Gemini 结构化总结', () => {
  it('请求非流式接口，约束六字段 JSON，包含全文上下文且使用文章模型', async () => {
    const request = vi.fn(async () => Response.json(result(JSON.stringify(summary))));
    const generate = createSummaryGenerator({ apiKey: 'test-key', fetch: request });
    expect(await generate(context, signal())).toEqual(summary);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${context.model}:generateContent`);
    expect(init.headers).toMatchObject({ 'x-goog-api-key': 'test-key' });
    const body = JSON.parse(init.body as string);
    expect(body.generationConfig.maxOutputTokens).toBe(4096);
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseSchema.required).toEqual(summaryKeys);
    expect(JSON.parse(body.contents[0].parts[0].text)).toEqual({ 视频字幕: context.transcript, 完整文章: context.markdown, 当前章节: context.section });
    expect(body.systemInstruction.parts[0].text).toContain('未明确提及');
  });

  it.each([result('{}'), result('invalid'), result(JSON.stringify(summary), 'MAX_TOKENS'), { promptFeedback: { blockReason: 'SAFETY' } }, {}])('拒绝非法、截断或拦截结果', async value => {
    const generate = createSummaryGenerator({ apiKey: 'test-key', fetch: async () => Response.json(value) });
    await expect(generate(context, signal())).rejects.toMatchObject({ status: 502 });
  });

  it.each([401, 404, 429, 503])('HTTP %s 错误不泄漏凭据或正文，不自动重试或切换模型', async status => {
    const request = vi.fn(async () => new Response('test-key sensitive details', { status }));
    const generate = createSummaryGenerator({ apiKey: 'test-key', fetch: request });
    const error = await generate(context, signal()).catch(error => error);
    expect(error.status).toBe(status === 429 ? 429 : 502);
    expect(error.message).not.toContain('test-key');
    expect(error.message).not.toContain('sensitive');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
