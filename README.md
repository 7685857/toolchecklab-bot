<div align="center">

# Telegram Channel Submission & Review Bot

**Readers submit in a private chat. Channel admins review with inline buttons. Approved posts go to the channel.**

No server. Cloudflare Workers + D1, plain JavaScript, no build step.<br>
The free tier is enough for a small channel — no Docker, no HTTPS setup of your own.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Server](https://img.shields.io/badge/server-none%20required-brightgreen.svg)](#deploy-your-own)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

Running in production for [工具体检站 @toolchecklab](https://t.me/toolchecklab), submissions via [@toolchecklab_bot](https://t.me/toolchecklab_bot). This is the same code, with channel, admin IDs and database ID replaced by placeholders, and one-off posting endpoints for that channel removed.

More from Ecoik: [ecoik.com](https://ecoik.com) · [payout calculators & teardowns](https://tools.ecoik.com)

## Use it without deploying (multi-tenant)

The hosted bot serves any channel. No server, no setup on your side:

1. DM [@toolchecklab_bot](https://t.me/toolchecklab_bot), tap "用在我自己的频道" and pick your channel — the bot is added as admin with post permission only.
2. The bot DMs you your channel's submission link (`t.me/toolchecklab_bot?start=t<id>`); sending content to the bot right away test-submits to your own channel. No link received? Send `/mychannels`, or `/connect @yourchannel`.
3. Put the link in your channel description or pinned post. Readers submit through it; review cards land in the channel admins' private chats — publish, schedule 1 hour out, reject with a reason, or blacklist, all by button.
4. `/review`, `/history`, `/stats`, `/scheduled`, `/banned` only ever show your own channel. Review rights follow channel admins in real time.
5. Set your channel's submission format and post footer (both per-channel):
   - `/setguide <requirements>` (multi-line) — shown to submitters when they open your submission link or switch to your channel. `/guide` views it, `/clearguide` clears it.
   - `/setfooter <text>` (multi-line) — appended to the bottom of every published post; skipped if the submission already ends with the same text. `/footer` views it, `/clearfooter` clears it.
   - Managing several channels? Prefix the text with the channel: `/setguide @yourchannel <requirements>`.
6. Remove the bot or demote it and submissions pause automatically; add it back as admin and they resume.

Channels are isolated: submissions, blacklists, duplicate checks and stats are scoped per channel, and nobody else — including the bot operator — can review your channel's queue.

## How it works

```mermaid
flowchart LR
    A[Reader] -->|submission link<br/>text / photo / video / file| B[Bot]
    B --> C[(D1 queue)]
    C --> D[Review card in admin DM]
    D -->|publish / schedule| E[Channel post]
    D -->|reject with reason| A
    E -->|result notice| A
```

1. A reader opens the channel's submission link and sends a post, anonymous by default (signed is one tap away).
2. The submission lands in a D1 queue; the channel's admins get a review card in their private chat with the bot.
3. An admin publishes now, schedules, rejects with a reason, or blacklists the submitter.
4. The submitter is notified either way, and can check status with `/my`, edit a pending submission by editing the original message (or `/edit`), message the reviewers with `/msg`, see their own counts with `/me`, or withdraw before publishing.

Review happens in chat, not a web page — no Mini App needs to load. A Mini App review page is still included for the home channel (`CHANNEL_ID`) admins.

## Features

| Area | What you get |
|---|---|
| Multi-tenant | Any channel can connect by adding the bot as admin; per-channel submission links, queues, blacklists and stats |
| Submissions | Text, photos, videos, files, GIFs; multi-photo albums merged into one submission; media stored by `file_id`, never re-hosted |
| Identity | Anonymous by default, signed optional, changeable until the post is processed |
| Review | Inline-button review cards in admin DMs; `/review` lists what's pending, `/history` shows processed records, `/stats` shows counts and approval rate |
| Scheduling | Publish now or 1 hour out from the card; cron sweep publishes what's due |
| Feedback | `/my` shows your latest 10 submissions with status and rejection reason; rejections carry a reason back to the submitter |
| Editing | While pending, editing the original Telegram message syncs the submission (text and media); `/edit <id> <text>` does the same, bare `/edit` shows a preview. Edits stop once scheduled, published, rejected, or rewritten by a reviewer |
| Messages | `/msg <id> <text>` forwards a note to that channel's admins only (max 5/hour per submitter; one-way, no reply channel) |
| Submitter stats | `/me` shows your submission counts by status and your latest 3 |
| Withdrawal | Submitters can withdraw a pending or scheduled post (`/withdraw <id>`) |
| Moderation | Per-channel blacklist, rate limits (3/hour, 10/day), duplicate blocking within 7 days |
| Reliability | Publish failures notify admins by DM and can be retried from `/review`; HTTP 429 backs off using `retry_after` |
| Stats | Subscriber-count snapshots per channel, approval rate, top tags |
| Templates | Per-channel submission guide (`/setguide`) shown at the submission entrance, and per-channel footer (`/setfooter`) appended on publish |
| Home channel | Default footer (`FOOTER_TEXT`, overridable per channel), optional review-group alerts, Mini App review page |

## Commands

| Command | Who | What |
|---|---|---|
| `/start`, `/help` | anyone | How to submit |
| `/my` | anyone | Your latest 10 submissions and their status |
| `/me` | anyone | Your submission counts by status |
| `/edit <id> <text>` | submitter | Edit a pending submission (or reply to it with `/edit <text>`; bare `/edit` previews) |
| `/msg <id> <text>` | submitter | Message that channel's reviewers about your submission |
| `/withdraw <id>` | submitter | Withdraw a pending or scheduled submission |
| `/mychannels` | channel admins | Your channels and their submission links |
| `/connect @channel` | channel admins | Connect a channel manually |
| `/review`, `/admin` | channel admins | Pending submissions as review cards |
| `/history` | channel admins | Recent review records (`/history 20` for more) |
| `/stats` | channel admins | Submission stats for your channel |
| `/scheduled`, `/banned` | channel admins | Scheduled posts / blacklist (read-only) |
| `/guide`, `/setguide <text>` | channel admins | View/set the submission format reminder (`/clearguide` clears) |
| `/footer`, `/setfooter <text>` | channel admins | View/set the footer appended on publish (`/clearfooter` clears) |

## Deploy your own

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
| `CHANNEL_ID` | yes | Your home channel, e.g. `@yourchannel`. Submissions without a channel link land here |
| `BOT_USERNAME` | yes | Your bot's username, used to build submission links |
| `OWNER_IDS` | yes | Home-channel admin Telegram numeric ID(s), comma-separated |
| `CHANNELS` | no | Extra channels for the Mini App filter |
| `REVIEW_GROUP_ID` | no | Group notified about new home-channel submissions |
| `FOOTER_TEXT` | no | Text appended to home-channel posts |
| `PUBLIC_BASE_URL` | no | Stable HTTPS origin (e.g. `https://app.example.com`); when set, owners and channel admins get a 审核 menu button opening the review Mini App at `/admin`. Empty = commands menu for everyone |

**3. Set secrets and deploy**

```bash
wrangler secret put BOT_TOKEN        # from BotFather; secret only, never in code
wrangler secret put WEBHOOK_SECRET   # any random string you make up
wrangler deploy
```

**4. Connect Telegram**

Open `https://<your-worker>/setup?secret=<WEBHOOK_SECRET>` once. It sets the webhook (including `my_chat_member`, which is how new channels auto-connect), commands and bot description.

**5. Add the bot to your channel**

Add it as an admin with post permission. Other channel owners can then connect their own channels the same way.

Schema migrations for existing databases run automatically on Worker startup.

> If your admins open the Mini App from mainland China, bind your own domain — `workers.dev` is unreliable there. Chat-button review does not depend on it.

## Referral sources

Share links as `https://t.me/<your_bot>?start=<source>` and the bot records
where each user came from (`referral_events`: user id, source, time; no
message content). Convention: `ch_<tenantId>` (a tenant channel's
published-post footer — tenants without a custom footer get this line
automatically), `dir_<directory>`, `gh_readme`, `channel`, `chat`, or any
short tag (`A-Za-z0-9_-`, max 64 chars). A `ch_<tenantId>` link also sets
that channel as the visitor's default submission target. The owner reads
the last 30 days by source with `/sources`. No broadcast, no forced follow:
the entry buttons on the /start welcome are the whole funnel.

## Limits

- No view counts: the Bot API does not expose them. Only subscriber counts are tracked.
- Scheduling is "now or 1 hour out" from the review card; a cron sweep publishes what's due, so timing is accurate to about 5 minutes.
- Rate limits: 3 submissions per hour, 10 per day, counted across channels. Duplicates within 7 days are blocked.
- Review is button-based in chat. The Mini App review page is home-channel only, and `workers.dev` is unreliable from mainland China — bind your own domain if you need it.

## Local check

```bash
node --check src/index.js
```

## Security notes

- Review rights are checked against live channel-admin status; being an admin of one channel grants nothing on another.
- The Mini App's `initData` is verified server-side (HMAC and expiry); user info from the frontend is never trusted.
- The webhook checks `secret_token`.
- Media is referenced by `file_id` only; nothing is downloaded or re-hosted.

## FAQ

**Is it free?**
The hosted bot is free to add to your channel. Self-hosting runs on Cloudflare Workers + D1; the free tier is enough for a small channel, and you pay Cloudflare directly if you outgrow it.

**Where does submission data live?**
In D1: submission text, status, and media `file_id` references. Media is never downloaded or re-hosted. Referral tracking stores user ID, source, and time only — never message content.

**How is this different from TelePost?**
TelePost does more (Mini App, HTTP API, standalone binaries) and runs on your own machine or server. This bot does less and needs no server at all: add the hosted bot as admin, or deploy to Workers' free tier. Pick by whether you want features or zero operations.

**Can admins in mainland China review without a VPN?**
Review happens with inline buttons in the bot DM, so no web page has to load. Only the optional Mini App review page needs a reachable domain.

## Feedback

Bugs and feature requests: [GitHub Issues](https://github.com/ecoik/toolchecklab-bot/issues).
Questions: <hello@ecoik.com> (replies within two business days).

## License

[MIT](LICENSE)

## Community

This project is shared with the [LINUX DO](https://linux.do) community. Thanks to LINUX DO for the open-source promotion channel.
