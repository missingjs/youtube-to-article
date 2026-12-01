import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import type { Article, Section, Summary } from '../../shared/types';
import { summaryKeys } from '../../shared/summary';
import { requestSummary } from '../summary-request';

export function Chapter({ article, section, onSummary, canGenerate }: {
  article: Article; section: Section; onSummary: (summary: Summary) => void; canGenerate: boolean;
}) {
  const summary = article.summaries[section.id];
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const startedAt = useRef(0);
  const summaryId = `summary-${article.id}-${section.id}`;

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!loading) return;
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt.current) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [loading]);

  async function summarize() {
    if (summary) { setOpen(value => !value); return; }
    if (!canGenerate) return;
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    startedAt.current = Date.now();
    setLoading(true); setElapsed(0); setError('');
    try {
      const value = await requestSummary(article.id, section.id, controller.signal);
      if (!controller.signal.aborted) { onSummary(value); setOpen(true); }
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '章节总结失败，请重试。');
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return <section className="chapter">
    <div className="chapter-heading">
      <h2>{section.title}</h2>
      <button className="summary-button" type="button" disabled={loading || (!summary && !canGenerate)} onClick={() => void summarize()} aria-expanded={open} aria-controls={summaryId} title={!summary && !canGenerate ? '解锁生成后可请求新总结' : undefined}>
        {loading ? '总结中…' : open ? '收起 5W1H' : '5W1H'}
      </button>
    </div>
    {loading && <p className="hint" role="status">总结中，已等待 {elapsed} 秒。{elapsed >= 30 && '模型响应较慢，请稍候。'}</p>}
    {error && <p className="error" role="alert">{error}<button className="text-button" type="button" disabled={!canGenerate} onClick={() => void summarize()}>重试</button></p>}
    <div id={summaryId} hidden={!open || !summary}>
      {summary && <dl className="summary">{summaryKeys.map(key => <div key={key}><dt>{key}</dt><dd>{summary[key]}</dd></div>)}</dl>}
    </div>
    <Markdown skipHtml>{section.markdown}</Markdown>
  </section>;
}
