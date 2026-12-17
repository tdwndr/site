# Capture

Share anything to a Telegram bot and find it filed in Notion. Links, screenshots, photos, receipts, PDFs, voice notes, locations and notes to self all work.

Each item is saved to Notion straight away, with a record of when and how it was sent. Then Claude files it, either straight away or in batches (see [Filing modes](#filing-modes)). Filing:
- works out what the item is
- gives it a clear title and a short summary
- picks out the useful details (totals, dates, places, prices)
- labels it personal or work
- puts it in a collection when it belongs to a lasting theme, such as a trip or a project

The brief is in [BRIEF.md](BRIEF.md).

```
Any app → Share → Telegram bot → Netlify function → Notion: Items, Collections
                                                         ↑
                    Claude files it: through the API straight away (instant),
                    or once a day in a scheduled Claude Code task (batch)
```

## Filing modes

| | Batch (the default without a Claude API key) | Instant |
|---|---|---|
| Who files | A scheduled Claude Code task, every evening | The Claude API, as each item arrives |
| Cost | Covered by your Claude plan (it uses some of your usage allowance) | Billed per item, by the model you choose (Sonnet 5.5 by default) |
| In Telegram | A thumbs-up reaction on your message | The same |
| Until it's filed | The item already has its title, preview image, map pin and page text, with Status “To file” | — |

Batch mode is described in [BATCH.md](BATCH.md). To switch to instant filing, add `ANTHROPIC_API_KEY` in Netlify and redeploy.

## What you get in Notion

Set-up creates two databases inside a page you choose, plus an overview on that page.

### Items

Everything you send.

| Property | What's in it |
|---|---|
| Name | A clear title: the article, product, place or merchant |
| Status | Filing → To file (batch mode) → Inbox → Done or Archived, or “Couldn’t file” |
| Category | Read later, Watch, Listen, Wish list, Receipts, Places, Recipes, Events, To-do, Ideas, Reference, Notes |
| Area | Personal or Work |
| Collection | The collection it belongs to, if any |
| Summary | One or two sentences |
| Why | Your reason, taken from your own words (“for Sam”). Never guessed. |
| Why (guess) | When your words don't say why, a short guess at the reason. It's only ever a guess, and stays empty when Why is set. |
| Tags | A few tags to help find it |
| Link | The link you shared |
| Due | When you asked to be reminded, or the event date |
| Amount, Currency | Receipt totals and product prices |
| Sent | When you sent it, to the minute |
| Message | Your message or caption, exactly as you sent it |
| Comment | What you wrote when sharing it, if Telegram sent that as a separate message (see below) |
| From | For forwarded messages: who sent it first, and when |
| Offer | A discount, code, sale or closing date shown on the page, such as “20% off with code XMAS20”. Its end date, if shown, goes in Due. |
| Offer ends | When the offer ends, if the page says. The morning after, the offer is cleared and a line on the item says what it was, so it leaves On offer and the nudges. A price drop found by the price check has no end date and stays. |
| Next step | When something needs doing to make use of it, one short task, such as “Book a table before Friday” |
| Reminded | When it was last mentioned in a Telegram nudge |
| Source | Where it came from: the website, who forwarded it, or Photo, PDF, Voice note, Location or Note. Shown on the cards. |
| Session | Things sent within 10 minutes of each other share a session, such as “Sun 13 Dec 2026, 14:05” |
| Place | A pin on the map. Set only when the coordinates are known (see below). |
| Telegram message | Which message it came from. Used to match comments and replies; you can hide it. |
| Filed as | What filing chose: category, area and collection. Change any of them by hand and the next filing learns from it (see below). |
| Filed because | One line on what decided where it went, such as “Comment says it's for Sophie” |
| Resurfaced | When it was last brought back up in the weekly message |
| Archived because | Why it was archived: “The event has passed (2026-12-10)”, “bought it”, or the update that said so |
| Price checked, Stock | Wish list items: when the product page was last read, and whether it was in stock |

Inside each item:
- the photo or file you shared
- your original message
- any details such as an address or booking reference
- “Sent with” links to the other items from the same share, such as the other links in a list

Before the evening batch, items already get a rough category where there's a clear sign: a YouTube link is Watch, a Spotify link Listen, a product page Wish list, a recipe page Recipes. The batch decides for real.

A link you've saved before isn't saved twice. The item that has it gets a “Sent again” line with anything you wrote, and if you'd marked it done, it comes back to the Inbox.

Some shops turn away anything that isn't a browser. Then the page is read the way messaging apps read link previews, and failing that, from the Internet Archive's latest copy (marked as such, as prices may have changed; set `CAPTURE_ARCHIVE_FALLBACK=off` in Netlify to never ask the archive). If nothing works, the title comes from the address, and says so.

Items get a cover: the link's preview image, or the photo you sent. That's what the galleries show. Opening the set-up page again looks for any preview images that were missed.

### Comments, shares and sessions

These are three different things, from strongest to weakest:
- **Comment.** When you share a link or photo to Telegram and type something with it, Telegram sends two messages, one straight after the other. The text joins the item as its Comment, rather than becoming an item of its own. Filing treats it as the best clue to why you kept it.
- **Sent with.** Items from the same share, such as a list of links pasted at once.
- **Session.** Anything sent within 10 minutes. Filing sees it as loose context only, because things sent close together are often unrelated.

### Collections

Collections are themes that last, such as “Lisbon trip”, “Kitchen renovation” or “Gifts for Sam”.
- A collection starts when your words point to one (“for the Lisbon trip”) or when a second item shares a theme. When it starts, earlier unsorted items that fit are moved in.
- Each collection has an area, a running summary, an item count and the date something was last added.
- It takes its cover from its first item with a picture.
- Its page shows a gallery of its items.

Single passing items stay out of collections. Most things won't be in one, and that's fine.

### Learning from your corrections

If filing gets something wrong, fix it in Notion: change the Category or Area, or move it to another collection. Nothing else is needed. Each item remembers what filing chose (Filed as), so the next batch sees every item you changed, from what to what, and files similar things your way. The profile learns from them too.

In the first Sunday message of each month, a line says how much of last month's filing you changed by hand, against the month before, so you can see whether it's learning. It's left out when fewer than five things were filed.

### Suggestions

On Saturdays the batch looks over everything and keeps each collection's summary current.
- **Small changes are made straight away** and logged: older items moved into a collection that suits them, or a new collection started when older items share a lasting theme.
- **Big changes are suggested**, at most five at a time: merging, splitting, renaming or retiring a collection, or removing a duplicate. Nothing changes until you say so:
  - Sunday's message lists them with **Do it** and **No thanks** buttons, or
  - in the **Suggestions** database on your page, set Status to **Approved** (made within five minutes) or **Declined**.

It also notices patterns in what you've saved lately: "Three desk lamps saved in two weeks. The Anglepoise is the cheapest at £95; the other two are brass." At most two a week, only for three or more similar things, and only from what the items say. Sunday's message tells you once, with links to them.

A declined suggestion isn't made again. Merging moves the items and retires the old collection; retiring hides a collection without deleting anything; removing a duplicate moves its comments and notes to the one kept.

### Profile

A running set of inferences about you, built from what you save and when. It's used to file and guess better. It's never sent anywhere and never notifies you: it's a database on your Capture page, to read, correct or delete from whenever you like.

| Property | What it holds |
|---|---|
| Inference | One plain sentence, such as “Sophie: gift ideas” or “Saves shopping finds on Sunday evenings” |
| Kind | Interest, Preference, Habit, Project, Person or Work theme |
| Confidence | Low, Medium or High |
| Basis | What the evidence shows, in one line |
| Evidence | The items it rests on |
| First seen, Last seen | The dates of its earliest and latest evidence |
| Status | Current, Fading (nothing new for 45 days), Retired (120 days), or your own: Confirmed by you or Wrong |
| Your correction | Write here to correct it. Your words are taken as fact. |

Your word is final. Setting Status to **Wrong** stops it being inferred again, a **correction** is treated as fact, and **Confirmed by you** keeps its wording. To remove one, delete the row. Health, money, relationships and beliefs are recorded only as what you saved, never as judgements, and nothing is inferred about other people beyond how they relate to what you saved.

The evening batch updates it after filing, and each change goes in the Filing log. Views: **Current**, **By kind** and **Everything**.

### Views

Set-up adds these views. If Notion refuses one, set-up says so and everything else still works. You can add a missing view by hand.

| Where | View | Shows |
|---|---|---|
| Items | Gallery | Everything, newest first, as cards with covers |
| Items | By area | A board with Personal and Work columns |
| Items | Places | A map of everything with a place |
| Items | Coming up | A calendar of due dates. Empty until something has a reminder or an event date. |
| Items | Saved | A calendar of everything, on the day it was saved |
| Items | To do | Next steps still open, soonest first |
| Items | On offer | Open offers as cards, ending soonest first |
| Items | To file | What's saved but not yet filed |
| Items | To read | Unread “Read later” items |
| Items | Receipts | A table of receipts with amounts |
| Collections | Gallery | Collections as large cards, most recently added to first |
| Your page | Briefing | At the very top, in a blue box: what to act on now, to-dos, offers, what's coming up, suggestions waiting, one older thing worth another look, and what's new. Rebuilt after every batch and each morning. |
| Your page | To file | At the top: what's waiting for the evening batch |
| Your page | Overview | New this week, Collections, and Coming up |
| Your page | Filing log | A page with a short recap of each filing run: what each item became, anything not filed, profile changes and suggestions |
| Suggestions | Waiting, Everything | Suggested changes, and what became of them |

The Overview is found by its heading. To rebuild it, delete the “Overview” heading and its views, then run set-up again.

### Places on the map

A map pin needs exact coordinates. Claude never guesses them. An item gets a pin when you:
- share a location or venue from Telegram's attachment menu, or
- share a Google Maps or Apple Maps link that contains coordinates

A link from a Maps app's share button often has the coordinates in it.

## Set-up (about 30 minutes)

1. **Notion integration.** Go to notion.so/profile/integrations and choose **New integration**. Pick your workspace, keep the type as Internal, and save. Copy the **Internal Integration Secret**.
2. **Notion page.** Create a page to hold everything (for example, “Inbox”). In its ••• menu, choose **Connections** and add your integration. Copy the page's link.
3. **Telegram bot.** In Telegram, message @BotFather, send `/newbot` and follow the steps. Copy the token.
4. **Netlify environment variables.** Add these under Site configuration → Environment variables:

   | Variable | Value |
   |---|---|
   | `ANTHROPIC_API_KEY` | Optional. Only for instant filing: an API key from console.anthropic.com |
   | `NOTION_TOKEN` | The integration secret from step 1 |
   | `NOTION_PAGE_ID` | The page link from step 2 (the whole link is fine) |
   | `TELEGRAM_BOT_TOKEN` | The token from step 3 |
   | `CAPTURE_SECRET` | A long random string. Run `openssl rand -hex 32` to make one. |
   | `CAPTURE_MODEL` | Optional, instant filing only. Defaults to `claude-sonnet-5-5`. `claude-haiku-5-5` is cheaper still; `claude-opus-5-5` costs more. |
   | `CAPTURE_TIMEZONE` | Optional. Defaults to `Europe/London`. Used for Sent times, session labels and words like “Friday”. |

5. **Deploy.** Then open `https://<your site>/tools/capture/setup?key=<CAPTURE_SECRET>`. It checks each setting, creates both databases and their views, and connects the bot. You can run it again at any time; it won't duplicate anything.
6. **Claim the bot.** Send it any message. It replies with your Telegram ID. Add that as `TELEGRAM_OWNER_ID`, then redeploy. From then on the bot only answers you.
7. **Make sharing one tap.** Pin the bot's chat in Telegram. On iPhone, recent Telegram chats appear at the top of the share sheet.
8. **Batch filing only: schedule the filing.** In Claude Code, the **Capture** cloud environment needs two things:
   - a network secret for `api.notion.com` holding the Notion integration secret
   - the environment variable `NOTION_PAGE_ID`

   Then create a scheduled task in that environment that follows [BATCH.md](BATCH.md) once a day, in the evening. It runs in the cloud, so your computer doesn't need to be on.

## Using it

- **Share anything** to the bot. Add a comment to say why, for example “for Sam”, “for the Lisbon trip” or “remind me Friday”.
- **Close lots of tabs at once.** In Safari's tab overview, long-press a tab group and choose **Copy Links**, then paste the list into the bot. Each link becomes its own item, all in one session.
- **Nothing to read.** A saved message gets a thumbs-up reaction and nothing else. The bot only writes when something goes wrong, or when something needs your attention (below).
- **Nudges.** At 6:30am UK time, a short message if something is newly on offer, or an offer, event or task is due within three days. Each item is mentioned once, and again only when its date comes close. No message when there's nothing to say.
- **Find something.** Start a message with a question mark: `?font`, `?lamp sophie`, `?recipes miso`. `/find` works too. The answer lists the best matches, with links to Notion and to the original. It searches names, summaries, tags, your comments and reasons, and the site; a word like “recipes” or “podcast” narrows it to that kind. Say when to narrow it by date: `?recipes last month`, `?lamp in November`, `?fonts since October`, `?on Friday`, `?last 10 days`, `?receipts 2025`.
- **Wish list prices.** Every product on your wish list is checked about once a day. If its price drops (by at least 3% and at least £1) or it comes back in stock, that goes at the start of its Offer, ahead of any offer filed with it (which is kept), and the next morning's nudge mentions it once. The first check only notes the price, and a page that can't be read, or only an archived copy, is left alone.
- **Weekly message.** On Sunday evenings: how much was saved, new collections, what's worth acting on (to-dos, offers and dates in the next fortnight), a couple of older things worth another look, anything noticed, how much filing you corrected last month (first week of the month only), and any suggestions with buttons. Older things come from what you've saved more than a month ago and not marked done, preferring ones related to what you're saving now, and none comes up twice within three months.
- **Check the messages work.** Open the set-up page with `&try=weekly` or `&try=nudge` added to its address to send that message now. A test weekly message doesn't count as having mentioned anything.
- **Add a note.** Reply to anything you sent to add a note to that item.
- **Archiving.** Things that are done with are archived: they stay in Notion and in search, but leave To do, On offer, the nudges and the weekly message, and show in the Archived view. It happens three ways:
  - events are archived the morning after their date;
  - a reply that starts “bought it”, “ordered”, “booked”, “been”, “watched it”, “read it”, “finished”, “cancelled”, “don’t need” or similar archives the item you replied to;
  - a short message such as “bought the biscuit press” or “went to Dishoom on Saturday” is matched against what's saved. If filing is sure it's about one earlier item, it's added there as a note, that item is archived if the message says it's done with, and the message itself is archived rather than filed as something new.

  Set Status back to Inbox in Notion to undo one.
- **Browse** in Notion. Start from the Overview, or open a collection.

## How it works

| File | What it does |
|---|---|
| `netlify/functions/capture-telegram.mjs` | Telegram webhook. Answers straight away and files in the background. |
| `netlify/functions/capture-sweep.mjs` | Runs every 5 minutes. Files anything left in “Filing”, such as the end of a long list of links, or items from a moment when Claude was unavailable, and makes suggestions approved in Notion. |
| `netlify/functions/capture-setup.mjs` | The set-up page |
| `tools/capture/src/notion.mjs` | Creates the databases, and reads and writes items, sessions and collections |
| `tools/capture/src/profile.mjs` | The profile: lists the evidence for the batch, and writes its updates (`npm run profile:list`, `profile:apply`) |
| `tools/capture/src/search.mjs` | Search from Telegram, including dates such as “last month” |
| `tools/capture/src/prices.mjs` | Watches wish list prices and stock (`netlify/functions/capture-prices.mjs`, every six hours) |
| `tools/capture/src/suggest.mjs` | The Saturday review: summaries and suggestions (`npm run review:list`, `review:apply`), and making a suggestion once approved |
| `tools/capture/src/digest.mjs` | The morning nudge and the weekly message (`netlify/functions/capture-nudge.mjs`, `capture-weekly.mjs`) |
| `tools/capture/src/views.mjs` | Creates the galleries, board, map, calendar and overview |
| `tools/capture/src/filing.mjs` | Saves, then files: covers, places, collections |
| `tools/capture/src/rules.mjs` | The filing rules and the shape of a filing, shared by both modes |
| `tools/capture/src/ai.mjs` | Instant mode: asks the Claude API to file an item (structured output). Claude also sees the item's session, the existing collections and recent unsorted items. |
| `tools/capture/src/batch.mjs` | Batch mode: `npm run batch:list` gathers waiting items for the scheduled task, and `npm run batch:apply` writes its filings to Notion |
| `tools/capture/src/link.mjs` | Reads web pages (title, description, preview image, main text, recipe and product data), with fallbacks for sites that turn the bot away, and maps links |

Reliability:
- Each item is saved to Notion before Claude sees it, so nothing is lost if a step fails.
- Covers, collection pages, “Sent with” links and views are best effort. If one fails, filing still completes.
- Files go into Notion through its upload API. If Notion won't take a file (free workspaces allow up to 5 MB), the item is still saved and filed, with a note saying the file stayed in Telegram.

## Costs

- **Notion:** the free plan works.
- **Telegram:** free.
- **Netlify:** personal volumes should fit within the included allowance, but check your plan.
- **Claude:**
  - Batch mode is covered by your Claude plan and uses some of its usage allowance. The daily run uses Sonnet, and only Saturday's profile and review use Opus. Each item carries at most 4,000 characters of its page into the batch.
  - Instant mode is billed per item. It uses Sonnet 5.5 by default; set `CAPTURE_MODEL` to change it. Long PDFs cost more.
  - Reading pages, search, price checks, nudges and the weekly message use no model at all.

## Privacy

- Only your Telegram account can use the bot, and the webhook checks a secret that only Telegram knows.
- The set-up page needs your `CAPTURE_SECRET`.
- When a site refuses to serve a page, its address (only the address) may be looked up at the Internet Archive. Set `CAPTURE_ARCHIVE_FALLBACK=off` to stop that.
- Shared pages and files are stored in your Notion workspace, and read by Claude to be filed: through the API in instant mode, or in your Claude Code task in batch mode.
- In batch mode, the Notion secret is stored in the Capture cloud environment as a network secret. Your other Claude Code sessions can't use it.

## Developing

```
npm install
npm test   # an in-memory Notion and Telegram, and canned filing: no accounts needed
```

Telegram needs a public https address for its webhook, so test the bot on a Netlify deploy preview or the live site. Run the set-up page on whichever address you're testing: the bot follows the last one you ran it on.
