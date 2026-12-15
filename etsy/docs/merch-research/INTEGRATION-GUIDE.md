# Merch Research: integration guide for the Etsy Ads collector

Collector Sync API 1.1.0, extension 1.3.0 or later. The exact request and answer shapes are in `collector-sync-api.v1.json` (OpenAPI 3.1), the exported files in `etsy-ads-export-package.v2.json` (JSON Schema). Where this guide and a schema differ, the schema is right. Merch Research owns all three; the extension repository keeps copies.

## 1. Two ways to deliver data

| | File import | Manual sync |
|---|---|---|
| How | Export a ZIP in the extension and upload it under Settings › Connections › Etsy Ads › Import | The extension sends ended sessions itself when a person presses Sync Now |
| Needs a token | No | Yes |
| Formats | Export schema 2 (extension 1.2 and later) and schema 1 (1.0, 1.1) | JSON, this guide |

Both ways store the same pages and sightings under the same ids. The same data sent twice, in either order and by either way, is stored once.

Automatic sync is the same call made by the extension when a session ends. It is off: the extension has its own switch, and the server refuses it until an administrator turns it on for the platform and for the connection.

**Only synthetic data is accepted until the permission to collect real Etsy data is recorded in Merch Research.** A connection is created for one kind of data and refuses the other.

## 2. Address, token and headers

| Where the extension runs | Base address |
|---|---|
| On the server itself | `http://localhost:8100` |
| Same local network | `http://<server address>:8100` |
| Anywhere else | `https://<site>/api` |

Every path below is added to the base address, so `hello` is `<base>/collectors/v1/hello`. Plain HTTP would show the token to anyone on the way, so the extension must allow `http://` only for this computer and private addresses: `localhost`, `127.0.0.0/8`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`. Everything else needs `https://`.

An administrator creates the connection under Settings › Connections › Etsy Ads. The token (`ptc_live_` and 32 characters) is shown once. It works for `/collectors/v1` only.

**Copy configuration** puts address and token on the clipboard in one piece, for "Paste configuration" in the extension. `token` is only there right after it was created; later the same button copies the address alone.

```json
{"type":"merch-research-collector","version":1,"platform":"etsy","base_url":"https://example.com/api","token":"ptc_live_…"}
```

Refuse any other `type`, `version` or `platform`, and apply the address rules above to `base_url`.

Every request carries:

```
Authorization: Bearer <token>
X-Collector-Protocol: 1
Content-Type: application/json
```

A batch also carries `X-Content-SHA256`: the lower-case hex SHA-256 of the exact body bytes. Bodies are sent without compression.

Send requests from the extension's service worker, with host permission for the address. The API sends no CORS headers, so a content script or an ordinary page cannot call it. Use `credentials: 'omit'` and `redirect: 'error'`.

## 3. Order of calls

| # | Call | What it does |
|---|---|---|
| 1 | `POST /collectors/v1/hello` | Checks the token; returns limits, the oldest accepted date and whether sync is allowed |
| 2 | `PUT /collectors/v1/sessions/{session_id}` | Registers a session, or updates it |
| 3 | `PUT /collectors/v1/sessions/{session_id}/batches/{seq}` | Stores one batch completely or not at all |
| 4 | `POST /collectors/v1/sessions/{session_id}/finalize` | Compares the counts and closes the session |
| | `GET /collectors/v1/sessions/{session_id}` | Status and the batches that have arrived |

Every call can be repeated.

**Hello.** Send `collector_id` and `extension_version`. The first `collector_id` a connection sees is the only one it accepts from then on. "Test connection" is this call, and every sync starts with it. Read from the answer, and never hard-code:

- `contract_version`, `minimum_extension_version`: an older extension gets `426 extension_outdated`. A new minor version only adds things; a breaking change gets a new `X-Collector-Protocol` number;
- `limits`: `max_body_bytes`, `max_pages`, `max_observations` of one batch;
- `accept_observations_after`: sessions and pages from before this time are refused;
- `sync.manual`, `sync.automatic`: whether each kind of sync is allowed now;
- `policy.synthetic_only`: the connection takes synthetic data only.

**Session.** `market`, `started_at` and `data_class` cannot change after the first call. The answer's `status` decides what comes next:

| Status | Meaning |
|---|---|
| `open` | Send the batches |
| `finalized` | The server already has the whole session, for example from an imported file. Mark it as synced and send nothing |
| `voided` | An administrator removed the session. Mark it as closed and send nothing |

An open session takes batches for 7 days after its last registration. After that a batch answers `410 session_expired`; register the session again and continue.

