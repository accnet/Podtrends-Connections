# Merch Research: integration guide for the Redbubble collector

Redbubble Collector Sync API 1.0.0, Merch Collector extension 1.2.0 or later. The exact request and answer shapes are in `redbubble-collector-sync-api.v1.json` (OpenAPI 3.1). Where this guide and the schema differ, the schema is right. Merch Research owns both; the extension repository keeps copies.

## 1. Two ways to deliver data

| | File import | Sync |
|---|---|---|
| How | Export the CSV or ZIP and upload it under Settings › Connections › Redbubble › Import | The extension sends ended snapshots itself when a person presses Sync Now |
| Needs a token | No | Yes |
| Formats | Export schema 1.1 and 1.2 | JSON, this guide |

A snapshot is known by its id (`rb_20261215_010203_abc123`). Sent twice, in either order and by either way, it is stored once. The folder scanner of Merch Research follows the same rule.

Automatic sync is the same call made by the extension when a snapshot is complete. It is off: the extension has its own switch, and the server refuses it until an administrator turns it on for the platform and for the connection.

A connection is created for synthetic or for live data and refuses the other. Synthetic snapshots pass every check and are then dropped, because the Redbubble page shows what is stored. Live data is refused until an administrator opens live collection.

## 2. Address, token and headers

| Where the extension runs | Base address |
|---|---|
| On the server itself | `http://localhost:8100` |
| Same local network | `http://<server address>:8100` |
| Anywhere else | `https://<site>/api` |

Every path below is added to the base address, so `hello` is `<base>/collectors/v1/hello`. Plain HTTP would show the token to anyone on the way, so the extension allows `http://` only for this computer and private addresses: `localhost`, `127.0.0.0/8`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`. Everything else needs `https://`.

An administrator creates the connection under Settings › Connections › Redbubble. The token (`ptc_live_` and 32 characters) is shown once. It works for `/collectors/v1` and for Redbubble only.

**Copy configuration** puts address and token on the clipboard in one piece, for "Paste configuration" in the extension. `token` is only there right after it was created; later the same button copies the address alone.

```json
{"type":"merch-research-collector","version":1,"platform":"redbubble","base_url":"https://example.com/api","token":"ptc_live_…"}
```

Refuse any other `type`, `version` or `platform`, and apply the address rules above to `base_url`.

Every request carries:

```
Authorization: Bearer <token>
X-Collector-Protocol: 1
Content-Type: application/json
```

A batch also carries `X-Content-SHA256`: the lower-case hex SHA-256 of the exact body bytes. Bodies are sent without compression.

Send requests from the extension's background worker, with host permission for the address. The API sends no CORS headers. Use `credentials: 'omit'` and `redirect: 'error'`.

## 3. Order of calls

| # | Call | What it does |
|---|---|---|
| 1 | `POST /collectors/v1/hello` | Checks the token; returns limits, the oldest accepted date and whether sync is allowed |
| 2 | `PUT /collectors/v1/sessions/{session_id}` | Registers a snapshot, or updates it. `session_id` is the snapshot id |
| 3 | `PUT /collectors/v1/sessions/{session_id}/batches/{seq}` | Keeps one batch completely or not at all |
| 4 | `POST /collectors/v1/sessions/{session_id}/finalize` | Compares the counts, stores the snapshot and closes the session |
| | `GET /collectors/v1/sessions/{session_id}` | Status and the batches that have arrived |

Every call can be repeated.

**Hello.** Send `collector_id` and `extension_version`. The first `collector_id` a connection sees is the only one it accepts from then on. "Test connection" is this call, and every sync starts with it. Read from the answer, and never hard-code: `minimum_extension_version`, `limits` of one batch (`max_body_bytes`, `max_pages`, `max_observations`), `accept_observations_after`, `sync.manual`, `sync.automatic` and `policy.synthetic_only`.

`accept_observations_after` follows the retention of Redbubble data in Merch Research. With a retention of one day it is yesterday, 00:00 UTC, so sync a snapshot on the day it was taken.

