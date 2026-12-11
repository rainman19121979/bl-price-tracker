# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

BrickLink Price Tracker -- a web service that collects, historizes, and visualizes BrickLink LEGO price data. Multi-user capable, each user brings their own BrickLink API key. Price data is shared across users, watchlists are per-user.

## Tech Stack

- **Runtime:** Node.js 20+, TypeScript
- **Frontend:** Next.js 14 (App Router), Tailwind CSS + shadcn/ui, Recharts
- **Backend:** Next.js API Routes
- **Auth:** NextAuth.js (Auth.js v5), session-based with HTTPOnly cookies, Credentials provider
- **ORM:** Prisma with PostgreSQL 15+
- **State/Cache:** Redis (crawler state, pacing, registration toggle)
- **Validation:** Zod
- **Charts:** Recharts (sparklines, price history)
- **Workers:** Plain TypeScript loops via tsx (no BullMQ -- removed in favor of dynamic picking)

## Common Commands

```bash
npm install                    # Install dependencies
npm run dev                    # Dev server on port 3000
npm run build                  # Production build
npm start                      # Production server
npm run crawler                # Start crawler worker (sold/stock alternation loop)
npm run scheduler              # Start scheduler (cleanup + auto-sync + BSX-import)
npm run check                  # Run typecheck + lint + build
npx prisma migrate dev         # Run migrations (dev)
npx prisma migrate deploy      # Run migrations (prod)
npx prisma generate            # Regenerate Prisma client
npx prisma studio              # DB browser GUI
```

**Important:** After `npm run build`, restart `npm run dev` -- otherwise CSS may be missing.

## Architecture

### Data Flow
BrickLink API (OAuth 1.0, worldwide -- no `country_code`) -> Crawler loop (dynamic picking) -> PostgreSQL (upsert/dedup) -> Next.js API routes (per-user seller/buyer country filter) -> React frontend

### Key Design Decisions

