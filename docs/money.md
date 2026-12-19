# Money: minor units, exponents and base amounts

Moved out of `CLAUDE.md` on 2026-12-18 to keep that file small; the text and section names are unchanged, so a citation of the form `CLAUDE.md, "<section>"` resolves here. The never/always rules of this area are also summarised in `CLAUDE.md`.

Three columns on `postings` carry every amount, and `src/ledger/money.ts` is the only place that relates them.

| Column | Unit |
|---|---|
| `amount_minor` | The posting's own currency, in that currency's own minor unit: cents for USD, fen for CNY, whole yen for JPY, fils (1/1000) for KWD, whole points for `HYATT_PT`. |
| `fx_rate` | The multiplier from that to base-currency minor units. NULL on a base-currency posting. |
| `amount_base_minor` | Workspace base currency, minor units. This is what every total sums. |

One equation holds for every converted posting, cash or points: `amount_base_minor = round(amount_minor × fx_rate)` (the leg that absorbs a transaction's rounding residual may be off by a unit or two).

- **`fx_rate` is not the published exchange rate when the two currencies have different decimals.** A rate source quotes whole units (1 JPY = 0.0065 USD); the posting needs cents per yen, 0.65. `postingFxRate(currency, base, publishedRate)` shifts it by the exponent difference, using the ISO 4217 table behind `currencyExponent()` (0 for JPY, KRW, VND and a dozen others, 3 for KWD and BHD, 2 for anything unlisted, 0 for a points code). The rate as published stays in `fx_rates.rate` and in `transactions.metadata.fx.rates[].rate`; that is the number to show a person.
- **`toBaseMinor(amountMinor, fxRate)` is the only native-to-base conversion.** The FX pass, the points pass, and `createTransaction` / `addPosting` all call it. It works in integers and rounds half away from zero, so opposite legs convert to opposite amounts. Do not write `amount * rate` anywhere else: multiplying a minor amount by a published rate is the bug that booked a yen receipt at a hundredth of its value (¥5,000 at 0.0065 came out as 33 cents instead of $32.50).
- **Sum `amount_base_minor`, label with the workspace base currency.** Reports, merchant and brand KPIs, account balances and dedup all do. `amount_minor` may only be summed within one currency (the points disclosure groups by programme). A new endpoint that sums it across rows adds yuan to dollars to points.
- **No endpoint takes a `currency` parameter to relabel a sum.** The four reports and `/v1/accounts/:id/balance` each had one, and it wrote the requested code next to the same base-currency total. The response's `currency` is always the base currency.
- **A client-supplied `fx_rate` is stored as sent.** `POST /v1/transactions` and the posting endpoints require `fx_rate` + `amount_base_minor` on a foreign cash posting and check neither against a published rate. The OpenAPI descriptions say the field is the minor-unit multiplier; a client that sends the quoted rate for a JPY posting books it at a hundredth of its value, and nothing refuses it. The boot check below notices only a rate sent that equals a published rate on record: the `fx_rates` row cached for the posting's date and currency, or a rate for that currency in the transaction's own `metadata.fx.rates[]`, matched on currency alone, not on date. Anything else goes unnoticed, such as a rounded rate, or the quoted rate on a date no rate was cached for in a transaction whose metadata does not carry it (a client of `POST /v1/transactions` rarely sends `metadata.fx`).

Who converts: the extraction agent writes the receipt's own numbers with `amount_base_minor = amount_minor` as a placeholder, and the worker then runs `valuePointsSafely` and `normalizeFxSafely` (`src/ingest/worker.ts`). Neither can fail the ingest. When the FX pass cannot resolve a rate the posting stays **unconverted**: `fx_rate` NULL, base amount still the native number. `src/fx/unconverted.ts` is the one SQL definition of that state, and everything that sums base amounts for a person discloses it: every report in its `fx` block (`unconverted_transaction_count`, per-currency amounts), the same way `points` counts unvalued programmes; the merchant and brand KPIs in `unconverted_transaction_count`, and their transaction rows in `unconverted`. Zero is what makes a total trustworthy.

Three different failures leave a posting unconverted, and `src/fx/rates.ts` tells them apart:

| Failure | Meaning | Handling |
|---|---|---|
| timeout, 5xx, network | The rate exists, the source is having a bad day | 3 attempts, then a cached rate within 10 days, else unconverted. Retry later. |
| HTTP 404, and the source still answers its probe (`FxRateNotPublishedError`) | The source has no rate for that currency (TWD, VND, KWD, AED …) or date (before 1999, far future) | One request, no retry, no stale fallback. Needs a rate supplied by hand, or the date corrected. |
| HTTP 404, and the probe (EUR→USD on a settled date) is a 404 too | That endpoint is not the rate source: the API moved, or `FX_API_BASE` is wrong | Same as the first row. The 404 says nothing about the currency. |

`scripts/backfill-fx.ts` is the only thing that revisits a posting after ingest. In particular, editing a transaction's date does not re-run FX: after correcting the date of an unconverted receipt, run `--unconverted`.

```bash
# Inside the app container (it has DATABASE_URL). Always --dry-run first.
docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts --dry-run            # every foreign posting, forced
docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts --exponent-mismatch  # only JPY/KRW/KWD…: rows booked at the wrong magnitude before exponents were respected
docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts --unconverted        # retry failed conversions, touch nothing that converted
docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts --unconverted --currency TWD --rate 0.0312   # supply a rate the source does not publish
docker exec -i receipt-assistant npx tsx scripts/backfill-fx.ts --currency TWD --date 2026-10-01 --rate 0.0312   # correct a rate supplied earlier
```

`tsx` is not in the runtime image; `npx` fetches it on first use, so the container needs to reach the npm registry for these.

`--rate` is used only for a date the source answered 404 for, and is recorded in `fx_rates` with source `manual`. It is not applied to a future date, and never replaces a published rate. To replace a manual rate (a typo), name the date with `--date` and leave `--unconverted` out, so the rate on record and every posting converted at it change together; without `--date` the recorded rate is kept and the output says so. The posting PATCH endpoint cannot set a rate by hand: it changes one leg per request, and a base amount changed on one leg fails the balance trigger.

A run that computes what the postings already hold writes nothing, so re-running is free of version bumps. A run that overwrites a rate or base amount a posting already carried inserts a `derivation_events` row first, in the same DB transaction: `entity_type = 'transaction'`, `entity_id` the transaction id, `before` / `after` holding `postings` (per posting id: `fx_rate`, `amount_base_minor`) and `metadata_fx`. A first conversion at ingest is not an overwrite and is recorded by `metadata.fx` alone.

**After deploying the exponent fix, run `--exponent-mismatch` once.** There is no migration for it: rows converted before the fix keep the published rate as their multiplier and stay at the wrong power of ten until the script repairs them. The server checks for exactly that state at boot (`src/fx/magnitude-check.ts`: a posting whose `fx_rate` equals the published rate for its date although its currency and the base differ in decimals) and logs `⚠️  [fx] … booked at the wrong power of ten` with the command. The script ends every run with the same check.

Regression checks, each against a throwaway Postgres (usage in the file header): `scripts/smoke-fx.ts` (the JPY and KWD magnitude cases, both kinds of 404, the targeted re-derive, the no-op and audit-event behaviour, the boot check, and `--rate` supplied, mistyped and corrected) and `scripts/smoke-points.ts`.

Not done:

- The frontend (separate repo) formats every amount as hundredths, so a JPY receipt's own amount renders as ¥50.00 for ¥5,000, and its detail page shows `postings.fx_rate` as "the rate" where `metadata.fx.rates[].rate` is the published one.
- `products.total_spent_minor` is still a sum of native line amounts (`transaction_items.effective_total_minor`), shown as dollars. It is written in two places: `recomputeProductStats` in `src/catalog/product-stats.ts` (the products route's recompute and merge call it, and so does the server applier), and the ingest and re-extract SQL in `src/ingest/items-sql.ts`, which is prompt text. They agree except on two points, both deliberate: the helper resets a product with no counted line left to zero, where the prompt SQL leaves its old numbers (a product a re-extract dropped keeps its count); and the helper takes `liveOnly`, which the routes pass as `false` (deleted transactions count, as in the prompt SQL) and the applier passes as `true`.
- A points leg whose valuation pass never ran (`fx_rate` NULL, as opposed to valued at 0) sits in the totals at its points count and is in neither disclosure block.