**Session.** `market`, `category`, `sort_type`, `started_at` and `data_class` cannot change after the first call. The answer's `status` decides what comes next:

| Status | Meaning |
|---|---|
| `open` | Send the batches |
| `finalized` | The server already has the whole snapshot, for example from an imported file. Mark it as synced and send nothing |
| `voided` | An administrator removed it. Mark it as closed and send nothing |

An open session takes batches for 7 days after its last registration. After that a batch answers `410 session_expired`; register the session again and continue.

**Batch.** `seq` starts at 0. The same bytes under the same `seq` answer `duplicate`. Other bytes under a used `seq` answer `409 batch_conflict`.

**Finalize.** List the sent batches and the number of pages and products of the whole snapshot. The server counts what it has, builds the snapshot with the rules of the CSV import and stores it, or says what differs. Nothing is visible before this call. The answer's `snapshot.status`:

| Status | Meaning |
|---|---|
| `imported` | Stored now. Merch Research analyses it in the background |
| `duplicate` | The same snapshot was already stored, for example from a file |
| `checked` | Synthetic data: every rule passed, nothing was stored |

## 4. From extension records to the API

### Session (the `sessions` store)

| API field | Source |
|---|---|
| `{session_id}` in the path | `snapshot_id`, unchanged |
| `market` | `country` in lower case, or `us` when it is unknown. Merch Research always files the snapshot under the US store |
| `category`, `sort_type` | Same names |
| `query` | `query`. A search listing is refused; do not send it |
| `started_at` | `started_at` |
| `collection_status` | `status`: `completed` → `completed`, `failed` → `failed`. Other states have not ended and are not sent |
| `trigger` | `manual` when a person pressed Sync, `automatic` when the extension started the upload. Not the trigger of the scan |
| `data_class` | `synthetic` or `live`, as the connection was created |
| `planned_pages` | `target_pages` |

### Page and item (the `observations` store)

One page for every page number that has records, with its records in order of position.

| API field | Source |
|---|---|
| `page_no` | `page` |
| `captured_at` | The earliest `captured_at` of the page's records |
| `rank_method` | `rank_method` of the page's first record |
| `position` | `position`, unique in the page |
| `work_id` | `work_id` as a JSON **integer**. A record without a numeric id is left out, as in the file import |
| `title`, `product_url` | Same names |
| `artist_slug` | Leave it out: Merch Research reads it from `product_url`, uses it to count and never shows it |
| `product_type`, `product_variant`, `image_url` | Same names. Only images on `https://ih1.redbubble.net/` are kept |
| `price`, `currency` | `price`, `currency` (three capital letters), both left out when unknown |
| `rank` | `rank`, left out when unknown |

**Never send the artist's name, the link to the artist's page or the raw preview text.** The API has no field for them.

Leave out what the page did not show. Never send an invented value or an empty string. Replace control characters by a space.

### Finalize

| API field | Source |
|---|---|
| `collection_status` | As for the session |
| `stop_reason` | `block_reason`; left out when there is none |
| `finished_at` | `finished_at` |
| `expected.batches` | Every `seq` that was sent |
| `expected.pages`, `.observations` | Counted over all batches |

## 5. Building batches

- A page is never split over two batches.
- Close a batch before it passes `max_pages`, `max_observations` or `max_body_bytes` of `hello`.
- A snapshot that started before `accept_observations_after` is refused as a whole. Do not send it; say so and keep its data.
- A snapshot holds at most 50,000 products.

Example batch:

```json
{"pages":[{"page_no":1,"captured_at":"2026-12-15T02:00:05.814Z","rank_method":"page_1_direct",
  "items":[{"position":1,"work_id":9000000000001,"title":"Sample Design 1",
    "product_url":"https://www.redbubble.com/i/t-shirt/Sample-Design-1-by-sample-artist/9000000000001/SAMPLE",
    "product_type":"t-shirt","price":20.5,"currency":"USD","rank":1}]}]}
```

