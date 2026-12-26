# Stock Explorer AI

Built from SEAI FRD/SDD v2.3 and the Simple/Advanced UX baseline. **Slice 1: SYNTHETIC_DEMO simulation.** Fictional prices, virtual money, no broker code of any kind exists in this repo.

```
npm start      # http://127.0.0.1:8070 (local only)
npm test       # 147 tests, node:test, no dependencies
```

Stack: Node 22.5+ with zero npm dependencies (`node:http`, `node:sqlite`), vanilla JS UI. The SDD proposes Python/FastAPI, Next.js and Postgres; this machine has no Python or native build tools, so those are deferred (the engine contract is portable).

## How the app is organised

Four areas, so pretend money and real money can never be mistaken for each other. The sign of which one you are in is the banner colour, shown on every page.

| Area | What it is | Banner |
|---|---|---|
| **Today** | The front door: is everything healthy, what is switched on, the paper run against holding, what the practice account holds, what happens next, what just happened. It says "Checking" until its data has arrived, never "healthy" for something it has not looked at. | grey |
| **Lab** | Everything with pretend money, as sections: **Paper run** (real prices, no orders), **Research** (does the scoring predict anything, data sources, the reset), **Practice account** (Trading 212 practice money: broker check, automatic orders, instrument check), **Simulator** (the fictional engine, with its own overview, portfolio, ideas, performance, decisions, models, runs and controls) and the **Go-live checklist**. | teal, amber, purple |
| **Live** | Real money. Locked. A locked door with the design of what will sit behind it (planned, not built). | coral |
| **Settings** | Sign in, the stop button explained, phone alerts and the fixed limits. | grey |

- **Phone:** the four areas are a bottom bar and the Stop all trading button floats just above it. Section tabs scroll sideways. The header is about a third of what it was.
- **Old bookmarks** still work: `#home`, `#portfolio`, `#ideas`, `#performance`, `#decisions`, `#models`, `#practice`, `#real` and `#safety` redirect to their new homes.
- **Go-live checklist** (`src/golive.js`): 10 measured items from the system's own records (20 weekdays of automatic orders with no halt, 3 complete practice round trips with nothing unknown, 3 shares certified for buy and stop, the instrument check passed for each, a phone alert test in 30 days, Stop all trading used and cleared again, 60 paper sessions, the price feed agreeing with real practice fills (at least 10 compared, none outside the day's range, under 0.5 percent average gap at the open), the paper run at least level with holding everything equally, and a signal check of supports or weak) plus 6 owner statements (Trading 212 terms, account type, a licensed data feed, the most you accept losing, Live as a separate deployment, propose and approve to start). Thresholds are fixed in the code. Passing every item unlocks a next step, which is a separate live deployment that does not exist. **No real-money code exists in this app, by design.**

## What is built

| Area | Where | Requirements touched |
|---|---|---|
| Seeded fictional UK and US market, FX, fundamentals with publish lag | `src/engine.js` `genData` | FR-056, SIM-002 |
| 20 signals, 4 rule models + learned forecast, regime ensemble, rank not probability | `scoreDay` | FR-005/006/096/097 |
| Policy ceilings and the SDD 9.1 sizing formula (worked example is a test) | `POLICY`, `sizeQty` | FR-009/010/037 |
| Next-open fills, spread, slippage, 0.15% FX fee, 0.5% stamp duty, gap-through-stop | `fill`, `checkStop` | FR-061/062, SIM-003/006 |
| Integer-pence balanced cash ledger, reservations, no negative cash | `post`, `checks` | FR-063, NFR-028 |
| Decision journal with reason codes, input fingerprints | `log` | FR-067/043 |
| Pause, emergency stop, 7% drawdown latch, 1.5% daily loss stop | `control`, `stepDay` | FR-018, section 9 |
| Run lifecycle, fork, export with SIMULATED watermark, atomic checkpoint | `src/server.js` | FR-060/068/072 |
| Metric registry + `GET /api/v1/metrics/{id}/explanation` | `src/metrics.js` | FR-092/093/094/095 |
| Versioned glossary, CI test fails on unknown `?` key | `src/glossary.js` | FR-077/078/082 |
| 8 screens, Simple and Advanced, hover/tap/keyboard help, dialog | `public/` | FR-089/090/099 |

## Broker demo layer (built, not wired into the simulator)

`src/broker.js` is a Trading 212 **DEMO only** adapter plus the execution state machine. The adapter throws at construction for any host except `https://demo.trading212.com/api/v0`, so a live URL cannot be configured. No live code path exists. Endpoint and field names were checked against Trading 212's published OpenAPI file; the API is beta and order placement is **not idempotent**.

- Intent row is saved before the call (state SUBMITTING), then exactly one POST. No automatic retry, ever.
- Timeout, network error, 408, 5xx or an unreadable reply means **UNKNOWN**: related tickers are blocked, `reconcile()` reads active orders and history to find the order, and if it is not found only the owner can clear it with `ownerResolve`.
- 429 is rejected once and delays the next order. Limit and stop orders are spaced 2 seconds apart.
- A crash while SUBMITTING becomes UNKNOWN on `recover()`. Duplicate or concurrent submits with one key make one POST.
- Nothing is sent unless `TYPE:TICKER` is in the certified set (default empty, so fail closed).
- An open broker order we did not send halts trading until the owner acknowledges it. Resume needs zero UNKNOWN and a clean reconcile.
- `src/broker-fixture.js` is a fault injecting fake broker; 13 tests cover the cases above. `node scripts/demo-check.js` with `T212_DEMO_KEY` and `T212_DEMO_SECRET` does a read only credential check.

### Fill and stop lifecycle (`src/lifecycle.js`)

- `enter()` saves the stop price first, checks the broker's `availableToTrade` covers the order, then sends one BUY LIMIT.
- `sync()` reconciles, records fills (partial included), then keeps one live stop for exactly the filled, unsold shares. Growing fills cancel the old stop and place a new one on the next pass, because the cancel reply is a bare 200 and is not trusted.
- Stops are the only orders allowed while halted. Any uncovered position, rejected stop or unknown stop halts new entries (`UNPROTECTED_POSITION`); the system never clears that itself.
- Broker positions must equal our filled buys minus sells, or trading halts (`POSITION_MISMATCH`). That includes anything bought by hand, so use an empty practice account. A fill can briefly show in orders before positions, which would halt; the owner clears it with `clearHalt()`.
- `exit({entry, price})` closes a position on purpose. `sync()` cancels the stop, waits until the broker shows it gone, sends a SELL LIMIT for the shares still held, and records the sale against the entry so the stop is not placed again. A refused or expired sell goes back to FAILED and the stop is replaced for whatever is left. While exiting, the shares are bare for a pass or two; a timeout on that window is not built yet.
- 41 tests run against `broker-fixture.js` (now with partial fills, positions, cash and a refusal to sell unowned shares). The fixture is my model of the API, not proof.