- **No queue system:** Crawler picks dynamically from `user_watchlists` based on staleness (per-user `freshDays` setting, default 180 = 6 months, UI configurable in month steps). The `crawl_queue` table exists but is not actively used. Settings API blocks `freshDays` values that would require more calls than the user's `dailyLimit` (minus external estimate).
- **Sold + stock alternation:** Crawler alternates between `sold` (price history) and `stock` (current offers) via Redis `crawler:lastType`. If one side is all fresh, only the other is fetched.
- **Per-user crawler opt-in:** Each user has a `crawlerEnabled` boolean flag. No global toggle. Crawler only uses API keys from users with `crawlerEnabled=true`.
- **Per-lot inventory:** Watchlist entries are linked via `bl_inventory_id` (BrickLink lot ID), not just part+color+condition. This means the same part can appear multiple times if listed as separate lots. Unique constraint: `(userId, blInventoryId)`.
- **Median pricing:** Market prices shown as median (robust against outliers) alongside weighted average (`qty_avg`). Trend arrows compare 30-day median vs 60-day median.
- **Country filter (fetch-once, filter-many):** BL API is called **without** `country_code` -- data for all seller countries is stored in `price_sales` (`seller_country`, `buyer_country`) and `price_stock` (`seller_country`). Each user configures two filters in `/settings`: `sellerCountries` (default DE) restricts both sold + stock; `shippingCountries` restricts sold by buyer country. Toggle in UI at any time without re-crawling. `getCountryFilters()` in [src/lib/user-settings.ts](src/lib/user-settings.ts) returns both. `price_daily` rollup is stored under the sentinel `sellerCountry='XX'` (global across sellers); per-country daily aggregates would require re-splitting `price_detail` by seller -- callers use `price_sales` directly for country-filtered aggregation.
- **Dynamic pacing:** Crawler has two modes: Full-speed (parts without data, `86400/dailyLimit` delay) and maintenance (all parts have data, `86400/(totalLots*2/freshDays)` delay). Switches automatically.
- **Per-condition timestamps:** `parts` has 4 crawl timestamps: `lastSoldCrawlN/U`, `lastStockCrawlN/U`. Prevents marking Used as "fresh" when only New was crawled.
- **VAT included:** BL API called with `vat=Y` parameter for gross prices matching the website.
- **Priority crawling:** Parts with `changedAt` set (after sync detects sales) are crawled first.
- **Rolling 24h rate limit:** BrickLink uses a rolling 24h window (not midnight reset). Each API call is logged in `api_call_log` table. Budget = `dailyLimit - COUNT(calls in last 24h)`. Old entries cleaned up after 48h by scheduler.
- **External callers:** Users can register external tools (e.g. BrickSync) sharing the same API key with their polling interval. Estimated daily calls shown in dashboard.
- **External REST API:** Bearer-Token-authenticated endpoints under `/api/external/*` for third-party tools (external inventory managers, BrickSync, N8N). Tokens managed via `external_tokens` table + `/settings` UI. Endpoints:
  - `GET /price` — single lookup
  - `POST /price/batch` — up to 100 items
  - `POST /watchlist/lots` — push lots (upsert into user_watchlists WITHOUT BL inventory fetch — recommended for external inventory-manager integration; supports `?skipPriceFetch=true`)
  - `DELETE /watchlist/lots` — remove lots (query `?blInventoryId=N` or body `{blInventoryIds:[...]}`)
  - `POST /inventory/sync` — full BL sync (legacy, only when no external pusher)
  - `POST /inventory/recompute` — recompute suggested-price cache only, no BL calls
  - `GET /sales` — paginated sales list (filters: `platform=BL|BO`, `since=YYYY-MM-DD`, `until=`, `limit`, `offset`)
  - **`POST /price/batch` mit optionalem `blInventoryId` pro Item:** wenn mitgeschickt, matched der Handler den zugehoerigen `user_watchlists`-Eintrag und liefert zusaetzlich `saleRate`, `priceLocked`, `myPrice` im Response. Wird von der BrickStore-Extension (`extensions/brickstore/bricklink-price-tracker.bs.qml`) genutzt: bei `priceLocked=true` schreibt sie `myPrice`, sonst `suggestedPrice`, plus `saleRate` als Rabatt.
  
  Every response (success or error) includes `apiUsage: {used, external, limit, remaining}` — the rolling 24h BL API budget snapshot. Middleware allows `/api/external/*` through token-auth only. Shared logic in `src/lib/external-price.ts` (`authenticateBearer`, `validateRequest`, `computeExternalPrice`, `getApiUsageFor`) and `src/lib/watchlist-lots.ts` (`upsertLot`, `deleteLots`, `validateLot`). Full docs in `API.md`.
