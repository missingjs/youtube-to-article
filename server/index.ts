import { createApp } from './app';
import { createStore } from './store';
import type { Bindings } from './config';

const app = createApp();
export default {
  fetch: app.fetch,
  scheduled(_controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    const store = createStore(env.DB);
    ctx.waitUntil(Promise.all([store.expireArticles(), store.cleanExpiredJobs()]));
  },
} satisfies ExportedHandler<Bindings>;