The Safety controls screen has a Practice broker panel (`GET /api/v1/broker`, `POST /api/v1/broker/sync`, `POST /api/v1/broker/clear-halt`). It exists only when `T212_DEMO_KEY` and `T212_DEMO_SECRET` are set, `T212_CERTIFIED` lists the allowed `TYPE:TICKER` pairs, and no route or button places a new buy.

Proven on the real practice account (`scripts/demo-cycle.js`, 2026-10-31): place a resting limit buy, recognise it as ours with no halt, cancel it (the API returns a bare 200, so the reply is not trusted), and record it closed. Active order reads are limited to 1 per 5 seconds and are now paced. **Not yet proven live:** a fill, the stop placed after a fill, partial fills, and stop triggering.

Not yet done: a BROKER_DEMO run mode in the UI and engine (needs a quote source, since the API file has no quote endpoint), running the cycle against the real practice account, certifying each instrument, and cash-ledger reconciliation beyond the pre-order check.

## Sign-in (`src/auth.js`)

Single owner, password plus a six digit authenticator code (RFC 6238, tested against the published vectors), scrypt password hash, eight one-use recovery codes, 12 hour server-side sessions (`HttpOnly`, `SameSite=Strict`, `Secure` behind https), five failures per address (30 overall) lock for 15 minutes, a code works once. Clearing a broker halt asks for a fresh code every time. Node built-ins only.

1. In your own terminal run `node scripts/auth-setup.js`. It asks for a password (hidden) and prints three variables, the key for your authenticator app and the recovery codes. It writes nothing to disk.
2. Scan the QR code it draws with your authenticator app. Then set `AUTH_PASSWORD_HASH`, `AUTH_TOTP_SECRET`, `AUTH_RECOVERY_HASHES` on the server. With them set the old `SITE_PASSWORD` is ignored.
3. The server **refuses to start** on a public address without `AUTH_*` or `SITE_PASSWORD`, and refuses to hold `T212_DEMO_KEY` on a public address without `AUTH_*`.

The setup script draws a QR code in the terminal (black on white, whatever your theme) for the authenticator app to scan, and prints the typed key as a fallback. The QR encoder is a dev dependency (`qrcode-generator`) used only by `scripts/`; the server stays dependency free. A test decodes the code with a second library (`jsqr`) and checks it returns the exact setup link.

Not built: changing the password or key without redeploying, more than one user. `/health` stays open.

## Market data (`src/marketdata.js`)

Daily bars from Yahoo Finance's unofficial chart endpoint, for the **practice phase only**: no licence for live trading, and it can change or block without notice. Replace with a licensed feed before real money.

- Pence become `GBX`; plain GBP and anything else is refused. The day in progress is dropped.
- A symbol with any issue is refused with the reason: too few bars, stale, null or non-positive prices, inconsistent high/low, a jump over 50 percent, a gap over 10 days, no volume, wrong instrument type.
- Each result carries source, fetch time and a hash of the raw reply. `crossCheck()` compares the last close with a broker price in the same unit.
- Close is split adjusted but not dividend adjusted. UK Trading 212 tickers are not mapped yet (certify them first).
- `node scripts/data-check.js AAPL VOD.L` checks the live feed. 48 tests, including two saved real replies.

## Real prices, paper money (`src/shadow.js`, SHADOW_FORWARD)

The same engine on five years of real daily prices for 67 large, long listed US shares and 31 FTSE 100 shares across ten sectors (the list is in `src/shadow.js`) with a pretend £3,000. **The module imports no broker code and a test enforces that.** Screen: Real prices.

- **Fetch** (button, at most once per 5 minutes) pulls five years of bars and the pound-dollar rate, three requests at a time, retrying temporary refusals (429, server errors, timeouts) up to three times; a failed price check is never retried. All or nothing: one failed check on any share stores nothing, so a delisted or renamed share would stop the run until the list is edited.
- **Forward only:** the first run starts on the latest finished session, so no past trades are invented. Each later fetch steps every new session once: yesterday's queued buys fill at the real next open (spread 4 basis points assumed, slippage, the 0.15 percent exchange fee), stops are checked against the real high and low, then new decisions are made and queued.
- **Reproducible:** bars are stored append only, with a fingerprint of each fetch. If the feed later revises stored history (a split, a correction) the update is refused with `DATA_REVISED`, and the owner must delete and start again (needs a fresh code when sign-in is on).
- **A finished session** appears the next calendar morning (a bar for today is dropped as unfinished), so fetch each morning.
- **Chart only:** there is no company accounts data, so quality and value models are off. Scores come from price trend and chart signals; the learned forecast trains on the real history and is shown as off when it fails validation (it currently does: score -0.03).
- **Benchmark (Real prices screen, "Against holding everything equally"):** the paper portfolio against buying all 67 shares equally on the first day and holding them (no trading costs, no portfolio rules), as a chart and a table: change since the start, difference, worst fall from a high, and the average share of the portfolio in shares. All figures are computed on the server (`compare()` in `src/shadow.js`, tested on hand worked numbers) and the page only displays them. Fewer than 20 sessions shows a warning that it says very little. The portfolio keeps cash when nothing qualifies (at most 60 percent in shares), so it normally trails in a rising market; the question the comparison answers is whether the engine adds anything over simply holding the same shares.
- Not built: UK shares (need certified Trading 212 tickers) and dividends (close is not dividend adjusted).

### Automatic practice orders (`src/autotrade.js`)

Mirrors the paper portfolio's daily decisions onto the Trading 212 **practice** account. Imports no broker adapter itself: it is given a `Lifecycle`, which can only reach the demo endpoint.

