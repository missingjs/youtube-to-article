# 部署与验收记录

更新时间：2026-12-01 UTC。

站点：<https://youtube-to-article.missingjs.workers.dev>。Worker 名称为 `youtube-to-article`，当前发布版本为 `4e5b2a3a-ef01-4761-8f6a-f5497025ecb9`。正式 workers.dev 地址已启用，临时预览地址已关闭。

远程 D1 `youtube-to-article` 已创建，编号 `296d06e9-e6e9-4a59-87ac-84739f31a19d`，全部三项迁移已应用。`GEMINI_API_KEY`、`SUPADATA_API_KEY`、`DEMO_PASSWORD` 已通过 Secrets 配置，真实值不记录在文档中。每五分钟清理任务已发布。部署未开通付费套餐。

`wrangler.jsonc` 的 `database_id` 指向远程 D1，`preview_database_id` 固定为原有本地开发标识，保留 `.wrangler/state/` 中的开发数据；不要使用这个本地标识运行远程预览。日常 `pnpm dev` 不访问远程数据库。

已完成的检查：

- 155 项自动测试通过，包括真实 SQL 迁移、生成、持久化、超时与取消、访问凭据、并发限频及每日额度。
- 类型检查、Vite 构建、Worker dry run 和正式部署通过。
- 构建后的本地同源页面、健康检查、公开历史、匿名生成拒绝、口令解锁及已有总结缓存读取通过；这次检查没有请求新生成。
- 前端构建产物未包含本地三个 Secret 的值。
- 默认模型此前已通过本地真实视频文章和总结验证，页面布局已人工确认；新增口令面板仍需浏览器人工检查。

公网接口验收已通过，文章链接：
<https://youtube-to-article.missingjs.workers.dev/?article=b6aa7204-f1c4-4381-a10a-665f41b75373>。

- 真实视频为 `https://www.youtube.com/watch?v=xRh2sVcNXQ8`，使用 `gemini-3.5-flash-lite`。
- 首段正文 5372 ms，55 个正文增量，文章生成 9556 ms，生成并保存 4 个章节。
- 前两章六字段总结、重复请求及保存后重读均通过。
- 再次部署后，通过匿名 GET 重新核对文章及两章总结，数据仍完整保留；该检查未调用生成接口。
- 公网页面和公开历史返回 200；匿名生成返回 401；口令解锁返回 200。
- 有效凭据提交无效业务输入得到 400，达到每分钟 2 次限制后返回 429 和 `Retry-After`；此项检查没有启动新生成。

首次连接曾因本机时间落后于证书生效时间而报 `CERT_NOT_YET_VALID`；本机时间恢复与 NTP 一致后，标准 HTTPS 校验与真实验收成功。全程未关闭 TLS 校验。

后续可按以下命令复查健康接口：

```bash
curl --fail https://youtube-to-article.missingjs.workers.dev/api/health
```

如需再次生成，显式执行真实验收（消耗外部服务额度；本地 `.dev.vars` 的口令须与远程一致）：

```bash
pnpm verify:live --base-url https://youtube-to-article.missingjs.workers.dev --url 'https://www.youtube.com/watch?v=xRh2sVcNXQ8'
```

该脚本检查文章增量流、保存后重读和前两章总结缓存。成功后可重新部署，再运行只读检查确认远程持久化：

```bash
pnpm deploy
pnpm verify:live --base-url https://youtube-to-article.missingjs.workers.dev --read-only
```

最后在浏览器验证匿名阅读、口令解锁、刷新后重新解锁、5W1H 展开收起、停止生成、桌面和移动端布局，并对照视频检查内容质量。其他模型尚未逐项真实验证；当前真实视频的公网流式表现已验证，尚未覆盖接近 300 秒截止时间的长任务及套餐极限。
