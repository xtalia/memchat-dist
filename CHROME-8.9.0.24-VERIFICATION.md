# Memchat Chrome 8.9.0.24 — verification

- Source baseline: [xtalia/hatiko PR #7](https://github.com/xtalia/hatiko/pull/7), squash merge `092d3e8db68387d54b8bd83ea6ca64d9de76e866` onto `main` (parent `c8f0d7f`, the exact source of 8.9.0.23).
- Beta release: [chrome-v8.9.0.24](https://github.com/xtalia/memchat-dist/releases/tag/chrome-v8.9.0.24). Public ZIP SHA-256 `8e21bf2b976cbcbc3d45585838fad336f9cec6b53c26c86ca49c8dab07419a6e`. The archived ZIP was downloaded anonymously after publication, its hash matched the descriptor, and its `chrome-extension` tree was byte-identical to the local release build.
- Two separate builds of the same source produced this exact archive; the V3 package still contains exactly nine runtime files. `content.js` and `worker.js` pass `node --check`.

## Verification

- Node suite: **472 passed, 0 failed** (`node --test --test-reporter=dot tests/*.test.js`).
- DEV loader check and all **20 architecture boundaries** passed.
- Updater suite: **38 run, 1 skipped, 0 failed**.
- Packaged headless Chromium 151.0.7922.34, owned scratch profile, synthetic pages/network only:
  - `sidebar-smoke.cjs` — PASS (15 checks): real page field clearing, native copy, panel-owned history, panel close/reopen, late-answer handling.
  - `universal-sidebar-smoke.cjs` — PASS (16 checks): two panels exchanging one confirmed worker-owned setting while keeping isolated drafts, and a real `ServiceWorker.stopWorker` followed by the already-loaded site injector reconnecting and receiving the next sidebar change.
  - `storage-smoke.cjs` — PASS (6 checks): migration removes only owned website keys, origins isolated, durable data survives a full browser restart.
  - `storage-conflict-smoke.cjs` — PASS (8 checks): conflicts, recoveries, capacity cleanup and restart fences.
- Behaviour changes: worker is the confirmed writer for `clearTextEnabled`/`clearTextDelay_v1` (capability-bound session epoch + sequence fence); the injector hydrates clear settings and API-produced data over two separate subscription channels and cannot write settings; sidebar owns the conversation; projection invalidation covers non-DOM state and stale element keys are blocked during runtime rebind.

## Limits

- No authenticated production request, business record or user browser profile was used.
- Settings other than the two field-clear keys still use the previous optimistic storage path.
- The native macOS launcher was not exercised here; standalone userscript artifacts are unchanged and not re-released.
