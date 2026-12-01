# 听见 · 视频成文

将带字幕的 YouTube 视频整理为中文分章文章，并提供章节级 5W1H 总结。

当前已完成字幕获取与缓存、中文文章流式生成、分章排版、生成要求和模型选择、停止生成、文章保存与历史读取，以及章节级 5W1H 总结。默认模型的本地真实服务联调和页面人工验证已通过；已加入生成口令、限频和每日额度，已部署到 Workers，默认模型公网真实视频流程和访问保护已验证，详见 [部署记录](docs/deployment.md)。

## 本地启动

需要 Node.js 24+ 和 pnpm 12.18.0。本地启动和自动测试不需要 Cloudflare 登录；真实文章生成需要 Gemini 密钥，真实视频还需要 Supadata 密钥。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 自动应用本地数据库迁移、构建初始静态资源，然后启动：

- 页面：<http://127.0.0.1:5173>，支持 Vite 热更新。
- Worker：<http://127.0.0.1:8787>，支持服务端代码更新。

页面的 `/api` 请求代理到 Worker。连接成功后可阅读共享历史，输入演示口令解锁生成表单；数据库未就绪时显示错误并提供重试。未配置 Gemini 密钥时仍可查看页面和历史，但提交生成会返回服务未配置的提示。

要进行真实联调，将 `.dev.vars.example` 复制为 `.dev.vars`，填写 `GEMINI_API_KEY` 和至少 12 字符的 `DEMO_PASSWORD`（建议使用随机口令）；使用真实视频时同时填写 `SUPADATA_API_KEY`，然后重新启动开发服务。选择“样例字幕”可跳过字幕服务，但文章仍由 Gemini 真实生成并消耗相应额度。

输入演示口令并解锁后，点击“生成文章”，正文会逐步显示；完成后文章地址为 `/?article=<id>`，可刷新或从最近结果重新打开。停止或失败后，已收到正文保留供参考，可点击“重新读取已保存结果”核对服务端状态。切换表单模型只影响下一次生成。

完整文章的每个章节标题旁提供“5W1H”按钮。点击后生成并展开六项总结，可收起、再次展开；已有结果从缓存读取。总结期间显示等待秒数，30 秒后提示响应较慢，失败或超时后可重试。

按 Ctrl+C 停止开发服务。默认仅监听回环地址；端口 5173 和 8787 需要空闲。本地 D1 数据保存在 `.wrangler/state/`，重启会保留，与测试数据库和远程数据库分离。

如果只想检查构建后的同源页面与 API：

```bash
pnpm preview
```

随后访问 <http://127.0.0.1:8787>。此模式先构建，再由 Wrangler 提供页面和 API，不使用 Vite 代理。

## 检查与测试

```bash
pnpm typecheck
pnpm test
pnpm build
```

- `typecheck`：根据 Wrangler 配置生成运行时和 binding 类型，分别检查前端、Worker、测试及工具配置。
- `test`：构建测试所需静态资源，在本地 Workers 运行时应用实际 SQL 迁移，验证口令、凭据失效、并发限频和每日额度、缓存免扣每日额度、字幕、租约、真实增量转发、文章保存与读取、章节总结、取消、超时、迟到写入隔离、数据库约束和批处理回滚。还包含 SSE 解码、浏览器请求逻辑和原生 Workers `fetch` 回归测试。测试配置覆盖本地密钥，并将外部请求路由到辅助测试 Worker；每项测试重置隔离数据库，不修改开发数据，不调用真实服务。
- `build`：类型检查、页面构建和 Worker 部署 dry run；不实际部署，也不上传静态资源。
- `test:watch`：持续运行测试。

构建输出分为 `dist/client/`（公开静态资源）和 `dist/worker/`（Worker dry run 产物）。生成的类型文件 `server/worker-configuration.d.ts` 不提交，运行 `typecheck` 时自动生成。

Wrangler 和测试运行时需要监听本地端口。在限制网络监听的沙箱中运行这些命令，需要允许本地运行时启动。

## 当前接口

