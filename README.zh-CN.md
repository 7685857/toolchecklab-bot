[English](README.md) | [简体中文](README.zh-CN.md)

# Telegram 频道投稿审核 bot

给 Telegram 频道用的投稿 bot。读者私聊投稿，管理员在 Mini App 里审核，批准后发到频道，投稿人收到结果通知。

我自己在用，跑在工具体检站 @toolchecklab，投稿入口 @toolchecklab_bot。代码就是线上跑的这份，只把我的频道、管理员 ID 和数据库 ID 换成了占位。

**不用服务器。** Cloudflare Workers + D1，纯 JS，无构建步骤，免费额度够小频道用。不用 Docker，不用自己配 HTTPS。

## 功能

- 私聊投稿，文字/图片/视频/文件/动图都收，媒体组多图合并一条，媒体存 file_id 不转存
- 多频道：CHANNELS 配置多个频道，投稿时选目标频道，审核页可按频道筛选
- 署名还是匿名投稿人自己选，处理前能改选
- Mini App 审核页：待审、排期、已处理、黑名单、统计五个页签，深色浅色跟随 Telegram 主题
- 新投稿通知管理员，可选 REVIEW_GROUP_ID 同步通知审核群
- 投稿人可撤回待审/排期投稿（按钮或 /withdraw 编号）
- 黑名单界面：按 ID 拉黑/移出，待审卡片一键拉黑投稿人
- 频道页脚模板 FOOTER_TEXT，发布时自动附在正文末尾
- /my 查自己的投稿状态（最近 10 条，含排期时间和拒绝原因）
- 拒绝时选理由（不相关/广告推广/信息不全/已有同类/其他，可加补充说明），理由回给投稿人
- 帖子链接按钮：审核时给每条帖填按钮文字+链接（如打开工具），另可配 BUTTON_TEXT/BUTTON_URL 给每帖加默认投稿按钮；媒体组靠编辑首图说明挂按钮
- 标签字段：投稿正文里的 #标签 自动记下，审核时可改，发布自动附在正文，统计页看常用标签
- 发布前能改稿，原文保留
- 立即发布、定时发布、拒绝，已排期的能取消
- 发布失败私聊通知管理员，已处理里能重试；429 按 retry_after 自动退避
- 限频 3 条/小时、10 条/天，7 天内重复投稿拦截，有封禁表
- 订阅数快照和通过率统计
- 管理员命令 /pin、/pingroup：bot 带格式发置顶并置顶（置顶文案在 src/index.js 里改成你自己的）

没做的：阅读量 Bot API 拿不到，只有订阅数。

## 部署

1. BotFather 建 bot，token 只填到 secret，不要写进代码。
2. `wrangler d1 create toolchecklab-bot`，把 database_id 填进 wrangler.toml（参考 wrangler.toml.example）。
3. `wrangler d1 execute toolchecklab-bot --remote --file=schema.sql`
4. wrangler.toml 里改 CHANNEL_ID/CHANNELS 为你的频道（多个逗号分隔），OWNER_IDS 填你的 Telegram 数字 ID（多个用逗号分隔），PUBLIC_BASE_URL 填 Worker 的公开地址。REVIEW_GROUP_ID 可选填审核群 ID，FOOTER_TEXT 可选填频道页脚，BUTTON_TEXT/BUTTON_URL 可选填每帖默认按钮（如投稿入口）。
5. `wrangler secret put BOT_TOKEN`，`wrangler secret put WEBHOOK_SECRET`（自己拟一串随机的）。
6. `wrangler deploy`
7. 设 webhook（本机执行，token 不要发到任何聊天里）：
   `curl "https://api.telegram.org/bot<TOKEN>/setWebhook" -d url=<PUBLIC_BASE_URL>/webhook -d secret_token=<WEBHOOK_SECRET>`
8. BotFather 里给 bot 设 Menu Button，URL 填 `<PUBLIC_BASE_URL>/admin`。
9. 把 bot 加进频道做管理员，给发帖权限。讨论组置顶还要把 bot 加进讨论组给置顶权限。

国内打开 Mini App 建议绑自己的域名，workers.dev 不稳。绑域名在 Cloudflare 后台给 Worker 加自定义域名就行。

## 本地检查

`node --check src/index.js`

## 说明

审核页的 initData 在服务端校验 HMAC 和过期时间，不信前端传的用户信息。webhook 带 secret_token 校验。

## 协议

MIT，见 LICENSE。