## 6. Outbox: how no data gets lost

1. Build the batch once and store its exact bytes, SHA-256 and `seq` before the first request.
2. On every retry send those stored bytes. Never build the body again: one changed byte is a `batch_conflict`.
3. A batch is confirmed only after a `200` whose `payload_sha256` equals your own. Do not send it again, but keep its bytes until the session is finalized: `409 incomplete` can ask for it.
4. Mark a snapshot as synced only after finalize answers `finalized`, or the session call answers `finalized`.
5. One sync runs at a time per installation. The browser can stop the background worker at any moment, so the next start continues from the stored outbox.
6. Cleaning up old records skips a snapshot that is being sent or waits to be sent.
7. A snapshot that was sent must not be collected further. Start a new one.

## 7. Errors

The body is `{"detail": "...", "error_code": "..."}`. Decide by `error_code`, never by the text.

| Answer | What to do |
|---|---|
| No answer, timeout, `5xx`, `503 store_unavailable` | Retry the same bytes: after `Retry-After`, else after 5 s, doubling up to 15 min, with jitter |
| `429 rate_limited` | Wait `Retry-After`, then continue. The limit is 120 requests a minute |
| `400 checksum_mismatch`, `400 client_disconnected` | Retry the same bytes. After the second time, stop and report |
| `401 invalid_token`, `token_revoked`, `token_expired` | Stop, keep the outbox, ask for a new token |
| `403 connection_disabled`, `sync_paused`, `policy_not_approved` | Stop, keep the outbox, show the reason. Do not retry by itself |
| `403 automatic_sync_disabled` | Turn the extension's automatic sync off. Manual sync still works |
| `404 session_not_found` | On a batch or finalize: register the session once, then retry. On registration: another connection sent this snapshot; stop and report |
| `409 collector_mismatch`, `collector_in_use` | Stop. The installation and the connection do not belong together; an administrator has to look at it |
| `409 session_conflict` | Stop this snapshot and report `fields` |
| `409 batch_conflict` | Read the session, compare `payload_sha256`. The batch that the server has is done; give your other content a new `seq` |
| `409 page_scan_conflict` | Stop this snapshot and report `pages` |
| `409 snapshot_conflict` | The snapshot was stored before with other content, for example from a file. Stop and report |
| `409 session_finalized` | Read the session. Mark it as synced if it is `finalized` |
| `409 incomplete` | Send the batches in `missing_batches`, then finalize again |
| `409 count_mismatch` | Keep everything and report `differences`. Do not change `expected` to fit |
| `410 session_expired` | Register the session again, then continue |
| `413 payload_too_large` | Nothing was stored. Build smaller batches from this one |
| `415`, `426 unsupported_protocol`, `426 extension_outdated` | Stop, keep the outbox. The extension needs an update |
| `422 query_not_supported`, `session_too_large` | Stop this snapshot and say why. Nothing can be retried |
| `422 snapshot_rejected` | The snapshot fails the rules of the CSV import. Stop it and report `reason` and `hint` |
| `422 invalid_payload` | Nothing was stored and a retry cannot help. Keep the batch and report `fields` |
| `422 observation_too_old`, `clock_skew` | Report. For `clock_skew`, compare this computer's clock with `server_time` |

## 8. Safety

- Keep the token in the extension's own storage, never in `storage.sync`, a log, an error report or an export.
- One connection serves one installation, known by `collector_id`. A new browser profile makes a new `collector_id`: revoke the old connection and create a new one that replaces it.
- A reset in the extension deletes local data only. It never deletes anything in Merch Research.
- When Redbubble shows a CAPTCHA or an access error, stop. Never try to get around it.
- Merch Research never contacts Redbubble for this API; it stores what the extension read.

## 9. File import

The import takes the ranking CSV, or the extension's ZIP with it, up to 25 MB packed and 180 MB unpacked. The columns are those of export schema 1.1 and 1.2. Columns with the artist's name, the link to the artist's page and the raw preview text are dropped when the file is read.
