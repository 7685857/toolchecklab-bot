<div align="center">

# Telegram 频道投稿审核 Bot

**读者私聊投稿，管理员在 Mini App 里审核，批准后发到频道。**

不用服务器。Cloudflare Workers + D1，纯 JavaScript，无构建步骤。<br>
免费额度够小频道用 — 不用 Docker，不用自己配 HTTPS。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Server](https://img.shields.io/badge/server-none%20required-brightgreen.svg)](#部署)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

线上跑在[工具体检站 @toolchecklab](https://t.me/toolchecklab)，投稿入口 [@toolchecklab_bot](https://t.me/toolchecklab_bot)。代码就是线上这份，频道、管理员 ID 和数据库 ID 换成了占位。

## 怎么跑

```mermaid
flowchart LR
    A[读者] -->|私聊投稿<br/>文字 / 图片 / 视频 / 文件| B[Bot]
    B --> C[(D1 队列)]
    C --> D[Mini App 审核]
    D -->|批准 / 定时| E[发到频道]
    D -->|拒绝并说明理由| A
    E -->|结果通知| A
    B -.->|新投稿通知| F[管理员 / 审核群]
```

1. 读者把稿子发给 bot，选目标频道，选署名还是匿名。
2. 投稿进 D1 队列，管理员收到通知，可选同步通知审核群。
3. 管理员在 Mini App 里审核：改稿、加标签和链接按钮，然后立即发布、定时发布，或带理由拒绝。
4. 结果都会通知投稿人；投稿人可用 `/my` 查状态，发布前可撤回。

## 功能

| 方面 | 内容 |
|---|---|
| 投稿 | 文字、图片、视频、文件、动图；媒体组多图合并一条；媒体存 `file_id` 不转存 |
| 频道 | `CHANNELS` 配多个频道，投稿时选目标，审核页按频道筛选 |
| 署名 | 署名还是匿名投稿人自己选，处理前能改选 |
| 审核 | Mini App 五个页签 — 待审、排期、已处理、黑名单、统计 — 深色浅色跟随 Telegram 主题 |
| 编辑 | 发布前能改稿（原文保留），`#标签` 自动记下且可改，每条帖可加链接按钮 |
| 定时 | 立即发布或定时发布，已排期的能取消，Cron 扫到期队列发布 |
| 反馈 | `/my` 查自己最近 10 条投稿及状态，拒绝理由回给投稿人 |
| 撤回 | 投稿人可撤回待审或排期投稿（按钮，或 `/withdraw 编号`） |
| 防滥用 | 黑名单界面（按 ID 拉黑/移出，待审卡片一键拉黑），限频 3 条/小时、10 条/天，7 天内重复投稿拦截 |
| 可靠性 | 发布失败私聊通知管理员，已处理里能重试；429 按 `retry_after` 自动退避 |
| 统计 | 订阅数快照、通过率、常用标签 |
| 其他 | 频道页脚模板 `FOOTER_TEXT`，每帖默认按钮 `BUTTON_TEXT` / `BUTTON_URL`，`/pin`、`/pingroup` 带格式发置顶 |

没做的：阅读量 Bot API 拿不到，只有订阅数。

## 命令

| 命令 | 谁能用 | 做什么 |
|---|---|---|
| `/start`、`/help` | 所有人 | 投稿说明 |
| `/my` | 所有人 | 查自己最近 10 条投稿状态 |
| `/withdraw 编号` | 投稿人 | 撤回待审或排期投稿 |
| `/admin` | 管理员 | 打开审核 Mini App |
| `/pin`、`/pingroup` | 管理员 | 在频道 / 讨论组带格式发置顶并置顶 |

## 部署

需要：[@BotFather](https://t.me/BotFather) 建的 bot token，一个 Cloudflare 账号，本机装好 `wrangler`。

**1. 建数据库**

```bash
wrangler d1 create toolchecklab-bot
wrangler d1 execute toolchecklab-bot --remote --file=schema.sql
```

**2. 填配置**

把 `wrangler.toml.example` 复制为 `wrangler.toml`，填上第 1 步的 `database_id`，再改：

| 变量 | 必填 | 说明 |
|---|---|---|
| `CHANNELS` | 是 | 目标频道，多个逗号分隔，如 `@yourchannel,@anotherchannel` |
| `OWNER_IDS` | 是 | 管理员 Telegram 数字 ID，多个逗号分隔 |
| `PUBLIC_BASE_URL` | 是 | Worker 公开地址，如 `https://your-worker.your-subdomain.workers.dev` |
| `REVIEW_GROUP_ID` | 否 | 新投稿同步通知的审核群 ID |
| `FOOTER_TEXT` | 否 | 每条发布自动附在正文末尾的页脚 |
| `BUTTON_TEXT` / `BUTTON_URL` | 否 | 每帖默认链接按钮，如投稿入口 |

**3. 填 secret 并部署**

```bash
wrangler secret put BOT_TOKEN        # BotFather 给的，只填 secret，不要写进代码
wrangler secret put WEBHOOK_SECRET   # 自己拟一串随机的
wrangler deploy
```

**4. 接 Telegram**

```bash
# 本机执行，token 不要发到任何聊天里
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d url=<PUBLIC_BASE_URL>/webhook \
  -d secret_token=<WEBHOOK_SECRET>
```

然后在 BotFather 里给 bot 设 Menu Button，URL 填 `<PUBLIC_BASE_URL>/admin`。

**5. 把 bot 加进频道**

加为管理员，给发帖权限。讨论组置顶还要把 bot 加进讨论组，给置顶权限。

> 国内打开 Mini App 建议绑自己的域名，`workers.dev` 不稳。在 Cloudflare 后台给 Worker 加自定义域名就行。

## 本地检查

```bash
node --check src/index.js
```

## 安全说明

- 审核页的 `initData` 在服务端校验 HMAC 和过期时间，不信前端传的用户信息。
- webhook 带 `secret_token` 校验。
- 媒体只存 `file_id` 引用，不下载、不转存。

## 协议

[MIT](LICENSE)
