import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createSupadataClient } from '../server/transcript';
import { createArticleGenerator, createSummaryGenerator } from '../server/gemini';
import { defaultGeminiModel } from '../shared/model-options';

const signal = () => new AbortController().signal;
const context = { transcript: '字幕', markdown: '文章', section: { id: 'section-1', title: '章节', markdown: '正文' }, model: defaultGeminiModel };
async function text(generator: AsyncGenerator<string>) {
  let value = '';
  for await (const chunk of generator) value += chunk;
  return value;
}

describe('Workers 原生请求兼容性', () => {
  it('测试环境不继承本地真实密钥，未知外部请求被拦截', async () => {
    expect(Boolean(env.GEMINI_API_KEY)).toBe(false);
    expect(Boolean(env.SUPADATA_API_KEY)).toBe(false);
    expect((await fetch('https://unexpected.invalid/')).status).toBe(418);
  });

  it('字幕、文章和总结均经过原生 fetch 与辅助 Worker，而非替换 fetch 函数', async () => {
    expect(await createSupadataClient({ apiKey: 'transport-key' })('https://youtu.be/xRh2sVcNXQ8', signal())).toBe('运行时字幕');
    expect(await text(createArticleGenerator({ apiKey: 'transport-key' })('字幕', '', signal(), defaultGeminiModel))).toBe('运行时正文');
    expect((await createSummaryGenerator({ apiKey: 'transport-key' })(context, signal())).What).toBe('运行时验证');
  });

  it('三类请求遇到重定向均拒绝，不将服务端凭据转发到目标地址', async () => {
    await expect(createSupadataClient({ apiKey: 'transport-redirect' })('https://youtu.be/xRh2sVcNXQ8', signal())).rejects.toThrow('HTTP 302');
    await expect(text(createArticleGenerator({ apiKey: 'transport-redirect' })('字幕', '', signal(), defaultGeminiModel))).rejects.toThrow('HTTP 302');
    await expect(createSummaryGenerator({ apiKey: 'transport-redirect' })(context, signal())).rejects.toThrow('HTTP 302');
  });
});
