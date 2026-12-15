# Tasks: sync with Merch Research

| # | Task | Done when | State |
|---|---|---|---|
| T1 | Contract, mapping, planner | Unit tests cover every outcome row, limits and addresses; bodies validate against the contract | done |
| T2 | Outbox and migration to IndexedDB v4 | Old data survives the upgrade; batches are stored before they are sent | done |
| T3 | Sync client | Lost answer, restart, offline, 401, 403, 409, 410, 413, 422, 429 are tested against a fake server | done |
| T4 | Background wiring | Session hook fires on every end; alarm resumes; automatic sync needs both switches | done |
| T5 | Settings, reset, retention | Invalid setting keeps identity; reset stops a sync; nothing unsynced is pruned | done |
| T6 | Export fixes | Keyword filled; one session can be exported; no token in any file | done |
| T7 | UI | Connection panel with test and paste; session list with progress, sync, retry, export | done |
| T8 | End to end in Chrome and Firefox against Merch Research | 14 scenarios pass with synthetic data | done (`pnpm e2e`) |
| T9 | Benchmark 1,000 / 10,000 / 40,000 listings | Numbers recorded | done |
| T10 | Docs and report | README, guide copy and test report match the code | done |
