# Plan: sync with Merch Research

Branch `feat/merch-research-sync`, from `feature/etsy-collector-deep-scan` (61ce6c5). Extension version 1.3.0.

Merch Research owns the contract: Collector Sync API (`collector-sync-api.v1.json`, protocol 1) and the integration
guide. This extension adapts to it, not the other way round.

## What was wrong in 1.2.0

| # | Finding | Effect |
|---|---|---|
| 1 | The sync client spoke a private protocol (`/api/collectors/etsy/ads/...`) that no server has | Sync could never work |
| 2 | Page scans were never sent, sessions only in automatic mode | The server could not tell "no ads" from "not read" |
| 3 | Records were marked `synced` per batch, before the session was complete on the server | Retention could delete data that was not safe |
| 4 | A batch that was `uploading` when the browser closed was never sent again; a failed one had no retry | Data stuck for good |
| 5 | The body was rebuilt on every retry (new `sent_at`) | A retry could not be recognised as a duplicate |
| 6 | Batches mixed sessions, running ones too | No session could be closed |
| 7 | Only `http://localhost` was reachable | No server on the network or the internet |
| 8 | One invalid stored setting replaced all settings, `collector_id` included | The installation lost its identity and token |
| 9 | Stopping a scan, or confirming a safety lock, did not call the "session ended" hook | Automatic sync skipped those sessions |
| 10 | `keyword` was empty on failed search pages; a session that crossed midnight was exported without its row | Gaps in the file import |

## Design

- **One sync path.** `src/sync/`: `contract.ts` (types, address rules, error decisions), `mapping.ts` (pure record to
  contract mapping), `planner.ts` (batches), `sync-store.ts` (outbox), `sync-client.ts` (sender). The old client, its
  payload types and the old mock server are removed.
- **The session is the unit.** A session is `synced` only after the server answers `finalized`. Only then do its
  records count as synced for retention.
- **Batches, not whole packages.** The API takes at most 1 MB a request. Batches can resume in the middle, need no more
  than 1 MB of memory each and share the server's page rule with the file import. The ZIP stays for offline delivery.
- **Outbox.** Exact body, SHA-256 and sequence number are stored in IndexedDB before the first request and stay until
  the session is finalized.
- **One job at a time.** The job is stored too, so an alarm or a browser start continues it.
- **Collection is unchanged**, apart from the "session ended" hook and the missing keyword.
