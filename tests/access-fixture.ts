import { createDemoToken } from '../server/access';

export const testDemoPassword = 'test-demo-password';
let current: ReturnType<typeof createDemoToken> | undefined;
export async function demoHeaders(): Promise<Record<string, string>> {
  current ??= createDemoToken(testDemoPassword);
  return { Authorization: `Bearer ${(await current).token}` };
}
