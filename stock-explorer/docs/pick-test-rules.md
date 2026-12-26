# Pick test: rules fixed before any result is seen

Status: **approved by the owner on 26 December 2026, before any result was seen**. Nothing here changes. A changed idea is a new test with a new file.

## Question

Do any of three ways of picking United States shares beat holding all of them equally, after costs?

## Pickers

1. **Current score**, as the app uses today.
2. **Momentum**: price change from 252 sessions ago to 21 sessions ago.
3. **Profitability**: latest return on invested capital known on the day, from filed company accounts.

## Method

- United States shares only, from the long history already stored (up to 15 years).
- Every 21 sessions, rank the eligible shares and hold the top fifth in equal amounts.
- Buy and sell at the next day's open. Charge currency fees, spread and slippage on what changes hands.
- Dividends included after 15 percent tax. Results in pounds.
- The yardstick is all eligible United States shares in equal amounts, with the same costs and dividends.
- A share with no value for a picker is left out of that picker's ranking only.

## Pass mark

A picker passes only if all of these are true:

1. Over the whole period it beats the yardstick by at least **2 percent a year** after costs.
2. The monthly difference has a t value of at least **2.4** (stricter than usual, because three pickers are tried).
3. Over the **last 4 years** on their own it still beats the yardstick by at least **1 percent a year**.
4. Its worst fall is no more than **5 points** deeper than the yardstick's.

## Limits of this test

- The share list is today's large companies. Ones that failed or were removed are missing, so every result is flattered. A pass must be repeated with data that includes them before it changes anything. A fail stands.
- The current score has already been looked at over these years, so the last 4 years are not unseen for it.
- A pass changes nothing in the app by itself.
