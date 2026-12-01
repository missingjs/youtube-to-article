import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { readSSE } from '../shared/sse.ts';

// 显式执行才调用真实服务；仅通过应用 API 操作，不读取或输出密钥。
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i++) {
  const name = args[i];
  if (['--sample', '--read-only'].includes(name)) options[name] = true;
  else if (['--url', '--article', '--base-url', '--requirements'].includes(name) && args[i + 1] && !args[i + 1].startsWith('--')) options[name] = args[++i];
  else throw new Error(`无效参数：${name}`);
}
const origin = new URL(options['--base-url'] ?? 'http://127.0.0.1:8787');
assert.ok(['http:', 'https:'].includes(origin.protocol) && !origin.username && !origin.password, '请提供无凭据的 HTTP(S) 应用地址。');
const reportPath = new URL('../.wrangler/live-verification.json', import.meta.url);
const report = { checkedAt: new Date().toISOString(), origin: origin.origin, status: 'running' };
let selectedId = options['--article'];

async function saveReport() {
  await mkdir(new URL('../.wrangler/', import.meta.url), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
}
async function json(path, init = {}, timeoutMs = 10000) {
  const response = await fetch(new URL(path, origin), { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}
function checkArticle(article) {
  assert.equal(article.status, 'complete', '文章尚未完整生成。');
  assert.ok(article.markdown.trim() && article.intro.trim());
  assert.ok(article.sections.length >= 1);
  assert.equal(new Set(article.sections.map(section => section.id)).size, article.sections.length);
  assert.ok(article.sections.every(section => section.title.trim() && section.markdown.trim()));
  assert.ok(!('transcript' in article) && !('transcript_id' in article), '接口不得返回原始字幕。');
}
function checkSummary(summary) {
  const keys = ['Who', 'What', 'When', 'Where', 'Why', 'How'];
  assert.deepEqual(Object.keys(summary), keys);
  assert.ok(keys.every(key => typeof summary[key] === 'string' && summary[key].trim()));
}

try {
  if (options['--read-only'] && !selectedId) {
    const previous = JSON.parse(await readFile(reportPath, 'utf8'));
    selectedId = previous.articleId;
    if (previous.origin === origin.origin) Object.assign(report, previous, { checkedAt: new Date().toISOString(), status: 'running' });
  }
  const modes = [Boolean(options['--url']), Boolean(options['--sample']), Boolean(selectedId)];
  assert.equal(modes.filter(Boolean).length, 1, '用法：pnpm verify:live --url <视频链接> | --sample | --article <文章ID> | --read-only');
  assert.ok(!options['--read-only'] || selectedId, '只读核对需要已有文章。');
  await json('/api/health');
  const models = await json('/api/models');
  let generated;
  if (!selectedId) {
    console.log('开始真实生成：会消耗 Gemini 额度；真实视频还可能消耗 Supadata 额度。');
    const started = Date.now();
    const signal = AbortSignal.timeout(315000);
    const response = await fetch(new URL('/api/articles', origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({
        source: options['--sample'] ? 'sample' : 'youtube', url: options['--url'] ?? '',
        requirements: options['--requirements'] ?? '', model: models.defaultModel,
      }),
    });
    if (!response.ok) throw new Error((await response.json()).error ?? `HTTP ${response.status}`);
    assert.match(response.headers.get('Content-Type') ?? '', /text\/event-stream/);
    let markdown = '';
    let deltas = 0;
    for await (const message of readSSE(response.body, signal)) {
      if (message.event === 'heartbeat') continue;
      const event = JSON.parse(message.data);
      if (event.type === 'created') {
        selectedId = event.id; report.articleId = event.id;
        await saveReport();
        console.log(`文章 ID：${event.id}`);
      }
      if (event.type === 'status') console.log(event.message);
      if (event.type === 'delta') {
        deltas++; markdown += event.text;
        if (deltas === 1) {
          report.firstDeltaMs = Date.now() - started;
          console.log(`首段正文到达：${report.firstDeltaMs} ms`);
        }
      }
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'done') generated = event.article;
    }
    assert.ok(generated, '生成流没有明确完成。');
    assert.equal(markdown, generated.markdown, '增量正文与最终保存内容不一致。');
    assert.ok(deltas > 0);
    report.deltas = deltas; report.generationMs = Date.now() - started;
  }

  const article = await json(`/api/articles/${encodeURIComponent(selectedId)}`);
  checkArticle(article);
  if (generated) assert.deepEqual(article, generated, '重新读取与生成完成结果不一致。');
  Object.assign(report, { articleId: article.id, model: article.model, sections: article.sections.length });
  console.log(`文章可重新读取，模型：${article.model}，章节：${article.sections.length}`);
  const checked = [];
  for (const section of article.sections.slice(0, 2)) {
    let summary;
    if (options['--read-only']) {
      summary = article.summaries[section.id];
      assert.ok(summary, `章节 ${section.id} 尚无已保存总结。`);
    } else {
      console.log(`检查章节总结：${section.id}`);
      const path = `/api/articles/${encodeURIComponent(article.id)}/sections/${encodeURIComponent(section.id)}/summary`;
      summary = await json(path, { method: 'POST' }, 100000);
      const cached = await json(path, { method: 'POST' }, 100000);
      assert.deepEqual(cached, summary, '重复读取的总结不一致。');
    }
    checkSummary(summary); checked.push(section.id);
  }
  const reopened = await json(`/api/articles/${encodeURIComponent(article.id)}`);
  for (const id of checked) { checkSummary(reopened.summaries[id]); }
  Object.assign(report, { status: 'passed', checkedSections: checked, readOnly: Boolean(options['--read-only']) });
  await saveReport();
  console.log(`验证通过：${new URL(`/?article=${encodeURIComponent(article.id)}`, origin)}`);
  console.log(options['--read-only'] ? '本次仅通过 GET 核对保存结果，没有请求生成。' : '重复总结请求应在服务端日志显示 cache_hit；内容质量与视觉排版仍需人工确认。');
} catch (error) {
  report.status = 'failed';
  if (selectedId) report.articleId = selectedId;
  report.error = error instanceof Error ? error.message : '验证失败';
  if (selectedId) await saveReport();
  console.error(report.error);
  process.exitCode = 1;
}
