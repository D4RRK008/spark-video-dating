# VYBE.TV — 18+ live video dating (prototype)

Random cam-to-cam speed dating for adults. Users are matched by gender preference and age range,
video and audio go peer-to-peer over WebRTC, and the Node server handles only matchmaking and signaling.

    npm install
    npm start          # http://localhost:3000

Requires Node 22+ (uses the built-in `node:sqlite`). Data is stored in `spark.db` (set `DB_PATH` to change it).

## Features
- Accounts: sign up with email, password and date of birth (18+ enforced on the server); log in/out; delete account
- Passwords hashed with scrypt; sessions are httpOnly cookies, and only a hash of each token is stored
- Profiles, likes, matches, blocks and reports are saved in SQLite, so they survive restarts
- 18+ age gate (date of birth, checked again on the server) and community rules users must accept
- Matching on mutual gender/age preferences; recent partners and blocked users are never re-matched
- Cameras start **hidden** with every new person (the video track is disabled before it leaves the device)
- Text chat, mic toggle, Next and Stop
- Like: when both people like each other, it's a match
- Report & block (reasons include "looks under 18"); reports are saved to the database
- Auto-suspend: 3 different people reporting someone (or 2 reporting "looks under 18") suspends that account until a moderator reviews it

## Matches, messages and video calls
- **Matches & messages** (menu): everyone you matched with, newest conversation first, with unread counts and who's online.
  Text chat with any match; messages arrive instantly while the app is open.
- **📹 Call** in a conversation rings the other person (incoming-call screen with Answer / Decline, for 30 seconds).
  Calls are "Private call" video dates: cameras start hidden, gifts work, and they follow the no-nudity rules.
- **⋯** in a conversation: view profile, report (moderators can read the conversation), or unmatch (blocks for good).
- Limits: messages only between matches, up to 200 an hour per person.