| 接口 | 行为 |
| --- | --- |
| `GET /api/health` | 查询 D1 的业务表，成功返回 `{ "ok": true }`；数据库或迁移未就绪返回 503 |
| `GET /api/articles` | 返回最近 30 条结果的元数据；新数据库返回 `[]` |
| `GET /api/access` | 返回口令是否配置、生成开关及额度，不返回凭据 |
| `POST /api/access/unlock` | 校验演示口令，返回最长 8 小时有效的签名凭据 |
| `GET /api/models` | 返回允许的模型目录及配置的默认值，不返回密钥 |
| `POST /api/articles` | 携带 Bearer 凭据，输入来源、链接、可选生成要求和模型；以 SSE 返回 created/status/delta/done/error |
| `GET /api/articles/:id` | 读取正文、生成设置、章节和状态，不返回原始字幕 |
| `POST /api/articles/:id/sections/:sectionId/summary` | 携带 Bearer 凭据，无请求体，返回 Who/What/When/Where/Why/How 六字段 JSON，成功结果持久复用 |
| 未实现的 `/api` 路径 | 返回 JSON 404，不回退到 HTML 页面 |

API 响应使用 `Cache-Control: no-store`。健康检查只读数据库，不为探测创建业务数据；D1 写入通过迁移和集成测试验证。

## 数据库与配置

数据库包含 `transcripts`、`articles`、`sections`、`summaries`、`jobs` 和 `usage_counters` 六张表。SQL 文件位于 `migrations/`；本地迁移可独立执行：

```bash
pnpm db:migrate:local
```

`wrangler.jsonc` 已配置项目远程 D1 ID；`preview_database_id` 固定为本地开发标识，保留已有本地数据，不用于远程预览。部署到其他账号时需要创建自己的 D1 并替换 `database_id`。不要将本地 binding 改为 `remote: true` 来运行日常测试。

真实服务联调时，将 `.dev.vars.example` 复制为 `.dev.vars` 并填写需要的密钥。该文件已被忽略；密钥不放入 `VITE_*` 变量，不进入浏览器构建产物。

## 字幕服务

字幕模块由文章生成接口调用，不提供单独的公网字幕接口，也不向浏览器返回原始字幕：

