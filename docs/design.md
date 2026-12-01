# YouTube 视频成文：Workers 版本设计

版本：0.2 · 日期：2026-12-01 · 状态：核心流程、访问保护和额度控制已实现；默认模型本地真实联调和页面人工验证通过，已部署，默认模型公网真实流程和访问保护已验证，见 [部署记录](deployment.md)。

本文依据 [requirements.txt](requirements.txt)，描述部署到 Cloudflare Workers 的系统架构、数据模型、业务流程和运行边界。采用已确认的共享公开阅读、口令解锁生成及持久化额度保护策略。

## 1. 设计目标与取舍

以一个 Worker 同时提供网页和 API，完成“获取字幕 → 中文文章流式生成 → 保存 → 章节总结 → 历史读取”。采用单 package，不引入 SSR、ORM、WebSocket 或复杂状态管理。

数据库选择 **Cloudflare D1**，通过 Workers binding 异步访问，不依赖运行时本地数据库文件。[D1 Binding API](https://developers.cloudflare.com/d1/worker-api/d1-database/)

文章与章节总结分开写入，避免并发更新相互覆盖；并发任务通过 D1 短期租约协调，使用持久化截止时间识别失效任务。

## 2. 技术选型

| 层次 | 选型 | 设计说明 |
| --- | --- | --- |
| 语言与依赖 | TypeScript、pnpm | 单 package，使用 lockfile 固定依赖 |
| 页面 | React、Vite、react-markdown | 客户端渲染，禁用原始 HTML |
| API | Hono | 处理路由，使用流式 helper 输出 SSE |
| 运行入口 | Workers module `fetch` | 导出 Hono 应用，使用标准 Request / Response / Web Streams |
| 静态资源 | Workers Static Assets | 部署 Vite 构建产物，网页与 API 同源 |
| 存储 | D1、参数化 SQL、版本化迁移 | 异步访问，不引入 ORM |
| 字幕 | Supadata REST API | native 模式、异步结果轮询与缓存 |
| 模型 | Gemini REST API | 文章 SSE 流式输出和总结 JSON 结构约束 |
| 开发与部署 | Wrangler | 本地 Workers/D1 仿真、迁移、类型生成与发布 |

Node 用于开发工具和测试；服务端业务使用 Workers 运行时，优先使用 Web API，无必要不启用 `nodejs_compat`。

首期不增加 KV、R2、Durable Objects、Queues 或 Workflows。当前数据可由 D1 承载，任务由当前 HTTP 请求驱动；跨断连可靠完成长任务不在本期承诺中。如以后需要后台任务保证，再单独设计相应基础设施。

外部字幕与模型请求使用 `redirect: manual`，对非成功 HTTP 状态报错，不跟随带凭据请求的重定向。原生 `fetch` 的请求选项由 Workers 兼容日期决定，测试必须覆盖运行时请求构造，而不只验证替身函数的参数。[Workers Request](https://developers.cloudflare.com/workers/runtime-apis/request/)

## 3. 系统结构与模块

```mermaid
flowchart TD
    Browser[浏览器：React 页面] -->|页面和静态资源| Assets[Workers Static Assets]
    Browser -->|同源 API：POST + SSE / JSON| API[Hono Worker]
    API --> Store[D1：字幕、文章、章节、总结、租约]
    API -->|已有字幕与任务轮询| Supadata[Supadata]
    API -->|流式文章 / 结构化总结| Gemini[Gemini]
    API --> Logs[脱敏结构化日志]
```

项目目录：

```text
src/
  main.tsx                 页面入口与应用组合
  components/              表单、阅读区、章节、历史列表
  summary-request.ts       总结请求与浏览器超时
  style.css
server/
  index.ts                 Worker 入口
  app.ts                   Hono 路由、输入校验、响应
  store.ts                 D1 读写与 DTO 组装
  jobs.ts                  原子租约、等待结果、失效保护
  transcript.ts            Supadata 调用及结果规范化
  transcript-cache.ts      字幕缓存和获取协调
  gemini.ts                两类生成、上游解析及校验
  summaries.ts             章节总结上下文、缓存、租约及超时
  content.ts               链接规范化、章节拆分、总结解析
  config.ts                环境绑定和运行参数
shared/
  types.ts                 Article / Section / Summary / StreamEvent
  model-options.ts         经验证的模型目录与默认值
  sse.ts                   跨块 SSE 解码
  timeout.ts               中止信号与独立截止等待
  summary.ts               六字段顺序及结果结构校验
  json.ts                  有大小限制的 JSON 响应读取
fixtures/                  审查后的预置样例字幕
migrations/                D1 SQL 迁移
tests/                     纯逻辑、服务替身和 Workers 集成测试
docs/
wrangler.jsonc
```

路由不直接拼装模型提示词；模型模块不访问数据库；store 不发起外部服务调用。应用工厂允许注入字幕、模型和时钟依赖，测试时可替换外部服务。store 接口返回 Promise，所有必要写入显式 await。

## 4. 静态资源与环境配置

Vite 生成 `dist/client/`，Wrangler 将其作为静态资源发布；Worker dry run 产物输出到独立的 `dist/worker/`，避免服务端代码成为静态资源。配置 `/api` 和 `/api/*` 优先进入 Worker，其他资源由 Static Assets 提供；未知 API 必须返回 JSON 404，不能回退到页面。文章地址使用 `/?article=<id>`，刷新可直接打开同一网页。[Worker 路由](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)、[SPA 路由](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)

环境绑定：

| 名称 | 类型 | 用途 |
| --- | --- | --- |
| `DB` | D1Database | 业务数据和短期任务租约 |
| `ASSETS` | Fetcher | 静态资源回退 |
| `GEMINI_API_KEY` | Secret | Gemini 服务凭据 |
| `SUPADATA_API_KEY` | Secret | 字幕服务凭据 |
| `DEMO_PASSWORD` | Secret | 生成入口口令和签名密钥，12–1024 字符 |
| `GENERATION_ENABLED` | 配置 | `true` / `false`，控制新生成 |
| `ARTICLE_RATE_LIMIT` / `SUMMARY_RATE_LIMIT` / `UNLOCK_RATE_LIMIT` | 配置 | 每 IP 每分钟默认 2 / 10 / 5 次 |
| `DAILY_ARTICLE_LIMIT` / `DAILY_SUMMARY_LIMIT` | 配置 | 全站每日默认 20 / 100 次生成尝试 |
| `GEMINI_MODEL` | 可选配置 | 未显式指定时使用的默认模型 |

密钥通过 Wrangler Secrets 配置，本地使用被忽略的 `.dev.vars`；示例文件只保留变量名。前端 `VITE_*` 环境变量中不放凭据。样例字幕作为经审查的构建输入导入，不在运行时读本地文件。

模型优先级为“请求显式选择 → 环境默认 → 内置默认”。创建文章时解析并保存实际模型，避免日后环境配置变化影响旧文章的总结。页面只提供服务端允许的模型目录，目录以部署账号真实调用验证为准。

## 5. 数据模型

文章、章节和总结分别存储。正文与章节内容使用文本字段，总结独立成行，避免两个章节同时总结时读取并覆盖整篇文章。

| 表 | 主要字段 | 约束与用途 |
| --- | --- | --- |
| `transcripts` | `id`、`cache_key`、`source`、`video_url`、`content`、`created_at` | `cache_key` 唯一；真实视频使用规范化 URL，样例使用 `sample:<version>` |
| `articles` | `id`、`transcript_id`、`source`、`url`、`requirements`、`model`、`prompt_version`、`title`、`markdown`、`status`、`error`、`created_at`、`updated_at`、`deadline_at`、`completion_token` | 主键 id；按创建时间和 id 建历史索引；字幕尚未取得时引用可为空；完成标识阻止迟到任务插入章节 |
| `sections` | `article_id`、`id`、`position`、`title`、`markdown` | 主键 `(article_id, id)`，顺序唯一；文章完成后不可变 |
| `summaries` | `article_id`、`section_id`、`who`、`what`、`when_text`、`where_text`、`why`、`how`、`model`、`prompt_version`、`created_at` | 主键 `(article_id, section_id)`，关联有效章节 |
| `usage_counters` | `scope`、`bucket`、`subject`、`count`、`expires_at` | 主键 `(scope, bucket, subject)`；原子限频和每日额度，过期时间索引 |
| `jobs` | `kind`、`resource_key`、`owner_token`、`deadline_at` | 主键 `(kind, resource_key)`；仅协调字幕和总结的进行中任务 |

时间统一使用 UTC；用于比较的截止时间使用整数时间戳。文章 ID、租约 owner token 使用 `crypto.randomUUID()`；章节 ID 使用 `section-1` 等顺序标识，同名标题不合并。状态用 CHECK 约束限制为 `generating / complete / failed`。

一份字幕由多篇文章引用，缓存不自动刷新，文章上下文因此保持稳定。文章读取 DTO 组装正文、章节和总结，不包含原字幕。列表查询只取必要字段，按 `created_at DESC, id DESC LIMIT 30` 排序，不加载全部正文。

D1 当前单个字符串和单行上限为 2,000,000 字节，按 UTF-8 字节校验存储内容，不能把字符数当字节数。字幕单独成行，不复制到每篇文章，也不将字幕、全文及总结塞进同一行；章节拆分保存。正文超出存储预算时报错并保留此前已持久化的部分，不静默截断后标记完成。[D1 限制](https://developers.cloudflare.com/d1/platform/limits/)

SQL 全部使用 prepare/bind。完成文章时用 `DB.batch()` 原子保存章节并更新文章状态；单独章节总结只插入对应总结行。批处理中失败整体回滚，不自行发出 `BEGIN/COMMIT`。首期不启用只读副本，避免引入额外的读后写一致性处理。[D1 批处理](https://developers.cloudflare.com/d1/worker-api/d1-database/)

迁移通过编号 SQL 文件管理，开发库和远程库分别执行；不在每次请求或 isolate 初始化时扫描历史数据、建表或自动迁移。所需测试数据经审查后单独准备。

## 6. API 与响应契约

网页与 API 同源，不开放任意来源跨域访问。API 统一返回不缓存的响应；静态构建资源可使用平台缓存。

| 方法与路径 | 输入 | 输出 |
| --- | --- | --- |
| `GET /api/health` | 无 | `{ ok: true }`，不返回配置和密钥 |
| `GET /api/access` | 无 | 口令配置状态、生成开关及额度，不含凭据 |
| `POST /api/access/unlock` | `{ password }` | 签名 token、过期时间；需 HTTPS，本地回环除外 |
| `GET /api/models` | 无 | 允许的模型目录及当前默认值 |
| `GET /api/articles` | 无 | 最近 30 条标题、来源、状态、时间、标识等元数据 |
| `GET /api/articles/:id` | 文章 ID | 公开 Article DTO，含章节及已保存总结 |
| `POST /api/articles` | `{ url?, source?, requirements?, model? }` | 校验成功后 SSE |
| `POST /api/articles/:id/sections/:sectionId/summary` | 路径标识，无全文请求体 | 六字段 Summary JSON |

创建请求默认 `source=youtube`，样例模式允许不传 URL；要求必须是字符串且不超过 4000 字符，模型必须在允许目录内。创建请求体上限 16 KiB，提前限制并在解析时兜底，拒绝数组、null 和非法 JSON。

流式响应开始前，用 HTTP 状态码表达错误：400 输入无效、401 凭据缺失或失效、403 非安全传输、404 资源不存在、409 状态不允许、413 请求过大、429 访问限制、502 上游或生成结果异常、503 未配置或暂停、504 应用等待超时；内部存储故障使用脱敏 500。

流式响应开始后不能改变 HTTP 状态，使用 `error` 事件；流意外结束且没有 `done` 时，浏览器应视为未确认完成，通过历史结果核对。

SSE `data` 为 JSON，事件类型如下：

```ts
type StreamEvent =
  | { type: 'created'; id: string }
  | { type: 'status'; message: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; article: Article }
  | { type: 'error'; message: string };
```

每 15 秒可发送一次独立命名的 `heartbeat`，客户端在解析应用 JSON 前识别并忽略。心跳不表示模型进度，不重置任务的总截止时间。

## 7. 字幕获取与缓存

按需求支持的链接形式校验并规范化 YouTube URL，再查 `transcripts`。缓存命中直接复用；未命中尝试取得该视频的字幕租约，只有取得者调用 Supadata。等待者读取缓存或等待租约结束，不持有其他请求创建的网络流或 Promise。

Supadata 使用 `/v1/transcript`，明确传入 `mode=native`。支持纯文本或分段字幕，将分段合并为文本；返回 jobId 时按任务接口轮询，识别成功和失败状态。不要采用服务默认的语音识别回退行为。[Supadata 字幕接口](https://docs.supadata.ai/get-transcript)

字幕阶段总等待不超过 120 秒，包含缓存等待和上游任务轮询。轮询采用约 3 秒间隔并以剩余截止时间为界，控制长任务的子请求数量。成功且非空、长度合法的字幕先入库，再供文章使用；失败不建立成功缓存。

样例绕过 Supadata，校验后保存为版本化样例字幕记录。样例展示文字保留“来源视频未核实”，直到来源确认。

## 8. 主文章流式生成与保存

1. 校验生成凭据和分钟限频，校验请求、解析实际模型并预留每日额度，创建 `generating` 文章；截止时间固定为创建时刻加 300 秒。
2. 返回 `created` 和字幕状态事件，取得字幕后保存文章的字幕引用。
3. 调用 Gemini `streamGenerateContent?alt=sse`。提示词要求模型作为中文访谈编辑，忠于原文，输出总标题、导语及二级章节，不得虚构；用户要求作为独立资料输入。
4. 按 UTF-8 流式解码上游事件，排除思考内容，及时转发正文 `delta`，检测模型拦截和非正常结束原因。
5. 正文按约 5 秒间隔保存检查点，串行 await 写入，以控制远程写入量；不为每个 token 写数据库，不允许较旧保存覆盖较新保存。
6. 完成后解析有效章节，原子写入章节与最终正文并将状态置为 complete，持久化成功后才发出 `done`。
7. 失败或停止时尽力保存部分正文并标记 failed；停止后只供参考，不开放总结。

正文未持久化的最后一个检查点窗口可能因运行实例被强制终止而丢失；浏览器已收到的内容可继续显示，但不承诺每个增量都已保存。流式转发使用 Hono `streamSSE`，SSE 解析需处理跨网络数据块的 UTF-8 字符及事件边界。[Gemini 生成接口](https://ai.google.dev/api/generate-content)、[Hono Streaming Helper](https://hono.dev/docs/helpers/streaming)

二级标题解析需忽略代码块中的伪标题，保留重复标题对应的独立章节。首期执行基本结构校验，不增加另一轮模型调用修复文章；模型输出无正文、无有效章节、被截断或被拦截时均失败。

状态只允许从 generating 转为 complete 或 failed，终态不可被旧任务改回。检查点和最终写入均带状态与截止时间条件，检查受影响行数；收敛清理已将文章置为 failed 后，迟到任务不得再宣布成功。

## 9. 章节总结与缓存

读取文章和章节，拒绝未完成文章；有成功总结则直接返回。否则以 `summary:<articleId>/<sectionId>` 协调租约，生成者读取服务端字幕、全文和章节，调用文章保存的实际模型。

提示词要求 JSON 中包含 Who、What、When、Where、Why、How 六个非空字符串，值用中文，无依据时写“未明确提及”。使用 Gemini 结构化输出约束，仍执行服务端 JSON 解析及字段校验；不向前端直接透传未校验对象。

成功结果独立插入 summaries，再响应；不同章节互不覆盖。同章节成功结果冲突时保留已有成功记录并读回。总结模型和提示词版本随记录保存；首期文章及总结均不可编辑，缓存键不额外加入用户可变版本。

服务端从请求进入开始最多等待 90 秒，包括租约等待和结果保存；租约持有者可用预算不得超过自己的请求截止时间。跟随者读取结果和租约截止时间，若持有者超时或任务失效则返回明确可重试错误，不在同次请求内静默启动新一轮模型生成。浏览器 100 秒兜底覆盖请求与响应体读取。

总结数据规范化后最多 128 KiB；响应体读取上限为 1 MiB，防止异常模型或连接返回无界内容。成功缓存可在密钥配置移除后继续读取；未命中缓存才检查生成服务配置和完整字幕上下文。

超时工具同时提供 AbortSignal 和独立截止等待。即使模型替身或依赖忽略中止信号，也结束当前等待；所有写入前再次核验期限及 owner token，迟到结果不得写入或删除新一轮任务。

## 10. 多实例协调与任务生命周期

### 10.1 D1 租约

D1 租约用于跨实例协调字幕获取和同章节总结，主文章每次生成均独立。进程内存不作为可靠任务状态来源。

租约通过单条条件 UPSERT 取得：不存在或已过期时写入随机 owner token 和 deadline；有效租约存在时不替换，依受影响行数判断是否取得。取得后再查成功缓存，避免刚完成的任务引发重复调用。

成功缓存写入与租约核验在数据库语句内结合，例如 `INSERT ... SELECT ... WHERE EXISTS (有效 owner 租约)`，不能仅在 JavaScript 中先检查再写入。必要的多条写操作使用 batch；释放租约必须匹配 owner token。

等待者约每 3 秒读取一次结果和租约，在本次请求的剩余预算内结束；所有轮询有上限，不忙等。此方案减少正常并发重复调用，仍不承诺外部调用严格一次：持有者已发请求后实例终止、响应丢失或租约过期，都可能在后续显式重试时产生重复调用。

### 10.2 断连与 Workers 边界

主文章与客户端流绑定，主动停止或流写入失败时中止本次文章生成。字幕及总结的共享服务任务使用独立超时，不因某个等待者的 AbortSignal 主动终止；可用 `ctx.waitUntil()` 为善后保存和进行中的共享工作提供有限延续。

Workers 的 HTTP 处理在客户端保持连接时可以持续等待并流式输出；CPU 时间与网络等待时间不同。客户端断连后，`waitUntil()` 只提供最多约 30 秒延续，不能据此保证剩余 90 秒总结或 120 秒字幕任务完成。[Workers 生命周期与限制](https://developers.cloudflare.com/workers/platform/limits/)、[waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/)

因此，本设计保证单个等待者离开不会主动取消其他请求的等待，但不保证执行实例消失后共享任务仍能完成。其他等待者将获得成功结果，或在租约截止后得到可重试失败。如果必须保证断连后共享任务完成，需要增加独立任务执行机制，并重新评估范围。

### 10.3 失效状态收敛

每篇生成中文章保存 deadline_at，GET 列表和详情前按条件将过期 generating 记录更新为 failed。只更新过期记录，不在 Worker 初始化时清理所有生成中记录。

另以每 5 分钟 Scheduled handler 批量收敛过期文章、清理过期租约及额度计数，提供无后续访问时的兜底；为 status/deadline 和租约 deadline 建索引。过期状态读取时即时收敛，后台清理允许有调度延迟。清理过程不重新调用模型，不自动重试任务。

## 11. 限制、预算与性能

沿用需求基线：要求 4000 字符、请求 16 KiB、字幕 40 万字符、字幕 120 秒、主流程 300 秒、总结服务端 90 秒、浏览器 100 秒；文章和总结输出预算分别为 16384 和 4096 tokens。

主流程所有子步骤共享总截止时间，不能在每次轮询或每个增量后重新计时。模型上下文超限时明确失败，不静默截断字幕；40 万字符是应用输入上限，不保证每种模型都能处理该长度。

外部响应需检查 HTTP 状态、输出长度和必要字段。超时包装解决停止等待问题，不等于平台已经取消数据库写入；D1 不接受每次查询的 AbortSignal，因此依靠数据库中的截止条件、幂等键和任务 token 阻止迟到状态覆盖。[D1 API](https://developers.cloudflare.com/d1/worker-api/d1-database/)

按最长流程统计数据库读写、字幕轮询和外部请求预算。Workers Free 的 CPU 和子请求限制较紧，不将免费套餐可用视为已验证结论；先完成真实负载验证，若不满足则选择合适套餐，不靠缩短既定超时掩盖问题。付费开通属于后续部署决策，本设计不执行购买。

内存中只保留当前请求所需上下文和正文，不建立无界全局缓存。前端保持增量显示，可适度合并短时间内收到的 UI 更新；服务端写入节流不应延迟正文转发。

## 12. 页面与失败处理

页面分为表单、阅读区和最近结果列表。表单包含字幕来源、视频 URL、模型、可选要求和生成按钮；生成时禁止重复提交并显示停止按钮。文章完成后在章节标题旁开放 5W1H；总结展示固定字段顺序、折叠状态、已等待秒数以及 30 秒慢响应提示。

使用请求版本号或等价机制，防止旧文章读取响应覆盖当前文章；切换文章时取消浏览器总结等待，区分组件离开取消和真正超时。浏览器 AbortController 只控制本地请求，不宣称模型已停止计费。

错误输出保留有助于操作的上游状态和模型名，对已知密钥及凭据格式脱敏并限制信息长度。日志使用单行 JSON，记录请求/文章/章节标识、事件、耗时、错误类别、缓存命中、租约等待，不记录正文、字幕、自然语言要求或密钥。

## 13. 公开阅读、生成鉴权与额度

历史、文章、生成要求及已保存总结对访问者公开，不做用户隔离。页面明确提示输入和结果会公开，不用于私密内容。生成接口使用共享演示口令，不增加账号系统。

`POST /api/access/unlock` 先按 IP 限制尝试次数，再比较口令的 SHA-256 摘要。成功后用口令作为 HMAC-SHA256 密钥签发含版本、8 小时截止时间和随机标识的 token。生成 POST 携带 `Authorization: Bearer <token>`；服务端核验签名和有效期。轮换口令使旧 token 失效。token 只在当前页面内存中保存，不使用 Cookie 或浏览器持久存储；刷新或收到 401 时清空解锁状态。口令原文仅在解锁请求体中发送，生产环境必须 HTTPS，本地回环地址例外。

鉴权位于文章和总结 POST 的业务逻辑前。公开 GET 不要求鉴权，包含已保存的总结。总结 POST 即便命中缓存仍需有效凭据且占分钟频率；网页直接展开已有总结无需 POST。

限频采用 D1 持久计数，不使用实例内存计数，也不把按边缘位置近似计数作为全站严格限额。单条 `INSERT … ON CONFLICT … DO UPDATE … WHERE count < limit` 以受影响行数决定是否获准，避免跨实例并发超发；数据库故障时拒绝新调用。

分钟窗口按 UTC 固定分钟划分，每个 IP 默认文章 2 次、总结 10 次、口令验证和无效凭据合计 5 次；鉴权成功但业务输入无效的生成请求也消耗分钟次数。IP 仅使用连接头，存储以口令为密钥的 HMAC 摘要，不保存原始 IP，不信任 `X-Forwarded-For`；缺失时所有请求共用一个受限桶。计数不是滑动窗口，相邻边界可各使用一个窗口额度。

每日窗口按 UTC 日期划分，全站默认文章 20 次、新总结 100 次，分别计数。文章在建立记录和调用字幕前预留；总结在取得租约、确认缓存未命中和上下文有效后，由实际生成者预留。缓存命中和共享等待者不重复占每日额度。预留后失败或停止不退还，额度耗尽返回 429 和距窗口结束的 `Retry-After`；这限制接纳尝试次数，不保证实际 tokens、费用或外部调用次数精确封顶。

配置在 `wrangler.jsonc`，本地可覆盖；限额为 0–100000 的整数，0 禁止对应请求，非法配置拒绝生成。`GENERATION_ENABLED=false` 拒绝新的生成尝试，公开读取和缓存仍可用，不中止已经开始的任务。调整每日限额不清空当天计数。计数保留到下一窗口结束后，由定时任务清理；清理延迟不影响窗口隔离。

模型目录仍需逐项真实调用验证。成功文章和字幕不自动过期，无用户删除入口；后续制定保留周期时，运维清理不能破坏仍保留文章的字幕引用。

## 14. 本地开发、部署与验证

开发使用 Vite 页面服务代理 `/api` 到 `wrangler dev`，后者加载本地 D1 和 Secret 配置；部署前同时验证构建后的同源页面与 API，不只检查开发代理。

建议提供 `dev`、`test`、`typecheck`、`build`、本地及远程迁移、`deploy` 命令，具体脚本随实现确定。Wrangler 配置固定兼容日期、D1 binding、静态资源、API 优先路由和 Scheduled handler，生成 binding 类型并纳入类型检查。开发和生产数据库分别管理，远程迁移在对应代码部署前执行；优先使用向后兼容迁移。

验证与需求 AC-001 至 AC-012 对齐：

| 范围 | 必要验证 |
| --- | --- |
| 纯逻辑 | URL 规范化、SSE 跨块及 UTF-8、章节识别、总结字段解析 |
| 服务替身 | 输入限制、上游失败、真实增量转发、截止等待、停止、迟到结果隔离 |
| Workers + 本地 D1 | 实际迁移、原子限频和每日额度、缓存免扣每日额度、独立章节并发保存、租约竞争与过期、状态条件更新、历史排序与读取 |
| 前端 | 总结超时恢复重试、历史请求竞争、停止保留正文、无 done 的流结束 |
| 构建 | TypeScript、Vite、Wrangler dry run，无 Node 服务端文件依赖、无前端凭据 |
| 部署后人工验收 | 真实字幕、真实流式文章、生成要求效果、章节总结质量、刷新与重新部署持久读取、移动端操作 |

自动测试默认不调用真实服务。真实联调显式执行并说明会消耗额度；至少验证正式默认模型和页面提供的其他型号实际可用。修改提示词、模型、章节解析或上下文构造后，重新做内容质量验收。

测试环境显式覆盖真实密钥和默认模型，并通过辅助 Worker 拦截出站请求，既测试原生请求兼容性，也避免本地 `.dev.vars` 配置使自动测试意外调用真实服务。`verify:live` 是单独的显式联调入口，支持生成验证和重启后的只读核对。

最终 README 记录配置、迁移、发布、诊断方法、公开访问范围、任务断连边界和真实验收结果；在尚未验证时不宣称长请求、公网流式或套餐预算已经满足。