- **Locks:** (1) demo keys must be set, (2) the server must have `AUTOTRADE_ALLOWED=yes`, (3) it starts **off** and the owner switches it on (a fresh authenticator code when sign-in is on). Switching off never needs a code.
- **Only certified instruments:** each paper decision for `SYMBOL` maps to `SYMBOL_US_EQ` and is sent only if `LIMIT:SYMBOL_US_EQ` and `STOP:SYMBOL_US_EQ` are in `T212_CERTIFIED`. Certify one proven share at a time.
- **Caps:** `AUTOTRADE_MAX_ORDER_GBP` (default 250) per order and `AUTOTRADE_MAX_NEW_PER_DAY` (default 3). Nothing is placed while trading is halted, while any order result is unknown, if the paper data is more than 4 days old, or for decisions older than the latest paper session. Each decision is acted on once (stored), so repeating a pass is harmless. Temporary blocks (no cash confirmation, halt) are retried; permanent ones are recorded once.
- **Timing:** weekdays 13:00 to 14:25 UTC (just before the US open), buys are sent as day limit orders at the engine's limit, one session after the decision, which is when the paper portfolio fills them. Paper exit decisions become marketable limit orders 3 percent under the last close, after the stop is cancelled and the broker shows it gone.
- **Protection always runs:** the sync pass (reconcile, record fills, place or repair stops, drive exits, check positions) runs every 5 minutes while the US market is open and hourly otherwise, **whether or not new orders are allowed**, so stops are never left unattended. A fill can leave a short window before its stop is placed (up to 5 minutes).
- **Serial:** every broker pass, from a button or the schedule, runs strictly one after another.
- **Screen:** Safety controls shows the switch, limits, a paper against practice share count (differences are shown in red; they are expected because the practice account fills at real prices with its own stops) and, in Advanced, the activity log.
- **Not known yet, to be learned on the practice account:** whether day orders placed before the open fill at the open as the paper model assumes, rejected orders, partial fills, and Trading 212's rules on automated use. The practice account shows execution friction; it is not evidence of an edge.

### Price feed against real fills (`src/feedcheck.js`)