- **Deduplication:** BL returns 6 months of sales on every crawl -- use `INSERT ... ON CONFLICT DO NOTHING` with the extended dedup indexes. `idx_sales_dedup` = `(part_id, date_ordered, unit_price, quantity, buyer_country, new_or_used, seller_country, completeness) NULLS NOT DISTINCT` (migration `20260815120000`). `idx_stock_dedup` analog auf price_stock. `NULLS NOT DISTINCT` verlangt PG 15+ und behandelt zwei NULL-completeness-Werte als "gleich" — ohne das würden Non-SET-Zeilen (completeness=NULL) nicht dedupen.
- **Stock hat kein seller_country pro Entry (BL liefert das nicht):** deshalb crawlt der Tracker Stock pro `sellerCountries[i]` einzeln mit BL-Parameter `country_code=X` (Server-seitiger Filter). Gespeichert wird mit `seller_country=X` statt `'XX'`. Für Bestandsdaten und Fälle wo der Country-Crawl noch nicht durchgelaufen ist, matcht jede `sellerCountries`-Aggregation zusätzlich `OR seller_country = 'XX'` (Fallback). Sold-Crawl bleibt weltweit weil dort pro Entry seller/buyer-Codes vorhanden sind — SQL-Filter reicht. Umsetzung: `fetchPriceData` in `src/lib/fetch-prices.ts` bekommt optional `stockCountryCodes`, alle Caller (`computeExternalPrice`, `upsertLot`, Crawler `processStock`, Detail-Refresh-Route) reichen `sellerCountries` durch.
- **Completeness-Fallback bei Aggregation:** Alt-Sales aus der Zeit vor der Completeness-Migration sind mit `completeness=NULL` gespeichert. Watchlist mit `completeness='C'/'I'/'S'` würde diese Sales nicht matchen. `getStatsForLot()` in `lot-pricing.ts` fällt bei fehlendem exakten Match auf `completeness=NULL` zurück -- deckt auch Minifig-SETs ab wo BL den Split gar nicht implementiert.
- **Cache-Konsistenz:** `fetchPriceData` ruft am Ende `recomputeAllLotsForPart` auf. Damit ist der Watchlist-Cache (`user_watchlists.suggestedPrice`) auch nach externem-API-triggered Fetch aktuell (nicht nur nach Crawler-Worker-Run).
- **External API bevorzugt Cache bei blInventoryId-Match:** `computeExternalPrice` in `external-price.ts` liefert bei mitgeschicktem `blInventoryId` den gecachten `user_watchlists.suggestedPrice` statt LIVE zu berechnen. Grund: die LIVE-Berechnung setzt sold7d/30d/60d/90dMedian hardcoded auf 0 (nur 6M + Stock werden aggregiert) — Formeln die Zeit-Buckets nutzen bekommen sonst falsche Werte. Der Cache ist von `recomputeLotPricing` mit allen Buckets korrekt gefüllt.
- **Crawler-Priorisierung (`workers/crawler.ts`):** drei Prioritätsebenen: (1) `changedAt` (Inventar-Änderung), (2) Missstände (Country-Mismatch: neueste Stock-Snapshot enthält nur `'XX'` obwohl User `sellerCountries` gesetzt hat -> forced Stock-Job mit `country_code=X`), (3) Rotation nach `freshDays`. Budget: `0.80 * (dailyLimit - externalCalls - maintenanceCallsPerDay)` als Boost für Missstände, 20% Reserve für Spikes. `calculateDelay` und `findNextJob` implementieren das gemeinsam. Boost + Missstand-Zaehler werden im Dashboard-Stats-Endpoint gespiegelt. **Nachholen:** der Rest des 80%-Boost-Budgets geht an ueberfaellige Lots (sold/stock aelter als `freshDays`, z.B. nach BL-Ausfall), gezaehlt per `countOverdueCalls` in `src/lib/crawl-backlog.ts` (pro Teil+Zustand, SETs x3). Ohne das laeuft der Crawler exakt im Erhaltungstempo und baut Rueckstand nie ab. Seit 2026-12-11 nutzt das Nachholen das **ganze** freie Boost-Budget, solange etwas ueberfaellig ist (vorher auf die Rueckstandsmenge pro Tag begrenzt = Abbau ueber 24 h verteilt).
- **BL-Ausfall abfangen (`src/lib/bl-status.ts`):** BL liefert bei Wartung eine HTML-Seite (oft HTTP 200). `BrickLinkClient` wirft dann `BrickLinkApiError` mit `unavailable=true` (auch bei 5xx, Netzfehler, Timeout 30 s). Gemeinsamer Zustand in Redis `bl:status`, Backoff 30 s -> verdoppelt -> max. 6 h. Crawler wartet die Pause ab, Erfolg loggt "wieder erreichbar". `fetchPriceData` fragt waehrend der Pause gar nicht, schluckt einen Ausfall **nie** und setzt Crawl-Zeitstempel nur, wenn mindestens ein Abruf geklappt hat (vorher wurden Teile bei Ausfall faelschlich als frisch markiert). Stock-Snapshot wird erst nach erfolgreichem Abruf ersetzt. Externe API antwortet bei Ausfall/Kontingent-Ende fuer bekannte Teile mit alten Daten + `staleReason`, `POST /watchlist/lots` speichert das Lot trotzdem, Refresh-Knopf gibt 503. Dashboard zeigt Banner.
- **API key encryption:** AES-256-GCM for stored BrickLink OAuth secrets.
- **hb-tool als Quelle (Inventar + Bestellungen, seit 2026-11-14):** BrickSync ist abgeschaltet, hb-tool (`/root/hb-tool`, Port 8100) ist Master fuer Bestand und Bestellungen. Ist `users.hbtool_url` + `hbtool_token_enc` gesetzt, holt der Scheduler alle 5 Min `GET /api/tracker/inventory` (kompletter Bestand, ETag/304) und `GET /api/tracker/orders?changedSince=` (Cursor `hbtool_orders_cursor`, inklusive Ueberschneidung) und **ueberspringt BL-Auto-Sync und BSX-Import** fuer diesen User. `syncBricklinkInventory` wirft fuer hb-tool-User grundsaetzlich (Sperre, deckt auch `/api/external/inventory/sync` ab); der "Sync jetzt"-Knopf auf `/watchlist` (`/api/inventory/sync-now`) holt dann von hb-tool. Inventar: Abgleich per `blLotId`, nur geaenderte Lots werden geschrieben + neu bepreist, fehlende geloescht (`changedAt` -> Crawler-Vorrang **nur wenn die Menge sinkt**, also bei Verkauf; Preisaenderungen kommen von hb-tools Preis-Automatik ~1.000/Tag und haben den Crawler sonst verstopft) -- Bremse: schrumpft der Bestand um >20 % (ab 50 Lots), wird nichts geaendert (`force` per UI-Button "Trotzdem uebernehmen"). `saleRate` nur uebernehmen wenn hb-tool ihn liefert (fuehrt aktuell keinen Rabatt). Completeness `B` (hb-tool/BL-Inventar) -> `I`. Bestellungen: pro `(platform, orderId)` werden alle `my_sales`-Zeilen ersetzt (nur wenn sich etwas aendert) -> Stornos (`cancelled`), Testkaeufe (`test`) und Nicht-EUR loeschen die Zeilen, Erstattungen (`refundedQuantity`) werden abgezogen. `unitPrice` ist der bezahlte Preis nach Rabatt (BSX hatte den Listenpreis). Alte BSX-Bestellungen vor hb-tools Start (28.06.2026) bleiben unberuehrt. Code: `src/lib/hbtool-source.ts`, `src/lib/hbtool-sync.ts`, UI `HbtoolSection` (Settings, admin-only), Routen `/api/settings/hbtool-{test,sync}`. **Gemeinsames BL-Kontingent:** hb-tool und Tracker teilen einen BL-Schluessel (5.000/24h). `fetchHbtoolBudget` (`src/lib/hbtool-budget.ts`) holt bei jedem hb-tool-Lauf `GET /api/tracker/budget?trackerUsed24h=N` und legt die Zuteilung in Redis (`hbtool:budget:{userId}`). `getExternalCallCount` liefert dann `dailyLimit - Zuteilung`, damit rechnen alle Budget-Pruefungen (`limit - eigene - extern`) automatisch mit der Zuteilung. Abgelaufen (`validUntil`) -> Notwert 300. 404 (Endpunkt fehlt) -> manuelles Limit + Schaetzung wie bisher. Abschalten der Quelle loescht die Zuteilung. Spezifikation: Gedächtnis (Projekt main) "Schnittstelle hb-tool" unter projekte/bl-price-tracker/.
- **Bootstrap-only registration:** `/register` (Page + API) sind nur erreichbar solange `userCount === 0`. Der erste Aufruf legt den Admin-Account an, danach 404 -- Selbst-Registrierung ist per Design dauerhaft dicht (BL API TOS-Risiko: geteilte Preis-DB mit fremden BL-Accounts). Zusätzliche User anlegen: aktuell nur per DB (`psql`/Prisma-Studio). Der frühere Redis-Toggle `app:registration_open` und `src/lib/app-settings.ts` sind entfernt.
- **Preisdaten Export/Import (`/api/admin/prices/{export,import}`):** Admin-only NDJSON-Endpoint für Instanz-Umzug oder Merge zwischen eigenen Instanzen. Export enthält nur Parts + Sales + Stock + Daily -- keine User/Watchlist/Keys/my_sales. Import ist additiv (`ON CONFLICT DO NOTHING`), partId wird über `(partNo, colorId, itemType)` remapped, betroffene daily-Rollups werden nach dem Sales-Merge via `recomputePriceDaily()` neu berechnet. UI in `PricesExportImportSection`, unter Settings → Backup & Restore.
- **Pricing formulas:** Per-user configurable pricing rules with filters (item type, condition, color, category). Safe expression parser with 26+ variables (incl. `myCost`). See `src/lib/pricing-engine.ts`. Formulas round output to 3 decimals (BrickStore/BrickLink standard). **`myCost` from BL is per-unit** (Stück-Einkaufspreis) — nicht durch `myQty` teilen! (Live-verifiziert 2026-08-16 via `getInventory`.)
- **Internationale Verkaufs-Variablen (seit 2026-12-09):** `soldIntl6mMedian`, `soldIntl6mAvg`, `soldIntl6mCount` = `price_sales` der letzten 6 Monate **ohne** Laenderfilter (`fetchIntlSoldStatsForParts` in `lot-pricing.ts`). Nur im Lot-Cache; Live-Rechnungen (pricing-preview, export-bsx, watchlist/value, analytics, external-price ohne Lot) setzen sie nicht -> 0. Formeln muessen so gebaut sein, dass 0 auf die deutschen Werte zurueckfaellt (Holgers Formel: `sold6mCount < 5 ? (soldIntl6mCount >= 20 ? soldIntl6mMedian * 0.90 : sold6mMedian) : sold6mMedian`).
- **Price lock:** Watchlist items can have `priceLocked=true` to skip formula evaluation (for B-grade goods, closeouts etc.). BSX export uses `myPrice` for locked items regardless of formula.
- **Minimal feature set (Public-Release).** Nur Preis-Tracking + Empfehlungen + Sales-View. Alle AI-Features, Part-Out-Analyse, Restock-Recommendation und Insights sind entfernt.
- **Lot pricing cache:** `suggestedPrice`, `marketStockMedian`, `marketSoldMedian`, `trend` are **persisted on `user_watchlists`** and recomputed by triggers (Crawler after sold/stock update, Inventory-Sync, Watchlist PUT, Settings update on formula change). Watchlist API reads cached values directly — no live aggregation. **Auch die Wert-Kacheln (`/api/watchlist/value`) und die Dashboard-Auswertung (`/api/dashboard/analytics`: Ladenhueter, Durchsatz, Preisabweichung) lesen nur den Cache** (seit 2026-12-10; vorher Live-Aggregation 90-165 s, mehrere parallele Aufrufe haben den Prisma-Pool mit 5 Verbindungen erschoepft -> 500er/"Netzwerkfehler" bei Sync jetzt). Neue Auswertungen ueber alle Lots immer aus dem Cache bauen, nicht live ueber `price_stock`. See `src/lib/lot-pricing.ts`. Backfill script: `scripts/backfill-lot-pricing.ts`.
- **Sales page (`/sales`):** shows imported BSX orders — KPI cards (30/90/180d + total), 12-month bars, top-10 parts by quantity, paginated + filterable list (platform, part-no/color search). Data source is exclusively BSX-import into `my_sales`. Customer field stays in DB but is not shown.
- **BSX-Export (`/api/watchlist/export-bsx`):** 1:1 round-trip mirror of the user's BL inventory with only the recommended price differing. Field mapping is critical: `<Remarks>` gets `user_watchlists.remarks` (private storage location like `TA039`), `<Comments>` gets `description` (public BL description). `<Cost>` = `myCost` **direkt** (BL liefert bereits per-Stück, wir speichern 1:1). `<LotID>` = `blInventoryId` — BrickStore matches by this on re-upload and preserves everything else. `<DateAdded>` from `bl_date_added` (BL `date_created`). Only lots with `bl_inventory_id` are exported (safety — no round-trip anchor otherwise). Locked-price lots (`priceLocked=true`) use `myPrice` regardless of formula.
- **External API:** `/api/external/price?partNo=…&colorId=…&itemType=…&condition=…` with Bearer token (table `external_tokens`). Returns suggested price + market medians, creates parts on-demand if not in DB, deletes them on BL 404. Middleware allows `/api/external` through token-auth-only. See `src/app/api/external/price/route.ts`.
- **HTML entities:** BL API returns names with `&#40;` etc. — always decode via `decodeHtmlEntities()` from `src/lib/html-entities.ts` before storing.
- **SQL performance:** When aggregating `price_stock` for "latest snapshot", use `WITH latest AS (SELECT DISTINCT ON ...)` + JOIN, **never** correlated subquery `fetched_at = (SELECT MAX(...) FROM price_stock ps2 WHERE ...)` — that pattern caused 4-43s queries when scanning multiple parts.