## Site settings (edit the app from the Moderation page)
Moderation page → **Site** (also in the app's account menu under Admin → Site settings). Each box saves on its own
and has a Reset button:
- **Text:** app name (logo), tagline, sign-up intro, home screen text, announcement banner, community rules.
  "You are 18 or older…" and "Report anyone who looks underage…" are always shown.
- **Colours:** the main and second accent colours.
- **Token packages:** tokens, price (USD, $0.50–$999.99) and tag. Checkout charges the price saved here.
- **Gifts:** emoji, name and token price. Removed gifts are hidden; gifts already sent still show.
- **Premium:** price in tokens and length in days.
- **Live streaming:** viewers per stream (1–50).

Settings are stored in the database; `tokens.js`, `gifts.js` and the `SITE_BANNER` / `LIVE_MAX_VIEWERS` env vars
are only the defaults. Wording from the Terms' off-limits list is refused.

## Posts: photos and videos for sale
- **Posts** tab: a feed of photos and videos. ID-verified members tap **New post**, choose a photo (re-encoded as
  JPEG in the browser, max 2048px, which also strips location data) or a video (MP4, WebM or MOV, up to
  `POST_MAX_MB`, default 60), add a caption and a price in tokens (0 = free), and confirm the posting rules.
- **Every post is reviewed first** (Moderation page → **Posts**). Approve, decline (the file is deleted and the poster
  sees the reason) or later remove. Card networks require this pre-publication review for adult content.
- **Locked posts** show only a tiny blurred preview and an **Unlock for 🪙 N** button. The file itself is only sent to
  the poster, buyers, moderators, or everyone if free. Unlocking moves the tokens to the poster (shown in token history
  and on **My posts**, with sales and earnings per post).
- Members can report a post (the poster is then hidden for them). Suspended or banned members' posts are hidden;
  deleting a post or an account deletes the files. Captions with off-limits wording are refused.
- **Storage:** files are kept on the Render disk next to the database (`posts/`). Videos fill a 1 GB disk quickly:
  increase the disk in Render, or move media to object storage (S3 / Cloudflare R2) before this gets busy.
- Posters can't withdraw earnings yet (see payouts).

## Admin helper (Claude)
Moderation page → **✨ Helper** (also in the app's account menu). Type what you want changed, e.g. "make roses cost
8 tokens", "add a banner for the weekend sale" or "add a Fire play category to Extreme". The helper reads the current
settings and categories and proposes changes; **nothing is saved until you tap Apply** on each one, and the same checks
as the Site and Categories tabs apply (off-limits themes are refused). It can't change code, users, payouts or payments.

Setup: create an API key at console.anthropic.com (add a few dollars of credit), then in Render add
`ANTHROPIC_API_KEY` to the service's Environment. Without it the tab says the helper is off. Uses Claude Opus 5.6 by
default (`ASSISTANT_MODEL` to change); each message usually costs a few cents. Anthropic keeps API requests for up to
30 days. Chats are kept in memory for an hour and aren't stored.

## Editing categories
Moderation page → **Categories** (also in the app's account menu under Admin): add, edit, remove and restore the
categories for video dates and live streams, grouped under sections such as Chat, Bodies, Kinks & fetishes and
**Extreme**. Changes show in the app straight away. Extreme categories are always 18+ Explicit. Names or
descriptions with themes from the Terms' off-limits list (minors and age play, incest or step-family, non-consent,
animals, intoxicated or sleeping people, scat, blood and similar) are refused. `categories.js` only seeds the list
the first time the app starts; after that the list lives in the database.

## Live streaming
- **Live** tab: everyone streaming right now, with title, category and viewer count (a red badge shows how many).
- **Go live**: title + category (18+ Explicit categories need the streamer to confirm everyone on camera is 18+ and
  has agreed). Only ID-verified members can stream or watch, and viewers confirm the 18+ rules for explicit streams.
- Viewers chat, send gifts (tokens go to the streamer; the gift pops up for everyone), report or leave. Streamers can
  mute their mic or hide their camera, **Remove** a viewer for the rest of the stream, and end it.
- Reports from a stream show as "Live stream" on the Moderation page. Suspending or banning someone ends their stream.
- **How it works / limits:** video goes straight from the streamer's browser to each viewer (WebRTC), so it costs
  nothing to run but uses the streamer's upload for every viewer. Each stream is capped at `LIVE_MAX_VIEWERS`
  (default 10, max 50). For bigger audiences, move streaming to an SFU service (LiveKit, Cloudflare Calls, Agora);
  the chat, gifts and moderation code stay the same. Streams aren't recorded.

## Profiles: photos and interests
- **Photo:** a square photo of your face. The AI checks there is exactly one clear face (otherwise it asks for another)
  and flags faces that look under 18. **Every photo waits for a moderator** before anyone else sees it; until then
  the old one (if any) stays. Photos are only shown to logged-in members.
- **Interests:** up to 5 from the list in `interests.js`, shown on profiles.

**Video dating is random and anonymous.** Start matching pairs you with a random person waiting in the same
category whose gender fits both people's "looking for" setting (never someone you blocked, or the person you just left).
The age range in profiles doesn't filter matches.
Neither side sees the other's name, photo or profile until they like each other and match.

## Premium
- Paid with tokens: **300 tokens for 30 days** (change it in `tokens.js`). It doesn't renew automatically.
- Perks: see **who liked you** and like them back for an instant match; a 👑 badge on your profile. Everyone sees how many people liked them.
- Moderators can give or end Premium from the Users tab.

## Install as an app, and notifications
- VYBE.TV is a Progressive Web App: Android and desktop Chrome show **Install the app** in the menu; on iPhone
  the same tile explains Safari's **Share → Add to Home Screen**.
- **Notifications** (Account → Notifications, or the banner on the menu): new messages, matches and incoming or missed
  calls. They never include message text. On iPhone they need iOS 16.4+ and the app installed to the Home Screen.
- Keys are created automatically and saved next to the database (`.vapid.json` on the Render disk). To pin them,
  set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (and optionally `VAPID_SUBJECT`, a `mailto:` or `https://` contact).
  Changing keys turns notifications off for everyone until they turn them on again.
- The staging site has no disk, so its keys change on each deploy: turn notifications on again after deploying there.

## Moderation page
`/admin.html`, unlocked with `ADMIN_KEY` (owner accounts also get a **Moderation** tile in the menu). Tabs:
- **ID checks**: approve, ask to retry, reject, or ban if under 18.
- **Reports**: open reports grouped by person, most serious first, with the conversation for reports made from
  messages. Dismiss, suspend, ban or reactivate.
- **Photos**: approve or decline new profile photos.
- **Users**: search by email, name or ID; see reports, tokens and Premium; suspend, ban, reactivate, adjust tokens,
  give Premium, remove a photo.

API (send the key as the `x-admin-key` header): `GET /admin/summary`, `GET /admin/reports`,
`POST /admin/reports/:userId/dismiss`, `GET /admin/users?q=`, `GET /admin/users/:id`,
`POST /admin/users/:id/status` with `{"status":"active"|"suspended"|"banned"}`, `POST /admin/users/:id/premium` with `{"days":30}`,
`GET /admin/photos`, `POST /admin/photos/:userId` with `{"decision":"approve"|"reject"}`.

## Categories
People pick a category before video dating and are only matched within it. The list is in `categories.js`
(edit it to rename, add or remove categories):

| Category | Content |
|---|---|
| 💬 Just chatting | Clothes stay on |
| 😏 Flirty | Suggestive, no nudity |
| 🔥 Spicy (18+ Explicit) | Nudity and sexual content allowed |
| ⛓️ Kink-friendly (18+ Explicit) | Kinks and fetishes, limits discussed first |

- Explicit categories need a 3-point consent checklist each session, and the server refuses to match anyone in one
  without it. Cameras still start hidden with each new person.
- In no-nudity categories, "Nudity or sexual content" is a report reason; every report records its category.
- `EXPLICIT_CATEGORIES=off` hides the explicit categories (for example if a payment provider or app store requires it).

## Tokens and gifts
- People buy tokens (packages and prices in `tokens.js`) from **Menu → Tokens & gifts**, or right inside the gift
  window when they run out.
- **Gifts** (🌹 Rose 5 tokens up to 👑 Crown 2,000; the list and prices are in `gifts.js`) can be sent during a video
  date with the **🎁 Gift** button (a big animated gift pops up for both people) or in a conversation with 🎁 next to
  the message box. The gift's tokens go to the person who receives it.
- Every token movement is recorded in the `token_ledger` table, and gifts move tokens all-or-nothing.
- Support API: `GET /admin/orders`; `POST /admin/users/:id/tokens` with `{"amount": 50, "note": "refund"}` (negative removes).
- Tip menus and custom tips were removed. Older tips still show in people's token history.

**Payments.** `PAYMENTS_PROVIDER` controls buying:
- `off` (default; production): the packages show "coming soon".
- `test` (the staging site): no money is charged and tokens are free.
- `stripe`: Stripe Checkout. People are sent to Stripe's payment page and come back to the Tokens screen.

**Stripe setup** (try it on staging first with *test* keys, then production with live keys):
1. In the Stripe dashboard, **Developers → API keys**: copy the **Secret key** (`sk_test_...` or `sk_live_...`).
2. **Developers → Webhooks → Add endpoint**: URL `https://<your site>/api/payments/stripe/webhook`, events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
   `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`. Copy its **Signing secret** (`whsec_...`).
3. In Render, on the service: `PAYMENTS_PROVIDER=stripe`, `STRIPE_SECRET_KEY=...`, `STRIPE_WEBHOOK_SECRET=...`. Each
   site (staging and production) needs its own webhook endpoint and signing secret.
4. Test card on test keys: `4242 4242 4242 4242`, any future date, any CVC.

Tokens are credited only by the signed webhook, once per order, and only if the amount paid matches the order.
Refunds and disputes are logged but don't remove tokens automatically: use `POST /admin/users/:id/tokens` with a
negative amount. **Warning:** Stripe's rules don't allow sexually explicit services, and Stripe can close an account and
hold its balance. Adult sites usually use CCBill, Segpay, Epoch or Verotel; `payments.js` shows where another
provider plugs in (its webhook calls `completeOrder()`).

**Not built yet: cashing out.** Tokens people receive from gifts add to their balance and can be spent on gifts, but can't be
withdrawn as money. Paying people out needs ID verification of every earner, tax forms and a payout provider.

## ID verification
Before their first video date, everyone verifies a government photo ID (passport, driver's license or national ID):
they upload a photo of the ID and take a live selfie, and a moderator approves it.

- **Moderation page:** `/admin.html` (unlock with `ADMIN_KEY`); accounts in `ID_CHECK_EXEMPT_EMAILS` also get a **Moderation** link in the menu. It shows both photos, the date of birth they gave,
  and rough AI hints (does the selfie face match the ID face, age guess). Decisions: **Approve** (enter the date of
  birth printed on the ID; it replaces the one they typed), **Ask to retry** (with a note), **Reject**, or
  **Under 18 → ban**.
- **Privacy:** photos are encrypted (AES-256-GCM, key `ID_ENCRYPTION_KEY`) and deleted as soon as a moderator decides.
  Only the result, the ID type and the verified date of birth are kept.
- **Exempt accounts:** emails listed in `ID_CHECK_EXEMPT_EMAILS` (comma-separated) skip both the ID check and the AI
  age check. Set it in the Render dashboard; don't put emails in this repository.
- **Automatic triage (nobody is ever approved automatically):**
  - Unusable photos are sent straight back with a hint to retake them, and never reach a moderator: an ID photo
    that is too small or blurry, no face on the ID, no face or more than one face in the selfie, or a selfie
    taken from too far away.
  - The rest go into the queue with flags, most urgent first: AI age guess under 18, the same ID photo used by
    another account, ID and selfie faces look different, possible photo-of-a-photo selfie, AI age guess under 23,
    several submissions, AI checks did not run. Serious flags are shown in red.
  - Limits: 3 submissions a day, 5 in total (after that, contact support), and 10 retakes an hour.
- A verified ID also counts as passing the AI age check, so people only do one check. `ID_CHECK=off` turns it off.
- This is manual review. For large volumes or legal compliance, an ID-verification service (Persona, Veriff, Yoti,
  Onfido) can replace the upload step; it would set the same `id_check = 'verified'` result.

## AI face age check
Before their first video date, each person takes a live selfie. VYBE.TV's own server estimates their age from it
(the open-source [Human](https://github.com/vladmandic/human) library on TensorFlow.js; no third party sees the photo).

- Estimated **25 or older** (`AGE_CHECK_PASS_AT`) and no spoofing signals: passes automatically.
- Younger-looking, or possible photo-of-a-photo: they can retry, up to 3 tries a day, then it goes to a moderator.
- Estimated **under 16** (`AGE_CHECK_FLAG_BELOW`): straight to a moderator.
- No face, several faces, too far away: "try again" (doesn't count as a try).
- Video stays locked until the check passes. Only the selfie of someone sent for review is kept, in `age-review/`
  next to the database, and it's deleted once a moderator decides.
- `AGE_CHECK=off` turns it off.

Moderator API (with the `x-admin-key` header):
`GET /admin/age-checks` lists people waiting, with the AI's estimates; `GET /admin/age-checks/:id/photo` shows their selfie;
`POST /admin/age-checks/:id` with `{"decision":"pass"|"retry"|"fail"}` (fail bans the account).

**Limits:** age estimation is typically off by several years and works less well for some faces and lighting. The
spoofing checks are basic, so a determined person could get past them, for example with a video of an adult. Treat it as
a strong first filter, not legal age verification. Some places require ID-based checks (see below).

## Contact and legal pages
`/contact`, `/terms`, `/privacy` and `/refunds` (in `legal.js`), linked at the bottom of the sign-in screen, the menu
and the account screen; the sign-up checkbox links to the Terms and Privacy Policy. They read these Render settings, so
nothing personal is in the code:
- `SUPPORT_EMAIL`: the public contact address (until it's set, the Contact page points people to the Report button).
- `BUSINESS_NAME`: the legal name of whoever runs the site (default VYBE.TV).
- `BUSINESS_JURISDICTION`: the governing law, e.g. `the State of Texas, USA`.

They describe how the app actually works, but they are templates, not legal advice: have a lawyer review them.

## Before a public launch
- **Real age verification.** A typed birth date is not enough for an adult video site. Use an ID +
  selfie verification provider (e.g. Yoti, Veriff, Persona). Many places (UK, EU, several US states)
  require it by law.
- **Moderation.** Live video needs human moderators and automated nudity/minor detection.
  In the US, apparent CSAM must be reported to NCMEC.
- **Explicit content.** If explicit content is allowed, US 18 U.S.C. §2257 record-keeping and
  payment-processor rules apply. Talk to a lawyer.
- **TURN server** (e.g. coturn) so calls connect behind strict NATs, and **HTTPS** (browsers need it for cameras).
- **Email verification and password reset** (needs an email provider), and Postgres instead of SQLite if you run more than one server.

## Internal names
The app was first called Spark. Some internal names keep that name on purpose: the Render services
(`spark`, `spark-staging`), the database file (`spark.db`) and the login cookie (`spark_session`).
Renaming the services in `render.yaml` would make Render create new ones with an empty database, and renaming
the cookie would log everyone out.

## Deploy to Render
1. Push this folder to a GitHub repository.
2. In Render: **New → Blueprint**, pick the repository. It reads `render.yaml` and creates the web service with
   a 1 GB disk for the database (the disk needs a paid plan, Starter at about $7/month; on the free plan data is wiped on each deploy).
3. When it's live, open the `https://<name>.onrender.com` address on any computer or phone.
   Your moderator key (`ADMIN_KEY`) is in the service's **Environment** tab.
4. Optional but recommended: add a TURN service (e.g. Metered, Twilio or Cloudflare Calls) and set
   `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` so calls connect on mobile data and strict Wi-Fi.

## Test site (staging)
`render.yaml` also creates **spark-staging**, a free test copy that deploys from the `staging` branch and shows a
yellow "TEST SITE" banner. Its database resets on every deploy.

Workflow:
1. Make changes on the `staging` branch and push. They appear on the spark-staging site in a few minutes.
2. Try them out there (a phone and a second browser make a good two-person test).
3. When happy, open a pull request from `staging` into `main` on GitHub and merge it. Production then deploys.

The free plan sleeps after 15 minutes without visitors, so the first visit after a break takes about a minute to load.