The data feed (Yahoo, unofficial) is practice-only and must be replaced by a licensed one before real money. This is the free first step toward choosing: every practice order that fills has its real fill price kept (averaged per order from the broker's history, with its time), and is compared with the feed's stored bar for that New York day.

- **Inside the range:** was the fill between that day's feed low and high (0.2 percent tolerance)?
- **At the open:** if it filled in the first ten minutes after the 09:30 New York open (found correctly in both winter and summer), how far was it from the feed's opening price? Mean absolute gap, mean signed gap and worst gap are reported.
- **Pending:** the feed's bar for a day appears the next morning, so fresh fills wait.
- Screen: Lab, Research, "Does the price feed agree with real fills?" (a row per fill in Advanced). Route: `GET /api/v1/feedcheck`.
- Checklist: one measured item (at least 10 fills compared, none outside the range, under 0.5 percent average gap at the open) and one owner statement that the price data comes from a licensed provider.
- Next step when a provider is chosen: fetch the same shares from it daily alongside Yahoo for a few weeks and compare closes before switching, so the paper run, benchmark and signal check keep their continuity.

### Instrument check (`src/instruments.js`)

Asks the practice broker for its instrument list (one read only request, limited to 1 per 50 seconds, needs the API key's **metadata** permission) and checks each of the 67 shares against the ticker we assume, `SYMBOL_US_EQ`: it exists, it is a stock, it is quoted in dollars. A different short name or a company name sharing no word with ours is flagged (a different company name blocks; a different short name is only a note). Other listings of the same short name are shown, never chosen automatically. The API reports no minimum order size, so none is checked. Results are stored per share.

- **Screen:** Safety controls, under the practice broker panel, "Check the shares exist at the broker". Or run `node scripts/instruments-check.js` with the demo keys in your own terminal.
- **First real run (practice account, 18,558 instruments): 59 of 67 passed.** It found one genuine problem and seven false alarms. Genuine: Trading 212 still lists Meta under its old ticker `FB_US_EQ` (short name META), so `META_US_EQ` does not exist and an order would have been rejected; `TICKERS` in `src/instruments.js` now maps META to `FB_US_EQ` (certify `LIMIT:FB_US_EQ` and `STOP:FB_US_EQ`, not META_US_EQ), and the check still confirms the company name at that ticker. False alarms: my name matching was too crude for AT&T, McDonald's, Lowe's, ExxonMobil, SLB (Schlumberger), United Parcel Service and General Electric; matching now ignores punctuation, compares whole words from the start of the broker's name (so UPS does not match UPSIDE Foods) and has explicit aliases. Exxon has the lowest position limit, 199 shares.
- **Effect:** the auto trader refuses a share the check found wrong (`BLOCKED_NOT_VERIFIED`, with the reason in the log). A share never checked is left to the certified list. This is a precondition for certifying a share, not a substitute: certification still needs a real order test.

### Stop all trading (`src/killswitch.js`)

The red **Stop all trading** button in the header of every page (pinned to the bottom corner on a phone, where the header scrolls away) is the one stop for everything automatic. Two presses, the first arms it for five seconds. It needs no code (stopping is always allowed), is not queued behind other broker passes, and does exactly this, then tells you what it did:

1. switches automatic orders off;
2. blocks every new entry from any path with a halt (`OWNER_KILL_SWITCH`) that only a fresh authenticator code can lift;
3. cancels buy orders still resting unfilled at the broker;
4. leaves protective stops and exits alone, because they only reduce risk.

To resume: Safety, **Resume after checks** (fresh code, and the usual reconciliation), then start automatic orders again (a second fresh code). Clearing the halt does not switch automatic orders back on. Tested: resting buys cancelled while a stop stays, no new buying even if automatic orders are switched on again, a fill that lands after the stop still gets its stop, a failed cancel is reported while the halt stands, pressing twice is harmless, and with no broker connected it says there is nothing to stop.

**Naming and banners.** The fictional simulator's own pause and stop controls are now called "Pause the simulator", "Resume the simulator" and "Stop the simulator", sit in a separate "Fictional simulator" section at the bottom of Safety, and say they never touch the practice account. "Practice trading" is now **Simulator**, "Safety controls" is **Safety**. Banners: purple SIMULATED on the simulator pages, teal REAL PRICES, amber PRACTICE ACCOUNT on Safety (Trading 212 practice money, with the practice broker, automatic orders and alerts first).

### Phone alerts (`src/alerts.js`)

Push messages to your phone through ntfy, a free service with no account. Off unless `ALERT_NTFY_TOPIC` is set on the server.

- **Setup:** install the free ntfy app, subscribe to a long random topic name of your choosing (16 to 64 letters, digits, dashes or underscores), and set the same value as `ALERT_NTFY_TOPIC`. The topic is the only thing protecting who can read your alerts, so make it long and random; a short or odd one stops the server starting. Optional `ALERT_NTFY_SERVER` (an https address) points at your own ntfy server instead.
- **What you are told about:** trading halted (with the reason), an order with an unknown result, a position held without a full stop, a failed daily price fetch, and each practice order placed, filled, stop placed and exit started. Skipped and blocked log lines are not alerts.
- **What messages contain:** reasons, share symbols and counts only. No keys, amounts, balances or account details; a test proves a sensitive-looking input never reaches a message.
- **No spam:** the same standing problem is mentioned once, and again only after six hours. A failed send never throws, does not start that cooldown, and is retried on the next minute's look. Activity logged before alerts were first switched on is never replayed.
- **Test button** on Safety controls sends one real message.
- Not covered: if the whole server is down nothing can alert you from inside it. Use the hosting platform's own notifications or a free uptime monitor on `/health` for that.

### Company accounts data (`src/edgar.js`, `src/fundamentals.js`)

Revenue, profit, debt and cash flow from the US Securities and Exchange Commission's free EDGAR company facts, so the quality and value ideas have something to work on. Set `SEC_CONTACT` (an email or website you choose) on the server: the filings database asks every client to identify itself, and the value is sent in the request's user agent. Without it nothing is fetched and the screen says accounts data is off.

- **Point in time:** every fact carries its filing date and is used only from the day **after** it was filed. The earliest filing of each period is kept, so later restatements never leak backwards. A test moves a filing date by five days and shows nothing changes before it.
- **Quarters from running totals:** filings report 3, 6, 9 and 12 months from the fiscal year start, so Q2 = 6 minus 3 and so on. A trailing year needs four consecutive quarters; a hole gives no value rather than a wrong one. Different labels over the years (Apple changed its revenue label in 2018) are bridged by taking, per period, the first label that has it.
- **Ratios:** revenue and earnings growth (trailing year against a year earlier), return on capital (operating profit after a 21 percent tax assumption over debt plus equity), debt over equity, price over trailing earnings per share, and free cash flow yield. Price based ratios use each day's close. Missing or nonsensical inputs (loss making, negative equity) give no value.
- **Checked against the real thing:** a test uses Apple's actual filings: trailing revenue 385.60 billion before the 2024 annual report, 391.04 billion after (the reported figure), prior year 383.29, Q4 94.93, and earnings per share 6.08.
- **Wrong company protection:** each share has a company number and a name pattern; a reply for a different company is refused. This caught two of my own mistakes (one wrong number, one name with stray spaces).
- **Soft:** a failed or missing accounts fetch never blocks prices. Older facts stay (they cannot become wrong, only older) and the screen says how many failed. Facts are refetched when older than five days.
- Not covered: banks and insurers report revenue differently (a few shares show gaps), debt is partly missing for a couple of companies, and nothing here is forward looking (the engine's "forward" price over earnings is a trailing figure).

**Result with accounts data on (67 shares, 958 decision days): verdict `none` again.** Rank correlation -0.002, -0.006, -0.008 at 5, 10 and 20 sessions (noise 0.016 to 0.028). Part by part at 10 sessions: quality and growth -0.003, value and bounce back 0.000, momentum -0.009, chart breakout -0.003. The best single signals (trading cost 0.033, trend strength 0.026, low price over earnings 0.023) are all inside the noise. Adding accounts data did not create an edge in large US shares over this period. The run signature is now v2, so an older price only run must be deleted and restarted.

### Model council, research only (`src/council.js`, FRD v2.4/v2.5 small slice)
Lab, Research, "Model council". Each of the four score models gives a sealed opinion per share (buy, avoid, no view, or abstain with a reason). A model gets a vote only if it ranked shares better than chance on matured past days (10 session outcomes, rank correlation, strength 1 or more, shrunk toward zero while few independent stretches exist); votes are capped at 30 percent each and too few evidenced models to respect the cap means no votes at all. A market stress gate (index 10 percent below its 120 session high) can veto. The earnings gate (`src/events.js`) uses the SEC filings list (8-K item 2.02 dates, refreshed with the accounts data, table `shadow_events`): the next results date is estimated as last year's dates plus 364 days, and a share with results from 7 days ago to 14 days ahead is blocked (VETO_EVENTS). A share with no dates, or under a year of them, is UNKNOWN, never clear, so a buy lean there stays "research buy, not fully checked". News is not covered. Opinions are written once per date and share to `council_log` with a fingerprint (insert or ignore) so forward results can later be matched. A daily fetch seals that day's opinions automatically, and `src/councilscore.js` judges the sealed opinions against what the shares did next (10 sessions from the next open), per model, once at least 20 days have matured; this is the only evidence free of hindsight. Nothing reads the council: no paper or practice order depends on it, and it imports no broker code. Sealing started 2026-10-31, so the first judged day arrives about two weeks later and a verdict needs about a month. Left out on purpose: challenge rounds, the Model Factory, weight approval workflow, regime weights. On the first real run no model had evidence (rank correlation about zero), so every share is "do not trade".

### Daily fetch (`src/schedule.js`)

Set `SHADOW_AUTO=07:00` (a time in UTC) on the server and it fetches real prices once a day at that time, inside the server process. Unset means button only. Every attempt is stored, so a restart never repeats a finished day and a missed time is caught up about 10 seconds after the server starts. A failed fetch retries up to three times a day, 30 minutes apart; the last result shows on Real prices and a failure adds a notice to the banner on every page. Results also go to the server log (`[daily fetch]`). A malformed time stops the server. A bar for a day appears the next calendar morning in New York, so 07:00 UTC fetches the previous session. Not built: email or push alerts.

### Signal check (`src/signalcheck.js`)

Replays the scoring over stored real history with no trading and asks whether higher scores were followed by better results. Each day uses only data up to that close; outcomes run from the **next open** to the close 5, 10 and 20 sessions later. Reports mean rank correlation (ties share a rank, overlapping windows count as independent stretches of h days), top third against bottom third, top third after the 0.44 percent round trip cost, by market regime, by month, and by model and signal. The verdict thresholds are fixed in code before any result: `supports` needs a positive mean and strength 2 or more at 10 sessions, `weak` is 1 to 2, otherwise `none`. Tests plant a momentum effect (found), pure noise (not flagged), and prove the replay does not peek at later prices.

**First result, 15 shares and two years (294 decision days): `none`**, rank correlation about -0.03, but noise of 0.06 meant a modest edge would have been invisible.

**Second result, 67 shares and five years (1109 sessions, 958 decision days, 2022-06-23 to 2026-10-29): verdict `none`, and much tighter.** Rank correlation -0.002, -0.008 and -0.012 at 5, 10 and 20 sessions (noise about 0.02 to 0.03, strength about -0.1 to -0.4). Top scored third gained +0.72 percent against +0.80 percent for the bottom third over 10 sessions. By year the correlation was -0.08, -0.02, +0.03, -0.01 and -0.02. The two low risk signals (realised volatility, worst fall) were the most negative, about -0.055, because high risk shares did better in this mostly rising market. Within this universe and period the chart only scores carry no detectable edge larger than about 0.05; nothing should be built on them as they stand. Not yet tested: the learned forecast walk forward (it validated on its own check once it had five years, 0.042, but that is not independent evidence), and anything using company accounts data.

Changing the share list or history length makes an existing run `stale`: the screen offers to delete it (a fresh code is needed when sign-in is on) because mixing two tests would be meaningless.

### Second price feed (`src/eodhd.js`)

A licensed source (EODHD, end of day) is fetched beside Yahoo and compared, nothing more. Set `EODHD_API_KEY` on the server; with no key the step is skipped. After each price update it fetches the same 67 shares (`AAPL.US` style, three at a time) into `shadow_bars_eodhd`. One share failing never blocks the others or the Yahoo update; its reason (`HTTP_404`, `TIMEOUT` and so on) is kept in `shadow_eodhd_issue` and shown. The key travels in the request address as EODHD requires, so errors are reduced to short codes and the address is never stored or logged. `GET /api/v1/shadow/feeds` and Lab, Research, "Compare the feeds" show shares covered, days compared, average gap in the close (plain and dividend adjusted, since Yahoo's close is split adjusted only), closes more than 1 percent apart, days missing at either feed, and the ten worst gaps. The engine, paper run, council and orders do not read it. EODHD's plain prices are NOT split adjusted (first live comparison: 34.8 percent average gap over five years, against 0.000 percent on 64 of 67 shares when one year held no splits), so each share's split list is fetched too (`/api/splits/`) and old prices are divided by each later split; a share whose split list fails is refused, never stored raw. Dividends are not adjusted, and spin-offs are not split events, so a few shares (HON and CMCSA showed it) may still differ where Yahoo adjusts for a spin-off. The dividend adjusted close is expected to differ by several percent over five years and is shown only for information. The plan for it: when the feeds agree, make EODHD the main source and restart the 60 session paper count on it; check the plan's licence allows automated personal trading and storing data.

**Switching the main price source.** `PRICE_SOURCE=eodhd` (with `EODHD_API_KEY`) makes EODHD decide prices; unset or anything else keeps Yahoo. With no key it refuses, never falling back to Yahoo quietly. The EODHD path fetches each share (`.US`) and the pound-dollar rate (`GBPUSD.FOREX`), divides old prices by later splits, and puts every series through the same checks as Yahoo (`marketdata.validate`: length, staleness, gaps, jumps, price shape), then the same all or nothing store and revised history check. A share whose split list fails is refused. The signature of the run includes the source, so an existing Yahoo run becomes `stale` and must be deleted before the new source starts a fresh run and a fresh 60 session count; this is deliberate, because a count on a feed that cannot be used live would prove nothing. While EODHD decides, Yahoo is fetched best effort into `shadow_bars_yahoo` as the cross check, and the comparison on the Research screen reads EODHD against Yahoo. First live comparison with splits handled: 67 of 67 shares, 1255 days each, no gap over 1 percent.

**Follow-ups after the switch.** (1) Missing accounts now say why: `accountsWhy` reports no contact set, not fetched yet, a recorded fetch failure (`shadow_facts_issue`), no ratios buildable, or which ratios are missing, and the council table shows it in place of a bare "no company accounts data". Costco and PepsiCo had no usable accounts because their 52 and 53 week years (12, 12, 12 and 16 week quarters) fell outside the quarter length windows; those widened (year to date 160 to 200 and 245 to 290 days, quarter gaps up to 120). Visa reports earnings per share and share counts only by share class, which the filings summary leaves out, so its value ideas may still lack price to earnings and cash flow yield; the reason is now shown. (2) The daily fetch retries (three tries, 30 minutes apart) when it works but the newest session is older than the last weekday, then accepts it with a plain note, so a market holiday never reads as a failure. (3) The feed comparison also reports opens, highs and lows, and opens more than 1 percent apart. (4) Today shows which feed decides prices, the latest session, when it was fetched, and how many series are behind.

**Splits during a run, backups, provider health.** (1) A split no longer stops the daily fetch for good. When the EODHD history we hold differs from the new fetch, `explainSplit` checks that every overlapping day before a listed split is off by exactly its ratio and every day after is unchanged; if so, and the paper portfolio does not hold or have an open order for that share, that share's history is replaced (days that fell off the front of the window are scaled in place) and the change is logged in `shadow_adjustments` and shown on Today. If the share is held or queued, the fetch is refused with `SPLIT_WHILE_HELD` and a plain instruction, because a split would change its share count. Any other change stays `DATA_REVISED` and refuses. A split dated after the last bar is ignored. Yahoo mode has no split list, so it still refuses on any change. (2) `src/backup.js` writes a consistent copy (`VACUUM INTO`) with the sign-in tables dropped, once a day after the fetch into `DATA_DIR/backups` (newest seven kept), and `GET /api/v1/backup` plus a button on Settings download one. The daily copies share the volume, so keep a downloaded copy elsewhere too. To restore, stop the app, replace the database file with the copy, and start it; the sign-in tables are recreated empty. (3) EODHD failures read plainly first ("rejected the key", "daily allowance used up") with how many requests they hit, and Today shows calls used today against the plan's allowance from `/api/user` (only counts and plan name are kept, never the account name or email).

**London shares.** The list now also holds 29 large, liquid FTSE 100 shares priced above one pound (`.L` suffix, so BA.L is BAE Systems and BA is Boeing), 96 shares in all. Compass Group and InterContinental Hotels were left out because EODHD's instrument list gave their currency as USD, so a pence quote could not be confirmed. They are paper only. The engine already modelled the UK side: prices in pence, 0.5 percent stamp duty on buys, no currency fee, the London exchange. The real prices layer now builds each share by market (`isUK`), uses an assumed 8 basis point spread for London shares (4 for US), and keeps the market index in pounds whatever the mix. Sessions used are those where every share and the exchange rate have a price, so a holiday in either market drops that day. EODHD maps `VOD.L` to code `VOD` on exchange `LSE`. Before any prices are fetched, the exchange's own instrument list (`exchange-symbol-list/LSE`) must contain every London code and quote it in pence (GBX); a missing code, a pounds quote or an unreadable list refuses the whole fetch with the reason, because a pounds quote would be 100 times out and silently wreck every score. London shares have no company accounts and no earnings dates source yet (the SEC covers US companies only), so they abstain on quality and value and show "No earnings dates source for London shares yet"; only the trend and breakout ideas score them. The practice account is untouched: automatic orders skip London shares (`SKIPPED_UK_NOT_SUPPORTED`) and the broker check lists US shares only, because London Trading 212 tickers are not verified. The share list changed, so any existing run is `stale` and must be deleted and restarted; the 60 session count restarts with it.

**Feed comparison with London shares (first live result).** 96 of 96 shares, 120,673 shared days: all 67 US shares matched to three decimals and 27 of the 29 London shares were within a few hundredths of a percent. Two did not. National Grid (644 days, about 18 percent apart, late 2021 to roughly mid 2024) and Aviva (134 days, 24.9 percent apart, late 2021 to 12 May 2022) look like corporate actions (a rights issue and a share consolidation) that one feed adjusts for and the other does not; EODHD's split list probably omits them, so its older prices carry a false jump. Today's scores are unaffected (both events are outside every lookback) and the old history is left as fetched, because copying Yahoo's adjustment into the licensed feed would be a deliberate decision, not a quiet fix. Known data breaks: AV.L before 2022-05-12 and NG.L before about mid 2024.

**Unexplained big moves.** The real risk is the next event arriving live. After each successful fetch, any share whose newest days include a one day close to close move over 15 percent (`MOVE_FLAG`) is recorded in `shadow_moves` (bars are already split adjusted, so a real split never shows). Only days newer than what was already stored are checked, so history and the first fetch flag nothing. It warns and never changes a price: Today lists up to three from the last seven days with "no split explains it; it may be a spin-off, a rights issue or bad data".

**Long history check (research only).** Lab, Research, "Fetch long history and check" (`src/longrun.js`, `GET/POST /api/v1/research/long`). It fetches about fifteen years of the same shares from EODHD (split adjusted, the same price checks except that old bad ticks and gaps are tolerated and reported) into its own table `research_bars`, and the paper run, the council and every order never read it. Shares whose history does not reach back far enough are left out and listed; so are Aviva and National Grid (known unadjusted corporate actions). If fewer than 20 shares reach the asked for window, the longest window that 80 percent of shares reach is used and the report says so. The analysis runs on a worker thread (`src/longworker.js`) so the web server is never held up: about three minutes for 67 shares over 15 years on this machine, longer on a small server. It reports the existing signal check, each of the four models' rank correlation and strength with the council's fixed thresholds, each year separately, a full paper run over the same years with the same costs and learned forecast, and one day moves over 25 percent as possible data breaks. Models, horizons and thresholds are the ones already in use, fixed before any long result was seen. The shares are today's survivors, so returns are flattered; a longer history makes a real edge easier to see and cannot create one. The long table adds about 20 MB to the database and to backups.

**Result of the first long history check (2026-10-31): no evidence, over 15 years.** 92 shares, 3,700 sessions (2011-11-04 to 2026-10-30), 3,549 decision days. Rank correlation at 10 sessions: momentum and trend 0.001 (strength 0.1), chart breakout -0.014 (-1.4), quality and growth 0.009 (1.0), value and bounce back 0.002 (0.2); verdict `none`. With this many days a real edge would only show above about 0.02, so anything left is smaller than that and would not survive trading costs. A paper run of the same rules and costs over those years made +5.3 percent (134 closed trades) against +1,882 percent for holding everything equally, a figure dominated by today's famous winners. The learned forecast was on but only just cleared its own bar (0.03 against 0.03). By year every score flips sign (whole score from +0.075 in 2020 to -0.048 in 2016; 2026 so far -0.038), about what a year's noise of roughly 0.025 would give; momentum and value tend to move opposite ways, and an equal blend of them still averages about 0.001. The shares are survivors, which flatters returns, so a null result here is stronger, not weaker. **Decision: the four scores and the learned forecast are not tuned against this history, and nothing here supports trading them live. A new idea is written down with its fixed test before it is run.**

**Failed exits, and the fill test's own numbers.** An exit cancels the protective stop and then places a sell limit. If the sell does not fill within three minutes the existing timeout cancels it and puts the stop back (this was already there). Now `failedExits()` lists exits that were abandoned while the shares are still held; during market hours `retryFailedExits()` asks once more, 3 percent lower (`EXIT_TRIES` = 2, so one retry); a retry is logged and sent as a phone alert, and after the second failure there is a phone alert (priority 5), a line on Today and on the practice account screen, and nothing further is tried: the stop is back and the owner decides. `scripts/demo-fill.js TICKER QTY auto` takes the current price from EODHD's real-time quote (refusing if it is more than 40 minutes old, which means the US market is probably closed) and uses limit +2 percent, stop -5 percent, exit -2 percent. A sell limit set only 1 percent below, as in the first Monday test, did not fill when the price had slipped; 2 percent below fills at the market price.

**Practice fill test run by the server (`src/certtest.js`).** Lab, Practice account, "Arm it for the next US session" (fresh authenticator code, like starting automatic orders). The server then, once, when it is between 10:15 and 15:15 in New York on a weekday (at least 45 minutes after the open, whatever the clocks in each country are doing, and early enough to finish) and EODHD's real-time price is fresh (under 30 minutes old). The first server run started at 9:34 New York time on a quote from before the open and its buy limit never filled, which is why it now waits: buys one share of AAPL on the PRACTICE account (limit +2 percent, stop -5 percent, exit -2 percent from that price), waits for the fill, checks a protective stop is live for exactly that one share, requests the exit through the normal exit path (stop cancelled, sell placed; one retry 3 percent lower), and passes only if the account ends flat with nothing halted or unprotected. It advances one small step a minute through the same queue as every other broker pass and keeps its place in the database, so a restart loses nothing. It gives itself the buy and stop permission for that one share only while it runs and removes it at the end (unless the share is already in `T212_CERTIFIED`). It refuses if the market is closed or the price is stale (it waits), anything is halted or unknown (it waits), the share is already held, the price is over 700 dollars, or the buy does not fill in ten minutes (it cancels the order). It certifies nothing: a pass shows the exact `T212_CERTIFIED` line to set, which stays a deliberate step. Phone alert at the end. Routes: `GET /api/v1/certtest`, `POST /api/v1/certtest/arm` (code), `POST /api/v1/certtest/cancel` (only before anything is ordered). It needs the practice keys, `AUTOTRADE_ALLOWED=yes` and `EODHD_API_KEY`.

**253 candidate shares (2026-11-02).** The list grew from 96 to 253: 176 US (67 plus 109 more S and P 500 shares: long listed, US filers, plain letter tickers, no foreign listings) and 77 London (29 plus 48 more FTSE 100 and large FTSE 250 shares above one pound). It is still hand chosen and still survivors, so the same hindsight caveats apply; more shares only widens the net. Because one bad ticker among 250 must not block the other 249, the **first fetch of a run decides who is in**: a share whose ticker is unknown (HTTP 404), whose history is too short or starts too late for the five year window (it would cut every other share's history, since only sessions common to all shares are used), whose prices fail a quality check, or that EODHD cannot confirm in pence, is left out and recorded in `shadow_dropped` with the reason (Research screen, Advanced). Temporary trouble (rate limits, timeouts, server errors, a bad key or plan) is never a reason to drop: it refuses the whole fetch as before, and so does leaving out more than 15 percent of the list (`TOO_MANY_LEFT_OUT`), which points at the plan or key and not at single shares. The frozen list is stored in `shadow_meta` ('universe'); later fetches use it, are strict about every share in it, and never ask for a left out share again. The run's signature still covers the code's whole candidate list, so changing the list makes a run stale as before. Company numbers for the new US shares come from the SEC's own ticker list (`company_tickers.json`, refetched at most once a day) instead of a hand typed table, checked by the first distinctive word of our name against the SEC's name (the original 67 keep their hand checked numbers). Speed: the licensed feed is fetched eight shares at a time, the Yahoo cross check six, the SEC calls three; the paper run's data is rebuilt only when bars, accounts or the list change; and scoring history is incremental (only the newest days are scored again after a new session, checked equal to scoring everything), because scoring 250 shares over five years takes about 36 seconds. Sealing the council and the daily backup now run just after the reply has gone out, since the first scoring after a restart is slow. Today lists an instrument check failure only for a share that is certified to trade.

**Small corrections to old days no longer stop the fetch (2026-11-04).** The daily fetch refused three times on 4 November with `GBPUSD=X: DATA_REVISED@2022-02-02`: the feed had corrected one old day of the pound-dollar rate, and the rule that history we hold must not change refused everything. The rule now separates the cases: a change a split explains is re-based (as before); a difference of up to 3 percent (`REVISION_TOLERATED`) on a day that is not among the latest six (`REVISION_RECENT`) is a data correction, so the price we stored is kept (inserts never replace a day we already hold), the difference is recorded in `shadow_revisions`, and Today mentions how many; anything bigger, or any recent day, still refuses with the share, date and size. Because stored prices are never overwritten, the paper run stays exactly reproducible.

**First complete practice round trip, and two bugs it found (2026-11-03 and 4).** The server-run fill test passed on 4 November: bought 1 AAPL at 353.54, a stop for exactly 1 share live, sold, account flat, nothing halted. Getting there took three fixes found only by real orders: (1) Trading 212 reports a filled SELL with a negative filled quantity, which the ledger read as more shares held (now stored as a positive count, old rows repaired at startup, and the test broker reports negative sells too); (2) the test started at 9:34 New York time on a quote from before the open and its buy limit (+1 percent) never filled (now it waits until 10:15 New York time and uses +2 percent); (3) a marketable sell filled within a second of being placed, the position check read the broker's positions before the ledger had seen the fill, and halted practice trading with a false `POSITION_MISMATCH`. A mismatch is now rechecked once after reading the order lists again (`recordFills` is shared with `sync`), and only a mismatch that survives the second look halts; a regression test fails without it and a genuine difference still halts.

**Several shares in one session (2026-11-04).** One fresh code can now arm up to five shares for the practice fill test (`cert_queue`): they run one after another through the same state machine, each starting the minute the previous one ends, so a session from 10:15 to 15:15 New York time can certify several shares. Eligible shares are the ones in `CERT_PRIORITY` in `src/server.js` (large, liquid, low priced US shares) that are in the run, passed the instrument check, and are not already certified (both LIMIT and STOP). A share whose test fails cleanly (the buy never filled, the entry was refused) does not stop the queue; a halt, or a test share still held, skips the rest with a note, because the queue must not carry on past something that needs a look. Cancelling before the first order cancels the whole queue. The card on the Practice account page shows each share's result and one combined `T212_CERTIFIED` line for every pass. Nothing is certified automatically. The instrument check has to have been run on the Practice account page for a share to be offered.

## Deliberate gaps (next slices)

- **Learned forecast** (`src/model.js`, `trainModel`): ridge regression on the 20 signal ranks predicting the next 10 session gain. Walk-forward, outcomes only once known, embargo gap, retrained every 21 sessions, and switched off unless rank correlation on later unseen days is at least 0.03. On this weak fictional data it is mostly rejected, which is the check doing its job. Missing signals count as neutral. No calibrated probability yet, so `profit_probability` stays "not reproducible".
- **Edge gate** (FR-035): while the forecast is on, a buy needs forecast gain minus round trip cost to reach the run's smallest gain (default 0). The design suggests 1.5, which is unvalidated. While the forecast is off, entry falls back to rank, trend and cost, and the journal says so.
- No partial fills, fractional shares, dividends, SDRT exemptions, dual listing dedupe, correlation limits.
- Money is integer pence with float FX multiply then round (NFR-025 wants decimal everywhere). Swap for a decimal library when real ledgers arrive.
- Signals use cross-sectional percentile rank, not training-fitted winsorised scaling.
- Weekday-only calendar: no holidays, DST, or early closes (FR-046). Fine for fictional data, not for replay.
- State is a whole-JSON snapshot per run; no event tables or Postgres.
- Single local owner, no auth or MFA. Bound to 127.0.0.1 only.
- Not built: HISTORICAL_REPLAY (needs licensed data), SHADOW_FORWARD, BROKER_DEMO (Trading 212 demo adapter), LIVE (separate deployment by design), watchdog, alerts, scenario sweeps.

## Suggested order

1. Calibrated probability and multi horizon forecasts, pre-registered promotion gates (model governance).
2. Historical replay with a licensed data adapter and a real exchange calendar.
3. Wire the broker layer into a BROKER_DEMO run (real clock, position and cash reconciliation, stop lifecycle) and certify instruments in the demo account.
4. Auth/MFA, Railway deploy, Postgres.

## Deploy on Railway

Config: `railway.json` (Railpack, `/health` check), `.node-version` 24 (needs `node:sqlite`, Node 22.5+).

1. Push this folder to its own GitHub repo (or use `railway up`).
2. New Railway project, one service from the repo.
3. Add a **volume** mounted at `/app/data`.
4. Variables: `HOST=0.0.0.0`, `DATA_DIR=/app/data`, `SITE_PASSWORD=<long random>`. Railway sets `PORT`.
5. Generate a domain. Sign in with any username and the site password.

The server refuses to start on a non-local address without `SITE_PASSWORD`. Only `/health` is open. There is still no per user auth or MFA; the shared password is a stopgap and must be replaced before any broker work.

## Dividends (version 2026.11.10.3)

US shares now pay dividends in the paper run: on the ex date, whoever held the share at the close of the day before is paid the split adjusted amount per share, after 15 percent US withholding tax, in the cash ledger as `DIVIDEND`. The held-equally comparison collects the same dividends, so the two stay comparable. Only sessions processed after this version went live are affected (earlier days are never re-run), and London shares are left out because their dividend unit is not checked. The long history research fetches dividends the same way for its backtest; the survivorship comparison stays price only on both sides.

## Automatic research (version 2026.11.10.4)

The Research page loads its results by itself: the signal check, the council (and its forward test), and the two feed comparison are worked out on the server after each fetch and shortly after a start, and the page asks for them when it opens and every ten minutes. The long history check runs by itself about once a month (03:00 to 05:59 UTC, once real prices exist), and its survivorship line comes with it. The page opens with five plain English lines ("At a glance"); the tables sit under "The detail behind these" and the Recalculate buttons only show in Advanced.

## Recent price corrections (version 2026.11.15.1)

A close from the last six sessions that the feed has since finalised by under 1.5 percent (London closes are often corrected a few days later) is kept as stored and recorded as a revision, not refused. A bigger change to a recent day still stops the run, because a split or a bad feed moves prices far more.

## Halt detail (version 2026.11.17.1)

When the app halts on a position mismatch it now keeps what it saw (for example "ACN_US_EQ: the broker holds 1, our records say 0"), shows it on the Practice page and in the Today list, writes it to the broker audit trail and logs it as `[halt]` in the server log. Clearing the halt clears the detail. The automatic practice buys are capped at the `AUTOTRADE_MAX_ORDER_GBP` setting (250 pounds); the paper run can choose larger positions, which then stay paper only.

## Restated closes (version 2026.11.28.1)

A revision to stored history is now judged by how many days it touches, not only how big it is. Days that differ by more than the everyday amount (3 percent for older days, 1.5 percent for the last six sessions) are counted; five or fewer, each under 5 percent, are corrections: the stored price is kept and the revision is recorded. London closes are restated like this every few weeks. A split or rights issue moves every earlier day, so it still stops the run (or is re-based when a listed split explains it).

## Fills at the open and yesterday's close (version 2026.12.03.1)

On 2 December the practice account showed 8 Chipotle shares a minute after the US open while the buy order still said waiting, and the position check halted. A difference that our own live limit orders explain (a buy that has just filled, a sell that has just gone through) now gets 15 minutes to settle; anything else, or anything still there after that, halts as before. The price fetch now treats a restatement of the newest stored close like any other recent day, and a refusal names the worst day and how many days differ.

## One revised share no longer stops the fetch (version 2026.12.04.1)

From 1 to 4 December every daily fetch was refused because the provider rewrote nine days of IAG.L history (worst 5.6 percent, 8 April 2025). When one share's history changes beyond the correction rules and no split explains it, the fetch now takes the provider's version for that share alone, records every changed day in the revisions table, logs it, and sends a "Price history replaced" alert. Paper fills already made are not changed. More than three such shares in one fetch, or any change to the exchange rate history, still refuses and stores nothing, because that looks like a provider fault.

## Old prices are now shown and alerted (version 2026.12.08.1)

The automatic buyer already skipped when the newest price was more than four days old, but silently. The Practice page and the Today list now say "Prices are N days old, so automatic buying is paused", and one phone alert ("Automatic buying paused") is sent per stale price date.

## A simpler Practice page (version 2026.12.08.2)

The Practice account page now opens with one status line (running, paused for old prices, or stopped with the reason and the Resume button), then what it holds now (quantity, price paid, stop price, whether the stop is in place), what happened recently, and the fill comparison. Share certification, the share check, fill tests and the automatic order limits moved into a closed "Setup and certification" section. Today shows the same status line, holdings and recent activity. The server's broker view gained a `holdings` list.

## It tells you, you do not check (version 2026.12.26.1)

- **Daily summary** phone alert each weekday from 15:00 UTC: running, paused or stopped; newest price date; orders that day; what is held and whether each has a stop; the picks against simply holding.
- **Weekly scorecard** on Saturday from 09:00 UTC: the last five sessions and the whole run against holding, and the week's practice orders.
- **Fetch retries** carry on through the day (07:00, 07:30, 08:00, then every three hours). The failure alert waits for the fourth try, about 11:00, which is still before the buying window.
- **Outside monitor:** set `HEARTBEAT_URL` to a ping address (for example a free healthchecks.io check with a 5 minute period and 30 minutes grace). The app calls it every five minutes and the service alerts you when the calls stop.

## The tidy-up (version 2026.12.26.2)

This replaces the four areas described above.

- **Home** answers what matters: practice trading status, anything that needs attention, whether the picks are beating just holding (last five sessions and the whole run), what is held, and what happened recently. The table of switches shows in Advanced only.
- **Detail** holds the practice account, paper run, research and go-live checklist. **Settings** is unchanged apart from reading the fixed limits from the server.
- Removed from the screen: the fictional Simulator, the Live tab, the second price feed comparison, the manual "test the next shares" controls and the share check button. The server still has the simulator and certification routes; the engine is shared with the paper run.
- The second (Yahoo) feed is no longer fetched when EODHD decides prices.
- Old addresses redirect: `#live` to the checklist, `#lab/simulator` to the practice account.

## Pick test (version 2026.12.26.3)

The fifteen year run now also tests three ways of picking United States shares against holding them all, by the rules in `docs/pick-test-rules.md`. The result shows under Detail, Research. A stored result without it is run again in the next quiet hours.