### Key Helpers

- **`src/lib/find-part.ts`** -- `findPart(partNo, colorId)`: Looks up a part trying item types in order PART -> MINIFIG -> SET. Used by `/api/prices/[partNo]/[colorId]/*` routes.
- **`src/lib/session-helpers.ts`** -- `getUserId(session)`: safely extract numeric user id from a NextAuth session. Prefer over `parseInt(session.user.id)` in new code (validates shape, returns null on invalid).
- **`src/lib/formatters.ts`** -- Shared formatting utilities: `timeAgo`, `dataAgeColor`, `fmt`, `formatEur`, `formatDate`, `formatDiffPercent`. Always import from here instead of duplicating formatting logic.
- **`src/lib/user-settings.ts`** -- Per-user shipping country filter.
- **`src/lib/price-daily-rollup.ts`** -- `recomputePriceDaily(keys)`: rechnet Aggregat-Zeilen in `price_daily` fuer betroffene `(partId,date,newOrUsed)`-Kombinationen neu aus `price_sales`. Nur Non-SET-Parts (SETs bleiben ausserhalb des daily-Caches, wie im Crawler). Genutzt vom Preisdaten-Import.
- **`src/lib/semver-compare.ts`** -- `isVersionNewer(latest, current)`: minimaler Semver-Vergleich fuer die Update-Anzeige. Kein npm-`semver`-Package, ~30 Zeilen.
- **`/api/version` (public) + `/api/version/check` (admin-only)** -- Version-Endpoints fuer die Update-Anzeige. `check` cached 6h in Redis, ruft GitHub Releases API, timeout 5s, fail-open (UI zeigt nur aktuelle Version wenn GitHub down). Sidebar-Component `src/components/layout/sidebar.tsx` fetcht beim Mount + jede Stunde, zeigt Update-Badge wenn `hasUpdate=true`, oeffnet `UpdateModal` mit Copy-Command.
- **`src/lib/encryption.ts`** -- AES-256-GCM encrypt/decrypt for API key secrets.
- **`src/lib/bricklink-api.ts`** -- BrickLink OAuth 1.0 client with getPriceGuide and getInventory.
- **`src/lib/api-usage.ts`** -- Rolling 24h API call tracking: getUsage, logApiCall, cleanupOldLogs, getExternalCallCount (estimates external calls from per-key `externalCalls` JSON).
- **`src/lib/pricing-engine.ts`** -- Safe expression parser for pricing formulas: evaluateFormula, findMatchingRule, validateFormula.
- **`src/lib/lot-pricing.ts`** -- Pricing-cache compute: `recomputeLotPricing(watchlistId)`, `recomputeAllLotsForPart(partId, condition)`, `recomputeAllLotsForUser(userId)`. Last variant uses UNNEST batch-update for ~9k lots in ~12s.
- **`src/lib/fetch-prices.ts`** -- `fetchPriceData(part, condition, apiKeyId)`: BL sold + stock fetch + DB save + per-condition timestamp update. Reused by `/api/external/price`, `/api/inventory/sync-and-fetch`, `/api/external/watchlist/lots`.
- **`src/lib/inventory-sync.ts`** -- `syncBricklinkInventory(userId)`: shared inventory sync logic. Calls `recomputeAllLotsForUser` at the end. Nur noch fuer User ohne hb-tool-Quelle.
- **`src/lib/hbtool-sync.ts`** -- `runHbtoolSync(userId, {force?, ordersFromStart?})`: Inventar + Bestellungen aus hb-tool, schreibt `hbtool_last_error`.
- **`src/lib/html-entities.ts`** -- `decodeHtmlEntities(str)`: decodes `&#nnn;`, `&amp;`, `&lt;`, etc. from BL responses.