**Batch.** `seq` starts at 0. The same bytes under the same `seq` answer `duplicate`, at any later time. Other bytes under a used `seq` answer `409 batch_conflict`.

**Finalize.** List the sent batches and the number of pages, sightings and outcomes of the whole session. The server counts what it stored and answers `finalized` or says what differs. Only a scan that has ended can be finalized.

## 4. From extension records to the API

### Session (`sessions.csv`, the `scan_runs` store)

| API field | Source |
|---|---|
| `{session_id}` in the path | `session_id`, unchanged |
| `market` | `market` setting |
| `started_at` | `started_at` |
| `collection_status` | `completed`, `partially_completed` → `completed`; `running`, `paused` → `running`; `failed`, `error` → `failed`; anything else → `stopped` |
| `trigger` | `manual` when a person pressed Sync, `automatic` when the extension started the upload. Not the trigger of the scan |
| `data_class` | `synthetic` or `live`, as the connection was created |
| `planned_pages`, `scan_mode`, `reporting_timezone`, `extension_version` | Same names |
| `round_no` | `round_number` |

### Page (`page_scans.csv`)

Send one page for every page scan record, failed ones included: the server needs them to know what was not read.

| API field | Source |
|---|---|
| `page_scan_id`, `market`, `scanned_at`, `organic_count` | Same names, unchanged |
| `page_no` | `page_number` |
| `target.kind` | `keyword` when `source_type` is `search`, otherwise `category` |
| `target.category` | The category **name** (`category`), not its id |
| `target.keyword` | `keyword`. When it is empty, the `q` parameter of `expected_url`: extension 1.2.0 leaves `keyword` empty on failed search pages |
| `target.sort` | `sort_mode` in lower case, every run of other characters as one `_` |
| `outcome`, `error_code` | See below |
| `ads` | All sightings with this `page_scan_id` |

The server recognises a page by `page_scan_id` and compares session, target, market, page number and `scanned_at` with what it has. Send `scanned_at` exactly as the export writes it.

`result` and the page's own counts decide the outcome. The first matching row applies:

| Condition | `outcome` | `error_code` |
|---|---|---|
| `ok` or `zero_ads`, and more ads reported than records exist | `incomplete` | `ads_missing` |
| `ok` or `zero_ads`, and `ads_count` is missing or lower than the records | `incomplete` | `ads_count_mismatch` |
| `ok` or `zero_ads`, and `detected_page` differs from `page_number` | `incomplete` | `page_mismatch` |
| `ok` or `zero_ads`, with ads | `ok_with_ads` | none |
| `ok` or `zero_ads`, no ads, `organic_count` above 0 | `ok_no_ads` | none |
| `ok` or `zero_ads`, no ads, no organic results | `incomplete` | `no_results_seen` |
| Any other result, with ads | `incomplete` | the extension's `outcome` code |
| `captcha`, `restricted`, `blocked`, `rate_limited`, `access_restricted`, `login_required`, `forbidden` | `blocked` | the extension's `outcome` code |
| Starts with `skipped` | `skipped` | the extension's `outcome` code |
| Anything else | `extraction_error` | the extension's `outcome` code |

`error_code` is a short code such as `CAPTCHA_DETECTED`, at most 64 characters. Do not send `error_reason` texts.

### Ad (`observations.csv`, card details from `listings.csv`)

| API field | Source |
|---|---|
| `position` | `position`, unique in the page |
| `listing_id` | `listing_id` as a JSON **integer** |
| `evidence` | `evidence` |
| `captured.title`, `.price_text`, `.currency`, `.shop_name`, `.shop_id` | Same names, from the card |
| `captured.image_url` | `primary_image_url`; only `https://i.etsystatic.com/…` is kept |

Leave out what the card did not show. Never send an invented value or an empty string. A wrong `captured` value is stored as empty and counted in `warnings.captured_dropped`; any other wrong field refuses the whole batch.

### Finalize

| API field | Source |
|---|---|
| `collection_status` | As for the session; `running` is not allowed |
| `stop_reason` | `completion_reason` |
| `finished_at` | `ended_at` |
| `expected.batches` | Every `seq` that was sent |
| `expected.page_scans`, `.observations`, `.outcomes` | Counted over all batches of the session, with the outcomes as sent |

## 5. Building batches

