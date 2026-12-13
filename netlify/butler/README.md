# Butler

Share anything to a Telegram bot and find it filed in Notion. Links, screenshots, photos, receipts, PDFs, voice notes, locations and notes to self all work. Each one is saved to a Notion database straight away. Then Claude reads it, works out what it is, gives it a clear title and a short summary, picks out the useful details (totals, dates, places, prices) and files it under a category.

```
Any app → Share → Telegram bot → Netlify function → Notion database "Butler"
                                        │
                                        └─ Claude reads the link, image or PDF and fills in the details
```

## What you get in Notion

A database called **Butler**, created for you inside a page you choose. Each entry has:

| Property | What's in it |
|---|---|
| Name | A clear title: the article, product, place or merchant |
| Status | Filing → Inbox → Done (or “Couldn’t file”) |
| Category | Read later, Watch, Listen, Buy, Receipts, Places, Recipes, Events, To-do, Ideas, Reference, Notes |
| Summary | One or two sentences, written by Claude |
| Why | Your reason, taken from your caption (“for Sam”) |
| Tags | A few tags to help you find it |
| Link | The link you shared |
| Due | When you asked to be reminded, or the event date |
| Amount, Currency | Receipt totals and product prices |
| Saved | When you shared it |

Inside each entry: the photo or file you shared, your original message, and any details such as an address or booking reference.

Useful views to add in Notion: **Inbox** (Status is Inbox, grouped by Category), **Reading list** (Category is Read later), **Receipts** (Category is Receipts, with the Amount column set to show the sum) and **Coming up** (Due is on or after today, as a calendar).

## Set-up (about 15 minutes)

1. **Notion integration.** Go to notion.so/profile/integrations and choose **New integration**. Pick your workspace, keep the type as Internal, and save. Copy the **Internal Integration Secret**.
2. **Notion page.** Create a page for the butler (for example, “Butler”). In its ••• menu, choose **Connections** and add your integration. Copy the page's link.
3. **Telegram bot.** In Telegram, message @BotFather, send `/newbot` and follow the steps. Copy the token.
4. **Netlify environment variables** (Site configuration → Environment variables):

   | Variable | Value |
   |---|---|
   | `ANTHROPIC_API_KEY` | An API key from console.anthropic.com |
   | `NOTION_TOKEN` | The integration secret from step 1 |
   | `NOTION_PAGE_ID` | The page link from step 2 (the whole link is fine) |
   | `TELEGRAM_BOT_TOKEN` | The token from step 3 |
   | `BUTLER_SECRET` | A long random string. Run `openssl rand -hex 32` to make one. |
   | `BUTLER_MODEL` | Optional. Defaults to `claude-opus-5-5`. `claude-haiku-5-5` costs about 40× less per item. |
   | `BUTLER_TIMEZONE` | Optional. Defaults to `Europe/London`, for words like “Friday”. |

5. **Deploy**, then open `https://<your site>/api/butler/setup?key=<BUTLER_SECRET>`. It checks each setting, creates the Butler database in your page and connects the bot. Run it again any time: it's safe to repeat.
6. **Claim the bot.** Send it any message. It replies with your Telegram ID. Add that as `TELEGRAM_OWNER_ID`, then redeploy. From then on the bot only answers you.
7. **Make sharing one tap.** Pin the bot's chat in Telegram. On iPhone, recent Telegram chats appear at the top of the share sheet.

## Using it

- **Share anything** to the bot. Add a caption to say why (“for Sam”, “remind me Friday”).
- **Closing lots of tabs:** in Safari's tab overview, long-press a tab group and choose **Copy Links**, then paste the list into the bot. Each link becomes its own entry.
- **The bot replies** with what it filed, plus **Mark done**, **Delete** and **Open in Notion** buttons. Deleted entries go to Notion's trash.
- **Reply** to any of the bot's messages to add a note to that entry.
- **Search and browse** in Notion.

## How it works

| File | What it does |
|---|---|
| `netlify/functions/butler-telegram.mjs` | Telegram webhook. Answers straight away and files in the background. |
| `netlify/functions/butler-sweep.mjs` | Every 5 minutes: files anything left in “Filing” (the end of a long list of links, or if Claude was briefly unavailable) |
| `netlify/functions/butler-setup.mjs` | The one-time set-up page |
| `netlify/butler/notion.mjs` | Creates the database and reads and writes entries |
| `netlify/butler/ai.mjs` | Asks Claude to file an entry (structured output) |
| `netlify/butler/link.mjs` | Reads web pages: title, description, main text, recipe and product data |

Each entry is saved to Notion before Claude sees it, so nothing is lost if a step fails. Files go into Notion through its upload API. If Notion won't take a file (free workspaces allow up to 5 MB), the entry is still saved and filed, with a note saying the file stayed in Telegram.

## Costs

- **Notion:** the free plan works.
- **Telegram:** free.
- **Netlify:** personal volumes should fit within the included allowance, but check your plan.
- **Claude:** billed per item. With Opus 5.5 at low effort, a typical link or screenshot should cost around 2 to 4p; long PDFs cost more.

## Privacy

- Only your Telegram account can use the bot, and the webhook checks a secret that only Telegram knows.
- The set-up page needs your `BUTLER_SECRET`.
- Shared pages and files are sent to Anthropic's API to be filed, and stored in your Notion workspace.

## Developing

```
npm install
npm test   # an in-memory Notion and Telegram, and canned filing: no accounts needed
```

Telegram needs a public https address for its webhook, so test the bot on a Netlify deploy preview or the live site. Run the set-up page on whichever address you're testing: the bot follows the last one you ran it on.