- `server/content.ts`：校验受支持的 YouTube 视频链接，转换为规范 URL，去掉时间、播放列表等无关参数。
- `server/transcript.ts`：调用 Supadata，明确使用 `mode=native` 获取已有字幕，支持即时结果与异步任务轮询，不自动进行语音识别。[Supadata 接口说明](https://docs.supadata.ai/get-transcript)
- `server/transcript-cache.ts`：真实字幕按规范 URL 持久缓存，成功后跨请求复用；样例使用独立版本键。真实请求失败不会替换成样例。
- `server/jobs.ts`：通过 D1 租约协调独立 Worker 请求，避免正常并发重复获取；过期任务不能写入缓存或删除新任务的租约。
- `shared/timeout.ts`：提供独立截止等待，即使依赖忽略中止信号，也会结束本次等待。

字幕最多 40 万字符，获取阶段总计最多 120 秒，轮询间隔约 3 秒。成功字幕先保存，后续文章生成失败不会使它丢失；失败和空字幕不作为成功缓存，下一次请求可以重试。

调用者取消只结束自己的等待。共享任务通过 `waitUntil` 注册，断连后的持续执行仍受平台生命周期限制；其他等待者可读取成功结果，或得到明确的可重试失败。租约减少重复调用，但不保证外部服务严格只调用一次。

预置样例位于 `fixtures/transcript.json`，包含歌曲字幕，来源视频未核实，仅用于稳定链路演示；访谈文章质量应另用真实视频验收。样例及自动测试不需要 Supadata 密钥，也不消耗真实 API 额度。

## 文章生成与保存

`server/gemini.ts` 调用 Gemini 的 `streamGenerateContent?alt=sse`，将系统内容约束、用户要求和字幕分开组织，过滤思考内容并校验正常结束标识，不自动重试或切换模型。[Gemini 生成接口](https://ai.google.dev/api/generate-content)

`server/articles.ts` 在字幕就绪后转发正文增量，约每 5 秒保存一次检查点，完成后通过 D1 事务一起保存最终正文与章节。失败时尽力保存已收到正文；实例强制终止时，最后一个检查点窗口可能丢失。文章总流程最多等待 300 秒，包含字幕等待；浏览器使用 315 秒兜底。

文章输出预算为 16384 tokens，另设正文 1,500,000 UTF-8 字节及文章行约 1,900,000 字节的存储预算，超出时报错，不将截断结果标为成功。没有有效标题、章节正文或模型正常结束标识的结果也标为失败。

完成写入使用独立标识和状态条件，迟到的完成、检查点及失败请求不能覆盖终态。读取列表和详情时收敛过期文章，另有每 5 分钟定时清理兜底；清理不会自动重试任务。

本地开发不会自动按时间触发定时任务；读取时的过期收敛仍然有效，定时处理器另由自动测试覆盖。

模型目录固定为当前配置的 3.x Flash / Flash Lite 型号，默认 `gemini-3.5-flash-lite`；目录不保证目标账号具有相应权限或额度，正式部署前需要逐一验证。可用 `.dev.vars` 中的 `GEMINI_MODEL` 配置允许目录内的默认值，实际选择随文章保存。

本地已实际验证默认模型 `gemini-3.5-flash-lite` 的视频文章生成和结构化总结，并核对字幕复用、总结缓存及服务重启后的结果读取。其他目录型号仍需分别验证；页面已通过人工验证，默认模型公网流式文章和章节总结已通过接口验收；新增口令面板与公网移动端仍需浏览器人工检查。

文章提示词当前为 `article-v3`，强调中文译写、角色与观点归属、问答段落和清晰标题。提示词版本随新文章保存，已有文章与其总结不被新版本覆盖。自动检查结构不能保证内容忠实度，仍需对照视频人工确认。

## 真实联调与人工验收

先配置本地密钥和 `DEMO_PASSWORD`，再运行 `pnpm dev`，在另一终端按需选择一种真实生成验证：

```bash
# 真实视频：会调用字幕服务及 Gemini；已有字幕缓存时复用。
pnpm verify:live --url 'https://www.youtube.com/watch?v=xRh2sVcNXQ8'

# 或使用样例：只调用 Gemini。
pnpm verify:live --sample
```

脚本从 `.dev.vars` 或环境变量读取 `DEMO_PASSWORD` 并解锁，不通过命令行传入口令；只读模式不需要口令。脚本通过应用 API 检查流式正文、最终正文一致性、文章重新读取、前两个章节的六字段总结及重复读取。不会输出密钥，也不会自动重试失败调用；真实生成会消耗服务额度。

可附加 `--requirements '你的生成要求'`，或用 `--base-url http://127.0.0.1:5173` 检查页面代理入口。使用 `--article <文章ID>` 可以跳过文章生成，核对已有文章及其章节总结；缺少总结时仍会请求真实生成。

最近一次结果的文章 ID、耗时等元数据保存在被 Git 忽略的 `.wrangler/live-verification.json`。服务停止再重新启动后，可进行完全只读的持久化检查：

```bash
pnpm verify:live --read-only
```

这一步只 GET 已保存的文章和总结，不发起生成。重复总结的缓存命中需要结合服务端 `cache_hit` 日志确认，不能仅凭两次响应内容相同推断没有上游调用。

最后在浏览器打开脚本输出的文章链接，确认标题、中文问答、人物或角色归属、专业术语及排版符合预期。点击 5W1H 测试展开收起，再刷新确认结果仍可读。若需验收实时显示与停止交互，可使用同一视频新生成一篇，观察正文逐步出现，再停止并检查部分正文保留；这会再次调用 Gemini。

服务端访问 Supadata 和 Gemini 时使用 `redirect: manual`，非成功状态直接报错，不跟随重定向。该设置兼容当前 Workers 日期配置，同时避免转发服务凭据到其他地址。[Workers 重定向处理](https://developers.cloudflare.com/workers/runtime-apis/request/)

## 章节 5W1H 总结

`server/summaries.ts` 根据文章和章节标识读取服务端保存的字幕、完整文章和当前章节。接口拒绝提交正文的请求，未完成文章不能生成总结。模型始终使用文章保存的型号，切换表单默认值不会影响旧文章。

`server/gemini.ts` 调用 Gemini `generateContent`，设置 JSON 结构约束及 4096 tokens 输出预算。服务端再次验证六个字段均为非空字符串并按固定顺序返回，无法确认的信息由提示词要求写“未明确提及”。结构校验不能替代内容质量验收。[Gemini 结构化输出](https://ai.google.dev/gemini-api/docs/structured-output)

成功结果按文章和章节保存为独立记录。相同章节的并发请求通过 D1 租约共享工作，不同章节不会覆盖彼此；重复读取成功结果不调用模型。失败、格式错误和超时不建立成功缓存，迟到结果不能写入或释放新任务的租约。

服务端总等待上限为 90 秒，包含数据库读取、租约等待、生成和保存；浏览器以 100 秒独立截止等待兜底，覆盖请求和响应体。返回 JSON 最多 128 KiB，浏览器和模型响应读取也有大小限制。超时后恢复重试入口，或重新打开文章读取可能已保存的结果。

离开文章会取消浏览器等待，共享服务端工作使用独立信号并注册 `waitUntil`，不会因某个调用者离开而主动取消；实际延续仍受 Workers 平台生命周期限制。不会自动重试、自动切换模型，也不提供强制覆盖已有总结的入口。

总结日志为脱敏单行 JSON，记录 start、success、failure、timeout、cache_hit、shared，以及文章/章节标识、耗时和失败类别，不记录字幕、正文、要求或密钥。

## 共享演示与额度保护

历史、文章及已保存总结公开可读，生成要求也随文章保存。页面提示不要提交私密内容。新文章和新总结需要同一个演示口令；这不是个人账号或私有历史功能。

口令通过同源接口验证，生产环境必须 HTTPS，本地回环地址允许 HTTP。浏览器只在当前页面内存中保存签名凭据，有效期最长 8 小时；刷新、退出或收到 401 后需要重新解锁。口令不写入浏览器存储，轮换 `DEMO_PASSWORD` 会使现有凭据失效。

以下为 `wrangler.jsonc` 中的默认配置，可用同名服务端配置调整；本地也可在 `.dev.vars` 覆盖。限额必须为 0–100000 的整数，0 表示禁止对应请求。

| 配置 | 默认值 | 规则 |
| --- | --- | --- |
| `GENERATION_ENABLED` | `true` | `false` 暂停新生成，公开阅读和已有总结保留 |
| `ARTICLE_RATE_LIMIT` | `2` | 每个 IP 每分钟文章 POST 请求数 |
| `SUMMARY_RATE_LIMIT` | `10` | 每个 IP 每分钟总结 POST 请求数，含缓存命中 |
| `UNLOCK_RATE_LIMIT` | `5` | 每个 IP 每分钟口令验证及无效凭据请求总数 |
| `DAILY_ARTICLE_LIMIT` | `20` | 全站每日接纳的文章生成尝试数 |
| `DAILY_SUMMARY_LIMIT` | `100` | 全站每日接纳的新总结生成尝试数 |

分钟和每日窗口均按 UTC 固定边界划分。D1 条件 UPSERT 原子计数，不依赖单个实例内存。IP 只取连接头，以 HMAC 摘要保存，缺失时共用一个受限桶；本地没有真实连接头时通常共用这个桶。计数过期后由定时任务清理。

文章在创建记录、获取字幕前预留每日额度；新总结只有租约持有者在缓存未命中时预留。缓存命中及同一总结的并发等待者不重复扣每日额度。预留后失败或停止不退还；达到限额返回 429 和 `Retry-After`。这些是生成尝试次数上限，不是 tokens 或金额预算，也不保证上游严格只调用一次。公开读取仍受 Cloudflare/D1 的平台用量约束。

## 部署准备

站点地址：<https://youtube-to-article.missingjs.workers.dev>。部署到新账号或重建远程环境时：

1. 执行 `pnpm exec wrangler login`，并创建专用 D1 数据库：`pnpm exec wrangler d1 create youtube-to-article`。
2. 将返回的真实数据库 ID 填入 `wrangler.jsonc`；保留本地测试与远程数据隔离。
3. 使用 `pnpm db:migrate:remote` 应用全部迁移，包括 `0003_usage_counters.sql`。
4. 依次运行以下命令，按提示输入凭据，不将真实值放进命令行或文档：

   ```bash
   pnpm exec wrangler secret put GEMINI_API_KEY
   pnpm exec wrangler secret put SUPADATA_API_KEY
   pnpm exec wrangler secret put DEMO_PASSWORD
   ```

5. 核对模型、生成开关和额度配置，执行 `pnpm deploy`。部署不会自动上传本地 `.dev.vars`。
6. 在公网 HTTPS 地址验证匿名阅读、缺少凭据时拒绝生成、口令解锁和真实视频生成、章节总结及刷新读取。可以用 `pnpm verify:live --base-url https://你的站点 --url '视频链接'` 显式验收；本地读取的口令必须与远程 Secret 一致，此命令消耗真实额度。

若需临时暂停新调用，将 `GENERATION_ENABLED` 设为 `false` 并重新部署；已经开始的请求不会因此立即中止。修改每日限额会应用到当天已有计数，不会重置当天用量。

远程迁移和部署是显式操作，不包含在本地启动、测试或构建中。套餐、长请求和公网流式行为需要实际验收，不会自动开通付费套餐。

## 文档

- [部署记录与公网验收](docs/deployment.md)

- [功能需求](docs/requirements.txt)
- [系统设计](docs/design.md)
