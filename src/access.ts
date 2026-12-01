let token = '';
const listeners = new Set<() => void>();

export function setAccessToken(value: string): void {
  token = value;
  for (const listener of listeners) listener();
}
export const hasAccessToken = () => Boolean(token);
export function subscribeAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// 凭据仅在页面内存中保存，只发送到相对的应用 API 地址。
export const authorizedFetch: typeof fetch = async (input, init) => {
  if (typeof input !== 'string' || !input.startsWith('/api/') || input.startsWith('//')) {
    throw new TypeError('授权请求只允许访问本应用 API。');
  }
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) setAccessToken('');
  return response;
};
