import { describe, expect, it } from 'vitest';
import { delay, OperationTimeoutError, withDeadline } from '../shared/timeout';

describe('绝对截止等待', () => {
  it('过期请求不启动操作', async () => {
    let called = false;
    await expect(withDeadline(Date.now() - 1, async () => { called = true; })).rejects.toBeInstanceOf(OperationTimeoutError);
    expect(called).toBe(false);
  });

  it('依赖忽略中止信号时仍超时并中止工作信号', async () => {
    let workSignal!: AbortSignal;
    const task = withDeadline(Date.now() + 20, signal => {
      workSignal = signal;
      return new Promise(() => {});
    });
    await expect(task).rejects.toBeInstanceOf(OperationTimeoutError);
    expect(workSignal.aborted).toBe(true);
  });

  it('父请求取消会中断等待和可取消的延时', async () => {
    const parent = new AbortController();
    const reason = new Error('离开页面');
    const task = withDeadline(Date.now() + 1000, signal => delay(500, signal), parent.signal);
    parent.abort(reason);
    await expect(task).rejects.toBe(reason);
  });
});