- A page is never split over two batches.
- Close a batch before it passes 50 pages, 1,000 sightings or the byte limit (the smaller of `limits.max_body_bytes` and the extension's own payload setting).
- A session that started before `accept_observations_after` is refused as a whole. Do not send it; say so and keep its data.

Example batch:

```json
{"pages":[{"page_scan_id":"ses_r1_mx41um80_bea12280-a12:tsk_mx41um80_a97e5325-aa1",
  "target":{"kind":"keyword","category":"T-shirts","keyword":"graphic t-shirt","sort":"relevancy"},
  "market":"US","page_no":1,"scanned_at":"2026-12-01T02:00:05.814Z","outcome":"ok_with_ads","organic_count":12,
  "ads":[{"position":1,"listing_id":9900000000001,"evidence":"visible_ad_label",
    "captured":{"title":"Synthetic Tee","price_text":"$15.50","currency":"USD","shop_name":"SyntheticShop2","shop_id":990000002}}]}]}
```

## 6. Outbox: how no data gets lost

1. Build the batch once and store its exact bytes, SHA-256 and `seq` before the first request.
2. On every retry send those stored bytes. Never build the body again: one changed byte is a `batch_conflict`.
3. A batch is confirmed only after a `200` whose `payload_sha256` equals your own. Do not send it again, but keep its bytes until the session is finalized: `409 incomplete` can ask for it.
4. Mark a session as synced only after finalize answers `finalized`, or the session call answers `finalized`.
5. One sync runs at a time per installation. Chrome can stop the service worker at any moment, so the next start continues from the stored outbox.
6. Cleaning up old records must skip everything that is not marked as synced.

Three states describe a session, and none of them follows from another:

| State | Question | Where it is kept |
|---|---|---|
| Collection | Did the scan end as planned? | `collection_status`, from the extension |
| Sync | Does Merch Research have every record? | `status`: `open` until finalize, then `finalized` |
| Enrichment | Does a listing have favorites and views from the Etsy API? | Merch Research only. A listing is shown as soon as its batch is stored, with empty numbers until then |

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
| `404 session_not_found` | On a batch or finalize: register the session once, then retry. On registration: another connection sent this session; stop and report |
| `409 collector_mismatch`, `collector_in_use` | Stop. The installation and the connection do not belong together; an administrator has to look at it |
| `409 session_conflict` | Stop this session and report `fields` |
| `409 batch_conflict` | Read the session, compare `payload_sha256`. The batch that the server has is done; give your other content a new `seq` |
| `409 page_scan_conflict` | Stop this session and report `page_scan_ids`. Never invent a new id to get past it |
| `409 session_finalized` | Read the session. Mark it as synced if it is `finalized` |
| `409 incomplete` | Send the batches in `missing_batches`, then finalize again |
| `409 count_mismatch` | Keep everything and report `differences`. Do not change `expected` to fit |
| `410 session_expired` | Register the session again, then continue |
| `413 payload_too_large` | Nothing was stored. Build smaller batches from this one |
| `415`, `426 unsupported_protocol`, `426 extension_outdated` | Stop, keep the outbox. The extension needs an update |
| `422 invalid_payload` | Nothing was stored and a retry cannot help. Keep the batch and report `fields` |
| `422 observation_too_old`, `clock_skew` | Report. For `clock_skew`, compare this computer's clock with `server_time` |

## 8. Safety

- Keep the token in the extension's own storage (its IndexedDB or `storage.local`), never in `storage.sync`, a log, an error report or an export. In `diagnostics.json` a set token is written as `[CONFIGURED_REDACTED]`.
- One connection serves one installation, known by `collector_id`. A factory reset or a new browser profile makes a new `collector_id`: revoke the old connection and create a new one. What was imported before stays, and sessions sent by the revoked connection keep their owner.
- A reset in the extension deletes local data only. It never deletes anything in Merch Research.
- When Etsy shows a CAPTCHA, a login page or an access error, stop and record the page as `blocked`. Never try to get around it.
- Etsy Ads shows where an ad was seen and when. Do not present a listing as an active or ended campaign.

## 9. Export package

The import accepts one ZIP, or its loose files, up to 25 MB packed and 180 MB unpacked, 200,000 rows a dataset. Schema 2 needs `manifest.json`, `observations.csv`, `page_scans.csv`, `sessions.csv` and `listings.csv`. Schema 1 needs `manifest.json`, `observations.csv`, `runs.csv` and `listings.csv`; its pages count as incomplete, because the export does not prove that a page was read to the end. Every column, with the required ones marked, is in `etsy-ads-export-package.v2.json`. A changed column name or meaning needs a new `schema_version`. New columns do not.

Test packages with made-up data are in `docs/integrations/etsy-collector/samples/` of Merch Research.
