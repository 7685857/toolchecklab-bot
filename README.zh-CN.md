<div align="center">

# Telegram 频道投稿审核 Bot

**读者私聊投稿，频道管理员在私聊里点按钮审核，批准后发到频道。**

不用服务器。Cloudflare Workers + D1，纯 JavaScript，无构建步骤。<br>
免费额度够小频道用 — 不用 Docker，不用自己配 HTTPS。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Server](https://img.shields.io/badge/server-none%20required-brightgreen.svg)](#自己部署一份)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

线上跑在[工具体检站 @toolchecklab](https://t.me/toolchecklab)，投稿入口 [@toolchecklab_bot](https://t.me/toolchecklab_bot)。代码就是线上这份，频道、管理员 ID 和数据库 ID 换成了占位，该频道的一次性发帖端点已剔除。

易科 Ecoik 其他东西：[主站 ecoik.com](https://ecoik.com) · [到手计算器与拆解归档](https://tools.ecoik.com)

## 不用部署，直接用（多租户）

托管的这个 bot 任何频道都能用，不用自己搭：

1. 私聊 [@toolchecklab_bot](https://t.me/toolchecklab_bot)，点「用在我自己的频道」选你的频道，bot 以管理员加入，只要发帖权限。
2. bot 会私聊你专属投稿链接（`t.me/toolchecklab_bot?start=t编号`）；直接发内容就是测试投到自己频道。没收到链接，发 `/mychannels`，或 `/connect @你的频道用户名`。
3. 链接放频道简介或置顶。读者点进来投稿，审核卡推到频道管理员私聊，点按钮发布、1 小时后发、带理由拒绝或拉黑。
4. `/review`、`/history`、`/stats`、`/scheduled`、`/banned` 只看自己频道。审核权跟频道管理员走，增删管理员自动生效。
5. 自定义投稿格式和发布页脚（按频道隔离）：
   - `/setguide 投稿要求`（可多行）：投稿人从专属链接进来或切换到你的频道时先看到。`/guide` 查看，`/clearguide` 清除。
   - `/setfooter 底部文字`（可多行）：审核发布时自动加在投稿底部，投稿人已带相同内容时不重复。`/footer` 查看，`/clearfooter` 清除。
   - 管理多个频道时在内容前加频道：`/setguide @yourchannel 投稿要求`。
6. bot 被移出频道或降权，投稿自动暂停；重新加回管理员自动恢复。

频道之间隔离：投稿、黑名单、重复拦截、统计都按频道分开，别人（包括 bot 运营者）审不了你频道的稿。

## 怎么跑

```mermaid
flowchart LR
    A[读者] -->|专属投稿链接<br/>文字 / 图片 / 视频 / 文件| B[Bot]
    B --> C[(D1 队列)]
    C --> D[管理员私聊审核卡]
    D -->|发布 / 定时| E[发到频道]
    D -->|拒绝并说明理由| A
    E -->|结果通知| A
```

1. 读者点频道的投稿链接进来发稿，默认匿名，想署名点一下。
2. 投稿进 D1 队列，频道管理员私聊收到审核卡。
3. 管理员点按钮立即发布、定时、带理由拒绝或拉黑投稿人。
4. 结果通知投稿人；投稿人可用 `/my` 查状态，待审时编辑原消息或用 `/edit` 改稿，用 `/msg` 给审核员留言，用 `/me` 看自己的投稿计数，发布前可撤回。

审核在聊天里点按钮，不依赖网页加载。Mini App 审核页还在，只给主频道（`CHANNEL_ID`）管理员用。

## 功能

| 方面 | 内容 |
|---|---|
| 多租户 | 任何频道把 bot 拉进设管理员就能接入；专属投稿链接、队列、黑名单、统计按频道隔离 |
| 投稿 | 文字、图片、视频、文件、动图；媒体组多图合并一条；媒体存 `file_id` 不转存 |
| 署名 | 默认匿名，可改署名，处理前能改选 |
| 审核 | 管理员私聊审核卡点按钮；`/review` 看待审，`/history` 看记录，`/stats` 看统计和通过率 |
| 定时 | 审核卡可立即发布或 1 小时后发，Cron 扫到期队列发布 |
| 反馈 | `/my` 查自己最近 10 条投稿及状态，拒绝理由回给投稿人 |
| 改稿 | 待审时直接编辑原投稿消息就同步改稿（文字和媒体都行）；`/edit 编号 新内容` 也可以，只发 `/edit` 看预览。排期、发布、拒绝后，或审核员已改过稿，就不能再改 |
| 留言 | `/msg 编号 内容` 只转给所属频道的管理员（每人每小时最多 5 条；单向，没有回复通道） |
| 投稿统计 | `/me` 看自己各状态投稿计数和最近 3 条 |
| 撤回 | 投稿人可撤回待审或排期投稿（`/withdraw 编号`） |
| 防滥用 | 黑名单按频道隔离，限频 3 条/小时、10 条/天，7 天内重复投稿拦截 |
| 可靠性 | 发布失败私聊通知管理员，`/review` 里能重试；429 按 `retry_after` 自动退避 |
| 统计 | 每频道订阅数快照、通过率、常用标签 |
| 模板 | 每频道投稿说明 `/setguide`（投稿入口先提醒格式）、每频道页脚 `/setfooter`（发布自动加底部） |
| 主频道 | 默认页脚 `FOOTER_TEXT`（可被频道自定义覆盖）、审核群通知、Mini App 审核页 |

## 命令

| 命令 | 谁能用 | 做什么 |
|---|---|---|
| `/start`、`/help` | 所有人 | 投稿说明 |
| `/my` | 所有人 | 查自己最近 10 条投稿状态 |
| `/me` | 所有人 | 我的投稿统计 |
| `/edit 编号 新内容` | 投稿人 | 改待审投稿（或回复原投稿发 `/edit 新内容`；只发 `/edit` 看预览） |
| `/msg 编号 内容` | 投稿人 | 给所属频道审核员留言 |
| `/withdraw 编号` | 投稿人 | 撤回待审或排期投稿 |
| `/mychannels` | 频道管理员 | 我的频道和投稿链接 |
| `/connect @频道` | 频道管理员 | 手动接入频道 |
| `/review`、`/admin` | 频道管理员 | 待审投稿审核卡 |
| `/history` | 频道管理员 | 审核记录（`/history 20` 看 20 条） |
| `/stats` | 频道管理员 | 本频道投稿统计 |
| `/scheduled`、`/banned` | 频道管理员 | 排期列表 / 黑名单（只读） |
| `/guide`、`/setguide 内容` | 频道管理员 | 查看/设置投稿格式提醒（`/clearguide` 清除） |
| `/footer`、`/setfooter 内容` | 频道管理员 | 查看/设置发布页脚（`/clearfooter` 清除） |

## 自己部署一份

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
| `CHANNEL_ID` | 是 | 你的主频道，如 `@yourchannel`。没带链接的投稿默认投这里 |
| `BOT_USERNAME` | 是 | 你的 bot 用户名，拼投稿链接用 |
| `OWNER_IDS` | 是 | 主频道管理员 Telegram 数字 ID，多个逗号分隔 |
| `CHANNELS` | 否 | Mini App 筛选用的额外频道 |
| `REVIEW_GROUP_ID` | 否 | 主频道新投稿同步通知的审核群 ID |
| `FOOTER_TEXT` | 否 | 主频道每条发布自动附的页脚 |
| `PUBLIC_BASE_URL` | 否 | 稳定 HTTPS 地址（如 `https://app.example.com`）；设置后，管理员和频道主私聊菜单按钮变成「审核」，打开 `/admin` 审核页。留空则所有人都是命令菜单 |

**3. 填 secret 并部署**

```bash
wrangler secret put BOT_TOKEN        # BotFather 给的，只填 secret，不要写进代码
wrangler secret put WEBHOOK_SECRET   # 自己拟一串随机的
wrangler deploy
```

**4. 接 Telegram**

浏览器打开一次 `https://<你的-worker>/setup?secret=<WEBHOOK_SECRET>`。它会设 webhook（带 `my_chat_member`，新频道靠它自动接入）、命令和 bot 描述。

**5. 把 bot 加进频道**

加为管理员，给发帖权限。其他频道主之后用同样方式接入自己的频道。

旧库表结构迁移 Worker 启动时自动跑，不用手动改。

> 国内打开 Mini App 建议绑自己的域名，`workers.dev` 不稳。聊天按钮审核不依赖它。

## 来源参数

链接带 `https://t.me/<你的bot>?start=<source>`，bot 会记下每个用户从哪来
（`referral_events`：用户 ID、来源、时间，不记消息内容）。约定：
`ch_<租户id>`（租户频道发布帖页脚，没设自定义页脚的租户自动带这一行）、
`dir_<目录名>`、`gh_readme`、`channel`、`chat`，或任意短串
（`A-Za-z0-9_-`，最长 64 字符）。`ch_<租户id>` 链接还会把该频道设为
访客的默认投稿目标。owner 用 `/sources` 看近 30 天各来源启动数和新用户数。
不发广播、不强制关注，/start 欢迎的入口按钮就是全部漏斗。

## 已知边界

- 阅读量 Bot API 拿不到，只有订阅数。
- 定时只有「立即发 / 1 小时后发」，Cron 扫队列发布，精度约 5 分钟。
- 限频 3 条/小时、10 条/天，跨频道合计；7 天内重复投稿拦截。
- 审核在聊天里点按钮。Mini App 审核页只给主频道，国内打开 `workers.dev` 不稳，要用就绑自己的域名。

## 本地检查

```bash
node --check src/index.js
```

## 安全说明

- 审核权实时查频道管理员身份；一个频道的管理员对别的频道没有任何权限。
- Mini App 的 `initData` 在服务端校验 HMAC 和过期时间，不信前端传的用户信息。
- webhook 带 `secret_token` 校验。
- 媒体只存 `file_id` 引用，不下载、不转存。

## 常见问题

**收费吗？**
托管版拉进频道免费。自部署跑在 Cloudflare Workers + D1，免费额度够小频道用，超了直接付给 Cloudflare。

**投稿数据存哪？**
存 D1：投稿文字、状态、媒体 `file_id` 引用。媒体不下载、不转存。来源统计只记用户 ID、来源、时间，不记消息内容。

**和 TelePost 有什么区别？**
TelePost 功能更全（Mini App、HTTP API、独立程序），跑在自己的机器或服务器上。这个 bot 功能少一些，但不用服务器：托管版拉进频道就能用，自部署走 Workers 免费额度。按你要功能还是要零运维选。

**国内审核要翻墙吗？**
审核在 bot 私聊里点按钮，不用加载网页。只有可选的 Mini App 审核页需要能打开的域名。

## 反馈

Bug 和功能建议走 [GitHub Issues](https://github.com/ecoik/toolchecklab-bot/issues)。
其他问题发 <hello@ecoik.com>，工作日 48 小时内回复。

## 协议

[MIT](LICENSE)

## 社区

本项目在 [LINUX DO](https://linux.do) 社区分享，认可 LINUX DO 社区。感谢 LINUX DO 提供开源推广渠道。
