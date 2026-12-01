export class OperationTimeoutError extends Error {
  constructor(message = '操作超时，请重试。') {
    super(message);
    this.name = 'OperationTimeoutError';
  }
}

/** 即使依赖忽略 AbortSignal，也按绝对截止时间结束等待。 */
export async function withDeadline<T>(
  deadlineAt: number,
  operation: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  parent?.throwIfAborted();
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new OperationTimeoutError();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    const abort = (reason: unknown) => {
      controller.abort(reason);
      reject(reason);
    };
    timer = setTimeout(() => abort(new OperationTimeoutError()), remaining);
    onAbort = () => abort(parent!.reason);
    parent?.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const result = await Promise.race([operation(controller.signal), interrupted]);
    if (Date.now() >= deadlineAt) {
      const error = new OperationTimeoutError();
      controller.abort(error);
      throw error;
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) parent?.removeEventListener('abort', onAbort);
  }
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