### Database

- `users` -- accounts with `crawlerEnabled`, `autoSyncInventory`, `freshDays`, `pricingFormulas`, `shippingCountries` (buyer filter), `sellerCountries` (seller filter, default `DE`), `isAdmin`, hb-tool-Quelle (`hbtool_url`, `hbtool_token_enc` AES, `hbtool_orders_cursor`, `hbtool_inventory_etag`, `hbtool_last_{inventory,orders}_at`, `hbtool_last_error`)
- `user_api_keys` -- encrypted BrickLink OAuth credentials per user, daily limit, `externalCalls` (JSON)
- `api_call_log` -- rolling 24h API call tracking per key (id, apiKeyId, createdAt)
- `parts` -- master data with per-condition crawl timestamps (`lastSoldCrawlN/U`, `lastStockCrawlN/U`)
- `price_daily` -- daily aggregates per part/condition (min, max, avg, qty_avg)
- `price_sales` -- individual sales, **partitioned by month** on `date_ordered`, dedup via unique index
- `price_stock` -- Angebots-Schnappschuesse. **Nur der neueste je (Teil, Zustand, Vollstaendigkeit, Land) wird behalten** (`src/lib/stock-retention.ts`, Scheduler 1x/Tag, nur Teile mit Stock-Crawl in den letzten 3 Tagen). Alle Leser nutzen ohnehin nur den neuesten; der aeltere Rest bleibt stehen, wenn BL keine neuen Angebote liefert (Fallback). Am 2026-12-11 einmalig 9,38 Mio alte Zeilen entfernt (12,7 -> 3,3 Mio, 2,9 GB -> 627 MB), Sicherung: NAS `Backup/bl-price-tracker/price_stock_alte_snapshots_bis_2026-12-11.csv.gz`
- `user_watchlists` -- per-user tracked parts with `bl_inventory_id`, `description` (public BL description), `remarks` (private BL storage location like `TA039`), `myPrice`, `myQuantity`, `saleRate`, `myCost` (**per-Stück-Einkaufspreis**, 1:1 wie von BL geliefert), `bulk` (BL bulk qty, default 1), `blDateAdded` (BL `date_created`), `prevQuantity`, `changedAt`, `priceLocked`, alert thresholds, **and the pricing cache: `suggestedPrice`, `suggestedRuleName`, `marketStockMedian`, `marketSoldMedian`, `marketStockAvg`, `marketSoldAvg` (mengengewichtet), `marketSold90dQty`, `marketSold90dAvg` (Marktverkaeufe 90 Tage, fuer Dashboard), `trend`, `pricingComputedAt`**
- `my_sales` -- detected own sales (quantity decrease during sync), tracks price, quantity, timestamp
- `external_tokens` -- API tokens for external integrations (`/api/external/*`), managed via `/settings`
- `crawl_queue` -- legacy table (exists in schema but crawler picks dynamically instead)

