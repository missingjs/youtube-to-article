import { env } from 'cloudflare:workers';
import { createStore } from '../server/store';
import { defaultGeminiModel } from '../shared/model-options';
import type { Summary } from '../shared/types';

export const summary: Summary = {
  Who: '受访者', What: '讨论技术实践', When: '未明确提及',
  Where: '未明确提及', Why: '降低协作成本', How: '从小范围验证开始',
};
export const articleMarkdown = '# 技术实践\n\n访谈导语。\n\n## 讨论\n第一章内容。\n\n## 讨论\n第二章内容。';
export const transcriptContent = '字幕全文：受访者讨论技术实践，强调先验证再扩大应用。';

export async function seedSummaryArticle(id = 'article') {
  const store = createStore(env.DB);
  await store.saveTranscript({
    id: `${id}-transcript`, cacheKey: `sample:${id}`, source: 'sample', url: null,
    content: transcriptContent, createdAt: new Date().toISOString(),
  });
  await store.createArticle(id, { source: 'sample', url: '', model: defaultGeminiModel, requirements: '' }, Date.now() + 10000);
  await store.setArticleTranscript(id, `${id}-transcript`);
  await store.completeArticle(id, articleMarkdown);
  return store;
}
