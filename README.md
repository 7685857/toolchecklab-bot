[English](README.md) | [简体中文](README.zh-CN.md)

# Telegram Channel Submission & Review Bot

A submission bot for Telegram channels. Readers submit posts in a private chat, admins review them in a Mini App, approved posts go to the channel, and submitters get notified of the result.

I use it myself for 工具体检站 @toolchecklab, with submissions via @toolchecklab_bot. This is the same code running in production, with my channel, admin IDs and database ID replaced by placeholders.

**No server needed.** Cloudflare Workers + D1, plain JS, no build step. The free tier is enough for a small channel. No Docker, no HTTPS setup of your own.

## Features

- Private-chat submissions: text, photos, videos, files and GIFs; multi-photo albums are merged into one submission; media is stored by `file_id`, never re-hosted
- Multiple channels: list them in `CHANNELS`, submitters pick the target channel, and the review page can filter by channel
- Submitters choose signed or anonymous posting, and can change their mind before the post is processed
- Mini App review page with five tabs — pending, scheduled, processed, blacklist, stats — following Telegram's light/dark theme
- New submissions notify admins, optionally also a review group via `REVIEW_GROUP_ID`
- Submitters can withdraw a pending or scheduled submission (button, or `/withdraw <id>`)
- Blacklist UI: block/unblock by user ID, or block a submitter in one tap from a pending card
- Channel footer template `FOOTER_TEXT`, appended to every published post
- `/my` shows your own submissions (latest 10, including scheduled time and rejection reason)
- Rejections carry a reason (off-topic / advertising / incomplete / duplicate / other, plus an optional note) sent back to the submitter
- Link buttons on posts: set button text + URL per post during review (e.g. "Open tool"), or set `BUTTON_TEXT`/`BUTTON_URL` for a default button on every post (e.g. a submission entry); albums get the button by editing the first photo's caption
- Tags: `#tags` in a submission are captured automatically, editable during review, appended on publish, and shown as top tags in stats
- Edit before publishing; the original text is kept
- Publish now, schedule, or reject; scheduled posts can be cancelled
- Publish failures notify admins by DM and can be retried from the processed tab; HTTP 429 backs off using `retry_after`
- Rate limits: 3 submissions/hour, 10/day; duplicates within 7 days are blocked; ban list included
- Subscriber-count snapshots and approval-rate stats
- Admin commands `/pin` and `/pingroup`: the bot posts a formatted pinned message and pins it (edit the pinned text in `src/index.js` to your own)

Not included: view counts. The Bot API does not expose them, so only subscriber counts are tracked.

## Deploy

1. Create a bot with BotFather. Put the token in a secret only, never in code.
2. `wrangler d1 create toolchecklab-bot`, then put the `database_id` into `wrangler.toml` (see `wrangler.toml.example`).
3. `wrangler d1 execute toolchecklab-bot --remote --file=schema.sql`
4. In `wrangler.toml`, set `CHANNEL_ID`/`CHANNELS` to your channel(s) (comma-separated), `OWNER_IDS` to your Telegram numeric ID(s) (comma-separated), and `PUBLIC_BASE_URL` to the Worker's public URL. Optionally set `REVIEW_GROUP_ID` (review group), `FOOTER_TEXT` (channel footer) and `BUTTON_TEXT`/`BUTTON_URL` (default button on every post, e.g. a submission entry).
5. `wrangler secret put BOT_TOKEN` and `wrangler secret put WEBHOOK_SECRET` (make up a random string).
6. `wrangler deploy`
7. Set the webhook (run locally; never send your token to any chat):
   `curl "https://api.telegram.org/bot<TOKEN>/setWebhook" -d url=<PUBLIC_BASE_URL>/webhook -d secret_token=<WEBHOOK_SECRET>`
8. In BotFather, set the bot's Menu Button URL to `<PUBLIC_BASE_URL>/admin`.
9. Add the bot to your channel as an admin with post permission. For the discussion-group pin, also add it to the discussion group with pin permission.

If your users open the Mini App from mainland China, bind your own domain — `workers.dev` is unreliable there. Add a custom domain to the Worker in the Cloudflare dashboard.

## Local check

`node --check src/index.js`

## Notes

The review page's `initData` is verified server-side (HMAC and expiry); user info from the frontend is never trusted. The webhook checks `secret_token`.

## License

MIT, see LICENSE.