### Crawler

Simple `while(true)` loop in `src/workers/crawler.ts`. No BullMQ, no queue table. Per-user `crawlerEnabled` flag controls which users' parts get crawled. Alternates sold/stock. Dynamic pacing: full-speed for new parts, maintenance mode when all have data. Per-user `freshDays` setting controls staleness threshold. Priority crawling for recently changed items (`changedAt`).

### Scheduler

Simple `while(true)` loop in `src/workers/scheduler.ts`, runs every 5 minutes:
- Cleanup of old `api_call_log` entries (>48h)
- Ueberholte `price_stock`-Schnappschuesse entfernen (1x/Tag, `pruneSupersededStockSnapshots`)
- hb-tool-Abruf (Inventar + Bestellungen) fuer User mit hb-tool-Quelle, jeden Lauf (5 Min)
- Auto-sync BrickLink inventory for users with `autoSyncInventory=true` (max. 1x/24h) -- nicht fuer hb-tool-User
- Import new BSX order files from each user's configured `bsxOrdersDir` (read-only, 30-min interval) -- nicht fuer hb-tool-User (BrickSync ist abgeschaltet)
- Market report check (hourly): weekly Sunday 06:00 or threshold-based trigger (`detectSignificantChange`)

### Admin Features

- Crawler page (`/crawler`) -- admin-only, shows recently crawled parts with condition badge
- Admin flag set directly in database (`isAdmin` on users table)

### Services (systemd)

All three processes run as systemd services with auto-restart:
```bash
systemctl restart pricetracker-web       # Dev server (port 3000)
systemctl restart pricetracker-crawler   # Crawler worker
systemctl restart pricetracker-scheduler # Scheduler + BSX-import
systemctl status pricetracker-web        # Check status
journalctl -u pricetracker-crawler -f    # Live log
```

### Port Layout (Local)

- Price Tracker (Next.js): 3000
- PostgreSQL: 5432 (database: `pricetracker`)
- Redis: 6379
- Prisma Studio: 5555 (optional, `npx prisma studio`)
- Picklist-App (existing): 5000
