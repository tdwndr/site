# Butler

A personal inbox for everything you come across. Send it a link, screenshot, photo, receipt, PDF, voice note, location or a note to self, from any app on your phone. It saves the item straight away. Then Claude reads it, works out what it is, writes a title and a short summary, picks out the useful details (totals, dates, places, prices) and files it. You can find it again in Telegram or at `/butler/`.

## How it fits together

```
Phone share sheet ──► Telegram bot ───────────┐
iPhone Shortcut ────► /api/butler/capture ────┼─► saved (Netlify Blobs) ─► filed by Claude ─► reply in Telegram
Android share sheet ► /api/butler/capture ────┤                                          └─► web archive /butler/
Bookmarklet ────────► /butler/?url=… ─────────┘
```

- **Storage:** Netlify Blobs (store `butler`). Each item has its own blob, and there's a small index per month so listing and searching are quick. Uploaded files are stored with their item.
- **Filing:** `ai.mjs` sends the item (with the page text, the image or the PDF) to Claude and gets back structured output. Uses `claude-opus-5-5` at low effort by default.
- **Queue:** Items are saved first and filed afterwards, so nothing is lost if Claude or a website is slow. The worker runs straight after each share, starts a fresh run for long batches, and `butler-sweep` runs every 10 minutes to pick up anything left over and repair the index.
- **Check-ins:** `butler-checkin` messages you at 8am (your time zone) when something is due. On Sundays it sends a weekly round-up: what you saved, what's coming up, the oldest things on your reading pile, and receipts this month.

| File | What it does |
|---|---|
| `netlify/functions/butler-telegram.mjs` | Telegram webhook |
| `netlify/functions/butler-capture.mjs` | Shortcut, Android, bookmarklet and web saves |
| `netlify/functions/butler-api.mjs` | The web archive's API |
| `netlify/functions/butler-login.mjs` | Web sign-in (rate limited) |
| `netlify/functions/butler-work.mjs` | Continues long filing batches |
| `netlify/functions/butler-sweep.mjs` | Every 10 minutes: repair the index and file leftovers |
| `netlify/functions/butler-checkin.mjs` | Morning reminders and the Sunday round-up |
| `butler/index.html` | The web archive (installable on your Home Screen) |

## Set-up (about 10 minutes)

1. **Netlify environment variables** (Site configuration → Environment variables):

   | Variable | Value |
   |---|---|
   | `ANTHROPIC_API_KEY` | An API key from console.anthropic.com |
   | `BUTLER_SECRET` | A long random string. Run `openssl rand -hex 32` to make one. Every other key comes from it. |
   | `BUTLER_PASSWORD` | The password for the web archive |
   | `TELEGRAM_BOT_TOKEN` | From @BotFather (step 2) |
   | `TELEGRAM_OWNER_ID` | Your Telegram user ID (step 4) |
   | `BUTLER_URL` | Optional. The site address if it isn't Netlify's main URL, for example `https://tedw.co.uk` |
   | `BUTLER_TIMEZONE` | Optional. Defaults to `Europe/London` |
   | `BUTLER_MODEL` | Optional. Defaults to `claude-opus-5-5`. `claude-haiku-5-5` costs about 40× less per item if you want to save money. |

2. **Make the bot:** in Telegram, message @BotFather, send `/newbot` and copy the token into `TELEGRAM_BOT_TOKEN`. Redeploy.
3. **Connect it:** open `/butler/`, sign in, choose **Set up sharing**, then press **Connect Telegram**. This registers the webhook with a secret, so only Telegram can call it.
4. **Claim it:** send your bot any message. It replies with your Telegram ID. Add that as `TELEGRAM_OWNER_ID` and redeploy. From then on the bot only answers you.
5. **Make it one tap:** pin the bot's chat in Telegram so it's first in the share sheet. On iPhone, Telegram also suggests recent chats at the top of the share sheet.

Optional extras are explained under **Set up sharing** on `/butler/`: an iPhone Shortcut that saves without opening Telegram, a bookmarklet for desktop browsers, and Android's share sheet (install `/butler/` to your Home Screen).

## Using it

- **Share anything** to the bot. Add a caption to say why ("for Sam", "remind me Friday"), and the butler records it and sets a reminder date.
- **Closing lots of tabs:** in Safari's tab overview, long-press a tab group and choose **Copy Links**, then paste into the bot. Each link is filed separately.
- **Reply** to any of the bot's messages to add a note. The item is filed again with your note taken into account.
- **Buttons** under each filed item: Mark done, Move (choose a category), Delete.
- **Commands:** `/find ramen`, `/recent`, `/todo`, `/week`, `/archive`.

Categories: Read later, Watch, Listen, Buy, Receipts, Places, Recipes, Events, To-do, Ideas, Reference, Notes.

## Costs

Personal volumes should fit within Netlify's included allowance for Functions and Blobs, but check your plan. Claude is billed per item: with Opus 5.5 at low effort, a typical link or screenshot should cost around 2 to 4p, and long PDFs more. Haiku 5.5 is much cheaper (set `BUTLER_MODEL`).

## Privacy and security

- Only your Telegram account can use the bot. The webhook checks Telegram's secret header.
- The archive needs your password. Sessions last 180 days in an HttpOnly cookie, and sign-in is rate limited.
- The Shortcut token can add items but can't read them. Change `BUTLER_SECRET` to revoke it. That also signs you out everywhere, and you'll need to press Connect Telegram again.
- Pages and files you send are passed to Anthropic's API for filing. Nothing is public: `/butler/` is marked noindex and shows nothing without signing in.

## Developing

```
npm install
npm test      # runs against a local Netlify Blobs server, with Claude and Telegram stubbed
```

`netlify dev` runs the whole thing locally. Telegram needs a public https address for its webhook, so test the bot on a deploy preview or the live site.
