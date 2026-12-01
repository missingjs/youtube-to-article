import { useState } from 'react';
import type { FormEvent } from 'react';
import type { AccessPolicy } from '../../shared/types';
import { readJSON } from '../article-request';
import { setAccessToken } from '../access';

export function DemoAccess({ policy, unlocked, busy }: { policy: AccessPolicy | null; unlocked: boolean; busy: boolean }) {
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setPending(true); setError('');
    try {
      const result = await readJSON<{ token: string }>(await fetch('/api/access/unlock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(10000),
      }));
      setAccessToken(result.token); setPassword('');
    } catch (error) {
      setError(error instanceof Error ? error.message : '解锁失败，请稍后重试。');
    } finally { setPending(false); }
  }

  return <section className="demo-access" aria-label="演示访问">
    <p className="hint">公开演示：生成要求、文章和总结会出现在共享历史中，请勿提交私密内容。</p>
    {!policy ? <p className="hint">正在读取访问设置…</p> : !policy.configured ? <p className="hint">生成入口尚未配置口令，当前可阅读已有结果。</p> : unlocked ? <div className="access-status"><span>已解锁生成</span><button className="text-button" disabled={busy} onClick={() => setAccessToken('')}>退出</button></div> : <form onSubmit={unlock}>
      <label className="field">演示口令<input type="password" autoComplete="current-password" required maxLength={1024} value={password} onChange={event => setPassword(event.target.value)} disabled={pending || busy} /></label>
      <button type="submit" className="access-button" disabled={pending || busy}>{pending ? '正在解锁…' : '解锁生成'}</button>
      <p className="hint">口令验证后仅在当前页面保持解锁，刷新后需重新输入。</p>
    </form>}
    {policy && <p className="hint">全站每日上限：文章 {policy.limits.articlesPerDay} 次，新总结 {policy.limits.summariesPerDay} 次。</p>}
    {policy && !policy.generationEnabled && <p className="hint">新生成已暂停，已有文章和总结仍可阅读。</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
