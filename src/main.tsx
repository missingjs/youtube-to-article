import { StrictMode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import type { AccessPolicy, Article, ArticleListItem, TranscriptSource } from '../shared/types';
import { defaultGeminiModel, geminiModels } from '../shared/model-options';
import { readJSON, requestArticle } from './article-request';
import './style.css';
import { Chapter } from './components/Chapter';
import { DemoAccess } from './components/DemoAccess';
import { hasAccessToken, subscribeAccess } from './access';

function App() {
  const [source, setSource] = useState<TranscriptSource>('youtube');
  const [url, setUrl] = useState('');
  const [requirements, setRequirements] = useState('');
  const [model, setModel] = useState<string>(defaultGeminiModel);
  const [models, setModels] = useState<readonly string[]>(geminiModels);
  const [ready, setReady] = useState(false);
  const [policy, setPolicy] = useState<AccessPolicy | null>(null);
  const unlocked = useSyncExternalStore(subscribeAccess, hasAccessToken);
  const canGenerate = unlocked && Boolean(policy?.configured && policy.generationEnabled);
  const [article, setArticle] = useState<Article | null>(null);
  const [articleId, setArticleId] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [activeSource, setActiveSource] = useState<TranscriptSource>('youtube');
  const [activeModel, setActiveModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [history, setHistory] = useState<ArticleListItem[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const version = useRef(0);
  const generation = useRef<AbortController | null>(null);
  const reading = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const historyVersion = useRef(0);

  const refreshHistory = useCallback(async () => {
    const current = ++historyVersion.current;
    try {
      const items = await readJSON<ArticleListItem[]>(await fetch('/api/articles', { signal: AbortSignal.timeout(10_000) }));
      if (mounted.current && current === historyVersion.current) { setHistory(items); setHistoryError(''); }
    } catch {
      if (mounted.current && current === historyVersion.current) setHistoryError('最近结果读取失败，可稍后重试。');
    }
  }, []);

  const load = useCallback(async (id: string) => {
    const current = ++version.current;
    generation.current?.abort();
    generation.current = null;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setBusy(false); setLoading(true); setError(''); setStatus(''); setArticle(null); setMarkdown(''); setArticleId(id);
    try {
      const value = await readJSON<Article>(await fetch(`/api/articles/${encodeURIComponent(id)}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      }));
      if (current !== version.current || controller.signal.aborted) return;
      setArticle(value); setMarkdown(value.markdown); setActiveSource(value.source); setActiveModel(value.model);
      if (value.status === 'failed') setError(value.error || '本次文章未完整生成。');
      if (value.status === 'generating') setStatus('文章尚在生成中，可稍后重新读取结果；此页面不会恢复实时流。');
    } catch (error) {
      if (current === version.current && !controller.signal.aborted) setError(error instanceof Error ? error.message : '读取文章失败。');
    } finally {
      if (current === version.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setConnectionError(''); setReady(false);
    void (async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        await readJSON(await fetch('/api/health', { signal }));
        const config = await readJSON<{ models: string[]; defaultModel: string }>(await fetch('/api/models', { signal }));
        const access = await readJSON<AccessPolicy>(await fetch('/api/access', { signal }));
        if (controller.signal.aborted) return;
        setModels(config.models); setModel(config.defaultModel); setPolicy(access); setReady(true);
        await refreshHistory();
      } catch (error) {
        if (!controller.signal.aborted) setConnectionError(error instanceof Error ? error.message : '暂时无法连接服务。');
      }
    })();
    return () => { controller.abort(); };
  }, [attempt, refreshHistory]);

  useEffect(() => {
    mounted.current = true;
    const navigate = () => {
      const id = new URLSearchParams(location.search).get('article');
      if (id) void load(id);
      else {
        version.current++; generation.current?.abort(); generation.current = null; reading.current?.abort();
        setArticle(null); setMarkdown(''); setArticleId(''); setError(''); setStatus(''); setBusy(false); setLoading(false);
      }
    };
    navigate(); window.addEventListener('popstate', navigate);
    return () => {
      mounted.current = false; version.current++; generation.current?.abort(); reading.current?.abort();
      window.removeEventListener('popstate', navigate);
    };
  }, [load]);

  async function generate(event: FormEvent) {
    event.preventDefault();
    if (generation.current && !generation.current.signal.aborted) return;
    const current = ++version.current;
    reading.current?.abort();
    const controller = new AbortController();
    generation.current = controller;
    setBusy(true); setLoading(false); setArticle(null); setArticleId(''); setMarkdown(''); setError(''); setStatus('正在连接…');
    setActiveSource(source); setActiveModel(model);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(315_000)]);
      for await (const event of requestArticle({ source, url, requirements, model }, signal)) {
        if (current !== version.current) return;
        if (event.type === 'created') {
          setArticleId(event.id);
          window.history.pushState(null, '', `?article=${encodeURIComponent(event.id)}`);
        }
        if (event.type === 'status') setStatus(event.message);
        if (event.type === 'delta') { setMarkdown(value => value + event.text); setStatus('正在写作，正文实时呈现…'); }
        if (event.type === 'done') {
          setArticle(event.article); setMarkdown(event.article.markdown); setStatus('文章已生成并保存');
        }
      }
    } catch (error) {
      if (current !== version.current) return;
      setError(controller.signal.aborted ? '已停止生成，已收到的内容保留供参考。' : error instanceof Error ? error.message : '生成失败，请重试。');
      setStatus('');
    } finally {
      if (current === version.current) { setBusy(false); generation.current = null; void refreshHistory(); }
    }
  }

  function choose(id: string) {
    window.history.pushState(null, '', `?article=${encodeURIComponent(id)}`);
    void load(id);
  }

  return <div className="app-shell">
    <header className="topbar"><a href="/" className="brand">听见<span>视频成文</span></a><span className="badge">开发预览</span></header>
    <main>
      <section className="hero"><p className="eyebrow">让好内容，拥有另一种读法</p><h1>从值得听，<br className="mobile-break" />到值得读。</h1><p className="description">把 YouTube 视频中的观点与对话，整理为清晰的中文文章。</p></section>
      {connectionError && <p className="error" role="alert">{connectionError}<button className="text-button" onClick={() => setAttempt(value => value + 1)}>重新连接</button></p>}
      <div className="workspace">
        <aside>
          <DemoAccess policy={policy} unlocked={unlocked} busy={busy} />
          <form className="card input-card" onSubmit={generate}>
            <h2>开始整理</h2>
            <fieldset disabled={busy || !ready || !canGenerate}>
              <legend>字幕来源</legend>
              <div className="source-picker">
                <label><input type="radio" name="source" checked={source === 'youtube'} onChange={() => setSource('youtube')} />YouTube 视频</label>
                <label><input type="radio" name="source" checked={source === 'sample'} onChange={() => setSource('sample')} />样例字幕</label>
              </div>
              {source === 'youtube' ? <label className="field">视频链接<input type="url" required value={url} onChange={event => setUrl(event.target.value)} placeholder="https://www.youtube.com/watch?v=…" /></label> : <p className="hint">使用预置歌曲字幕，来源视频未核实。文章仍由 Gemini 真实生成。</p>}
              <label className="field">Gemini 模型<select value={model} onChange={event => setModel(event.target.value)}>{models.map(model => <option key={model} value={model}>{model}</option>)}</select></label>
              <p className="hint">用于新文章及其章节总结。型号可用性与额度取决于服务账号。</p>
              <label className="field">生成要求 <span className="optional">可选</span><textarea rows={5} maxLength={4000} value={requirements} onChange={event => setRequirements(event.target.value)} placeholder="描述任务、风格、读者和篇幅要求…" /></label>
              <button className="primary" type="submit">{!ready ? '等待服务连接…' : busy ? '正在生成…' : !canGenerate ? '解锁后生成' : '生成文章'}</button>
            </fieldset>
            {busy && <button className="stop" type="button" onClick={() => generation.current?.abort()}>停止生成</button>}
          </form>
          <section className="history" aria-labelledby="history-title"><div className="section-heading"><h2 id="history-title">最近结果</h2><button className="text-button" disabled={busy} onClick={() => void refreshHistory()}>刷新</button></div>
            {historyError && <p className="error" role="alert">{historyError}</p>}
            {!history.length ? <p className="hint">生成的文章会保存在这里。</p> : <ul className="history-list">{history.map(item => <li key={item.id}><button disabled={busy} className={articleId === item.id ? 'selected' : ''} onClick={() => choose(item.id)}><strong>{item.title}</strong><span>{item.source === 'sample' ? '样例字幕' : 'YouTube'} · {item.status === 'complete' ? '已完成' : item.status === 'generating' ? '生成中' : '未完成'}</span></button></li>)}</ul>}
          </section>
        </aside>
        <section className="card reading-panel" aria-labelledby="reading-title">
          <div className="reading-top"><h2 id="reading-title">阅读空间</h2><span className="label">{busy ? '实时生成' : loading ? '正在读取' : '中文内容整理'}</span></div>
          <div className="feedback" aria-live="polite">{status && <p role="status">{status}</p>}{error && <p className="error" role="alert">{error}</p>}</div>
          {((articleId && !busy) || markdown) && <div className="reading-meta">
            {articleId && !busy && <button className="text-button reload" disabled={loading} onClick={() => void load(articleId)}>重新读取已保存结果</button>}
            {markdown && <p className="article-model">生成模型：{article?.model ?? activeModel}</p>}
            {markdown && (article?.source ?? activeSource) === 'sample' && <p className="sample-badge">基于预置样例字幕生成，来源视频未核实</p>}
          </div>}
          {!markdown ? <div className="empty"><span className="empty-symbol" aria-hidden="true">听</span><h3>{busy ? '正在准备文章…' : loading ? '正在读取文章…' : '好内容，值得再读一遍。'}</h3><p>{busy ? '字幕就绪后，正文将在这里逐步展开。' : '输入视频链接，或选择样例字幕开始整理。'}</p></div> : <article className="prose">
            {article?.status === 'complete' ? <><Markdown skipHtml>{article.intro}</Markdown>{article.sections.map(section => <Chapter article={article} section={section} canGenerate={canGenerate} key={`${article.id}/${section.id}`} onSummary={summary => setArticle(current => current?.id === article.id ? { ...current, summaries: { ...current.summaries, [section.id]: summary } } : current)} />)}</> : <Markdown skipHtml>{markdown}</Markdown>}
            {busy && <span className="writing-cursor" aria-label="正在生成" />}
          </article>}
        </section>
      </div>
    </main>
    <footer>AI 整理可能存在偏差，请对照视频核实。</footer>
  </div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
