<div align="center">

# Telegram Channel Submission & Review Bot

**Readers submit in a private chat. Admins review in a Mini App. Approved posts go to the channel.**

No server. Cloudflare Workers + D1, plain JavaScript, no build step.<br>
The free tier is enough for a small channel — no Docker, no HTTPS setup of your own.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Server](https://img.shields.io/badge/server-none%20required-brightgreen.svg)](#deploy)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

Running in production for [工具体检站 @toolchecklab](https://t.me/toolchecklab), submissions via [@toolchecklab_bot](https://t.me/toolchecklab_bot). This is the same code, with channel, admin IDs and database ID replaced by placeholders.

## How it works

```mermaid
flowchart LR
    A[Reader] -->|private chat<br/>text / photo / video / file| B[Bot]
    B --> C[(D1 queue)]
    C --> D[Mini App review]
    D -->|approve / schedule| E[Channel post]
    D -->|reject with reason| A
    E -->|result notice| A
    B -.->|new submission alert| F[Admin / review group]
```

1. A reader sends a post to the bot and picks the target channel, signed or anonymous.
2. The submission lands in a D1 queue; admins (and optionally a review group) get notified.
3. An admin reviews in the Mini App: edit, add tags and a link button, then publish now, schedule, or reject with a reason.
4. The submitter is notified either way, and can check status with `/my` or withdraw before publishing.

## Features

| Area | What you get |
|---|---|
| Submissions | Text, photos, videos, files, GIFs; multi-photo albums merged into one submission; media stored by `file_id`, never re-hosted |
| Channels | Multiple channels via `CHANNELS`; submitters pick the target, review page filters by channel |
| Identity | Signed or anonymous posting, changeable until the post is processed |
| Review | Mini App with five tabs — pending, scheduled, processed, blacklist, stats — following Telegram light/dark theme |
| Editing | Edit before publishing (original kept), `#tags` captured automatically and editable, per-post link button |
| Scheduling | Publish now or schedule; scheduled posts can be cancelled; a cron sweep publishes what's due |
| Feedback | `/my` shows your latest 10 submissions with status and rejection reason; rejections carry a reason back to the submitter |
| Withdrawal | Submitters can withdraw a pending or scheduled post (button, or `/withdraw <id>`) |
| Moderation | Blacklist UI (block/unblock by user ID, one-tap block from a pending card), rate limits (3/hour, 10/day), duplicate blocking within 7 days |
| Reliability | Publish failures notify admins by DM and can be retried; HTTP 429 backs off using `retry_after` |
| Stats | Subscriber-count snapshots, approval rate, top tags |
| Extras | Channel footer template (`FOOTER_TEXT`), default button on every post (`BUTTON_TEXT` / `BUTTON_URL`), `/pin` and `/pingroup` for formatted pinned messages |

Not included: view counts. The Bot API does not expose them, so only subscriber counts are tracked.

## Commands

| Command | Who | What |
|---|---|---|
| `/start`, `/help` | anyone | How to submit |
| `/my` | anyone | Your latest 10 submissions and their status |
| `/withdraw <id>` | submitter | Withdraw a pending or scheduled submission |
| `/admin` | admins | Open the review Mini App |
| `/pin`, `/pingroup` | admins | Post and pin a formatted message in the channel / discussion group |

## Deploy

You need: a Telegram bot token from [@BotFather](https://t.me/BotFather), and a Cloudflare account with `wrangler` installed.

**1. Create the database**

```bash
wrangler d1 create toolchecklab-bot
wrangler d1 execute toolchecklab-bot --remote --file=schema.sql
```

**2. Configure**

Copy `wrangler.toml.example` to `wrangler.toml`, fill in the `database_id` from step 1, then set:

| Variable | Required | Meaning |
|---|---|---|
| `CHANNELS` | yes | Target channel(s), comma-separated, e.g. `@yourchannel,@anotherchannel` |
| `OWNER_IDS` | yes | Admin Telegram numeric ID(s), comma-separated |
| `PUBLIC_BASE_URL` | yes | The Worker's public URL, e.g. `https://your-worker.your-subdomain.workers.dev` |
| `REVIEW_GROUP_ID` | no | Group notified about new submissions |
| `FOOTER_TEXT` | no | Text appended to every published post |
| `BUTTON_TEXT` / `BUTTON_URL` | no | Default link button on every post, e.g. a submission entry |

**3. Set secrets and deploy**

```bash
wrangler secret put BOT_TOKEN        # from BotFather; secret only, never in code
wrangler secret put WEBHOOK_SECRET   # any random string you make up
wrangler deploy
```

**4. Connect Telegram**

```bash
# Run locally; never send your token to any chat
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d url=<PUBLIC_BASE_URL>/webhook \
  -d secret_token=<WEBHOOK_SECRET>
```

Then in BotFather, set the bot's Menu Button URL to `<PUBLIC_BASE_URL>/admin`.

**5. Add the bot to your channel**

Add it as an admin with post permission. For the discussion-group pin, also add it to the discussion group with pin permission.

> If your users open the Mini App from mainland China, bind your own domain — `workers.dev` is unreliable there. Add a custom domain to the Worker in the Cloudflare dashboard.

## Local check

```bash
node --check src/index.js
```

## Security notes

- The review page's `initData` is verified server-side (HMAC and expiry); user info from the frontend is never trusted.
- The webhook checks `secret_token`.
- Media is referenced by `file_id` only; nothing is downloaded or re-hosted.

## License

[MIT](LICENSE)
