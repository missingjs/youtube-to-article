import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    remoteBindings: false,
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        TEST_MIGRATIONS: await readD1Migrations('./migrations'),
        GEMINI_API_KEY: '', SUPADATA_API_KEY: '', GEMINI_MODEL: 'gemini-3.5-flash-lite',
        DEMO_PASSWORD: 'test-demo-password', GENERATION_ENABLED: 'true',
        ARTICLE_RATE_LIMIT: '1000', SUMMARY_RATE_LIMIT: '1000', UNLOCK_RATE_LIMIT: '1000',
        DAILY_ARTICLE_LIMIT: '1000', DAILY_SUMMARY_LIMIT: '1000',
      },
      outboundService: 'test-upstream',
      workers: [{
        name: 'test-upstream', modules: true, compatibilityDate: '2026-12-01',
        script: `export default {
          async fetch(request) {
            const key = request.headers.get('x-api-key') || request.headers.get('x-goog-api-key');
            if (key === 'transport-redirect') return Response.redirect('https://unexpected.invalid/', 302);
            if (key !== 'transport-key') return new Response('External requests are disabled in tests.', { status: 418 });
            const url = new URL(request.url);
            if (url.hostname === 'api.supadata.ai') return Response.json({ content: '运行时字幕' });
            if (url.hostname !== 'generativelanguage.googleapis.com') return new Response('Unexpected host', { status: 418 });
            if (url.pathname.endsWith(':streamGenerateContent')) {
              return new Response('data: ' + JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '运行时正文' }] } }] }) + '\\n\\n', { headers: { 'Content-Type': 'text/event-stream' } });
            }
            const summary = { Who: '受访者', What: '运行时验证', When: '未明确提及', Where: '未明确提及', Why: '验证兼容性', How: '调用原生 fetch' };
            return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(summary) }] } }] });
          }
        }`,
      }],
    },
  })],
  test: { include: ['tests/**/*.test.ts'], setupFiles: ['./tests/setup.ts'] },
}));
