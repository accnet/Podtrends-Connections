# Test report: sync with Merch Research (1.3.0)

Date: 2026-12-15. Branch `feat/merch-research-sync`. Only invented listings with synthetic ids; no request reached Etsy.

## Checks

| Check | Command | Result |
|---|---|---|
| Types | `tsc --noEmit` | clean |
| Lint | `pnpm lint` | clean |
| Unit and integration | `pnpm test` | 118 of 118 |
| Builds | `pnpm build` | Chrome MV3 and Firefox MV2 |
| End to end, Chromium 131 | `pnpm e2e chrome` | 15 of 15 |
| End to end, Firefox 161 | `pnpm e2e firefox` | 16 of 16 |

The unit tests run against a fake server that checks every request and answer with the contract in `docs/merch-research/`.

## End to end

The built extension runs in a real browser and scans an invented Etsy behind a local proxy that refuses every other host. A
test Merch Research (dashboard, API and PostgreSQL) receives the data. After each sync the rows of the server are compared with
IndexedDB, sighting by sighting.

| # | Scenario | What is checked |
|---|---|---|
| 1 | Connect | Created in Merch Research, Copy configuration, Paste configuration, Test connection; both sync switches are off in a new installation |
| 1b | Another host over HTTPS | Permission for that one host only. Firefox only: Chrome asks with a window that a test cannot answer |
| 2 | Collect a session | Nothing leaves the extension before Sync Now |
| 3 | Export a ZIP | One session |
| 4 | Import the file in Merch Research | All 96 sightings |
| 5 | Sync Now for the same session | Acknowledged; no row is added |
| 6 | A new session through the API | Equal on both sides; a second Sync Now sends only `hello` |
| 7 | Etsy Ads page | The listing is there at once, enrichment still pending |
| 8 | Import the same file again | "Nothing new", totals unchanged |
| 9 | Answer lost after the server stored a batch, and after finalize | Same bytes sent again, every row once |
| 9b | Server stores a batch and never answers | Times out after 25 s, every row once |
| 10 | Merch Research offline | Data kept, goes out later without a click |
| 11 | Browser killed during a sync | Continues after the restart; a confirmed batch is not sent again |
| 12 | Wrong token, then a replaced one | Clear message, nothing sent, data kept; the new token continues |
| 13 | Automatic sync | Refused until Merch Research allows it, then sent by itself when the session ends |
| 14 | Factory Reset | Extension empty, switches off, token gone; every row in Merch Research unchanged |

## Benchmark

`pnpm benchmark:sync` against the same test API on one computer, sessions of 250 pages with 16 ads. Node with an in-memory
IndexedDB, so a browser takes longer for its own database.

| Listings | Sightings | Sessions | Requests | Sent | Sync | Slowest request | Second run |
|---|---|---|---|---|---|---|---|
| 1,008 | 1,600 | 2 | 8 | 0.5 MB | 0.5 s | 94 ms | 1 request, 0 sightings |
| 10,000 | 16,000 | 5 | 32 | 4.8 MB | 3.5 s | 123 ms | 1 request, 0 sightings |
| 40,000 | 64,000 | 16 | 113 | 19.1 MB | 16.5 s | 172 ms | 1 request, 0 sightings |

A connection may send 120 requests a minute. Larger amounts wait for `Retry-After` and continue.

The same data exported as ZIP and imported by file gives the same sightings, pages and listings, compared by checksum over all
81,600 sightings. The extension also syncs the same three sizes with the API version that is live today (contract 1.0.0).

## Not tested

- A real Etsy page, a signed Firefox package, and Chrome from the Web Store.
- The public address of Merch Research with its proxy and request limits.
