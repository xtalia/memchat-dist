# Memchat Chrome 8.9.0.25 — verification

- Source: [xtalia/hatiko PR #9](https://github.com/xtalia/hatiko/pull/9), squash merge `21bf14be8fae6e31a3d4cece57afa7b43167b6f2` onto `main` (parent `092d3e8`, the source of 8.9.0.24).
- Beta release: [chrome-v8.9.0.25](https://github.com/xtalia/memchat-dist/releases/tag/chrome-v8.9.0.25). Public ZIP SHA-256 `ddefcf60479adb05f24345d7901726c7c67acc3e0d19640d65966c86e8e6f841`.
- The archive was downloaded anonymously after publication; its hash matched the descriptor and its `chrome-extension` tree was byte-identical to the local build. Two independent builds of the same source produced the identical archive.

## Verification

- Node suite: **493 passed, 0 failed** (`node --test tests/*.test.js`), including 5 new tests for this fix.
- `dev/build-loader.cjs --check` ok; **20** architecture boundaries verified.
- Packaged headless Chromium 151.0.7922.34, owned scratch profile, synthetic pages/network only:
  - `sidebar-smoke.cjs` — PASS (15 checks).
  - `universal-sidebar-smoke.cjs` — PASS (16 checks), now asserting that an acknowledged setting leaves no `#memchatStorageError` banner in the panel.
  - `storage-smoke.cjs` — PASS (6 checks).
  - `storage-conflict-smoke.cjs` — PASS (8 checks).

## What changed

- The durability banner is no longer a function of "a write is in flight": it waits out a grace period and is retracted by a late acknowledgement.
- A worker-refused settings command converges to the durable snapshot and re-reads it instead of replaying a stale epoch/sequence.
- A confirmed value matching an in-flight intent settles it: the write landed, only the acknowledgement was lost.
- Losing the native runtime warns about unacknowledged intents without latching a permanent failure or blocking API credentials; `extensionStorageFailed` now clears once the last doubtful write is confirmed.
- Rollback controls stay withheld while any write could still land — the durability contract was not weakened.

## Limits

- No authenticated production request, business record or user browser profile was used.
- The storage write protocol itself is unchanged; this release changes alerting and convergence only.
