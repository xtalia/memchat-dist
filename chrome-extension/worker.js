'use strict';
importScripts('config.js');
/* module: extension/storage-schema.js */
// Bundled into worker and isolated content; never exposed in the page world.
const MEMCHAT_STORAGE_KEYS = new Set([
    'debug', 'calcRules_v2', 'scheduleReplacements_v1', 'scheduleCacheEnabled_v1',
    'scheduleCache_v1_today', 'scheduleCache_v1_tomorrow', 'selectedAction_v1',
    'showHatikoLinks_v1', 'hatikoSearchMode_v1', 'retryBehavior_v1', 'hiddenFields_v1',
    'msQuickPanel_v1', 'floatWindowPos_v1', 'chatHistory_v1', 'clearTextDelay_v1',
    'clearTextEnabled', 'hackerDefaultChannel_v1', 'hackerQuickButtons_v1',
    'msMagicConfig_v1', 'msFieldsSpoilerOpen_v1', 'msReferenceCache_v1',
    'hackerMsApi_v1', 'hackerStates_v1', 'hackerOrderNotifier_v1',
    'hackerNotifierOrganizations_v1', 'hackerNotifierSeen_v1',
    'hackerInternalOrderCheck_v1', 'hackerInternalOrderWarehouses_v1'
].map(key => 'memchat:' + key).concat(['calcRules_v2', 'scheduleReplacements_v1']));
// Data produced by Panel/MS reads. These values are not operator settings and
// follow their API channel; everything else in the schema is user-owned state.
const API_WRITE_KEYS = new Set([
    'memchat:msReferenceCache_v1', 'memchat:hackerStates_v1', 'memchat:hackerNotifierSeen_v1',
    'memchat:hackerNotifierOrganizations_v1'
]);
const MEMCHAT_RETIRED_STORAGE_KEYS = new Set(['memchat:panelCsrf_v1', 'clearTextEnabled']);
function extensionSanitizeStoredValue(key, value) {
    if (key === 'memchat:chatHistory_v1') {
        try { const history = JSON.parse(value);
            if (history && typeof history === 'object' && !Array.isArray(history)) {
                delete history.checkHatikoBonuses;
                return JSON.stringify(history);
            }
        } catch { /* Preserve malformed existing data, not a fabricated replacement. */ }
    }
    return value;
}
/* module: extension/storage-worker.js */
// Private storage is origin-scoped to preserve existing site/account separation.
// Chrome owns persistence; page localStorage is used only for one-time migration.
const privateStorageReady = (async () => {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
})();
// Handle initialization rejection immediately, while retaining fail-closed awaits.
privateStorageReady.catch(() => {});
let privateStorageChain = Promise.resolve();
const privateStorageSubscribers = new Map();
function privateStorageSnapshot(bucket) {
    return JSON.stringify([bucket.version, Object.keys(bucket.items).sort().map(key =>
        [key, bucket.items[key].revision, bucket.items[key].value]),
    Object.keys(bucket.legacyBackup || {}).sort().map(key => [key, bucket.legacyBackup[key]]),
    (bucket.recoveries || []).map(entry => [entry.id, entry.key, entry.value, entry.document, entry.revision]),
    bucket.recoverySequence || 0, bucket.recoveryFences || []]);
}
// Private variants append normally; only explicit confirmed prune deletes one.
// No automatic eviction: exhaustion fails closed,
// and content must explicitly warn that the newest edit is NOT yet durable.
function privateStorageRecover(bucket, key, value, revision, document) {
    bucket.recoveries ||= [];
    const existing = bucket.recoveries.find(entry => entry.key === key && entry.value === value
        && entry.document === document && entry.revision === revision);
    if (existing) return;
    if (bucket.recoveries.length >= 128) {
        memchatDebugRecord({ level: 'error', scope: 'storage', event: 'capacity', detail: { key } }, 'worker');
        throw Error('Recovery capacity exhausted');
    }
    const id = Math.max(bucket.recoverySequence || 0, ...bucket.recoveries.map(entry => entry.id)) + 1;
    if (!Number.isSafeInteger(id)) {
        memchatDebugRecord({ level: 'error', scope: 'storage', event: 'capacity', detail: { key } }, 'worker');
        throw Error('Recovery ID exhausted');
    }
    bucket.recoverySequence = id;
    bucket.recoveries.push({ id, key, value, revision, document });
    if (JSON.stringify(bucket.recoveries).length > 5 * 1024 * 1024) {
        memchatDebugRecord({ level: 'error', scope: 'storage', event: 'capacity', detail: { key } }, 'worker');
        throw Error('Recovery capacity exhausted');
    }
}
function privateStorageRecoveryList(bucket) {
    // Never send recovery values (especially credentials/history) into a view.
    return (bucket.recoveries || []).map(({ id, key, value, revision }) => ({ id, key, deleted: value === null, revision }));
}
async function privateStorageCommit(storageKey, bucket) {
    await chrome.storage.local.set({ [storageKey]: bucket });
    const committed = (await chrome.storage.local.get(storageKey))[storageKey];
    if (!committed || privateStorageSnapshot(committed) !== privateStorageSnapshot(bucket)) {
        memchatDebugRecord({ level: 'error', scope: 'storage', event: 'verification', detail: {} }, 'worker');
        throw Error('Storage verification failed');
    }
    return committed;
}
async function privateStorageCredentialCurrent(sender, authorization) {
    await privateStorageReady;
    await privateStorageChain;
    const key = 'memchatPrivate_v1:' + runtimeSenderOrigin(sender);
    const saved = (await chrome.storage.local.get(key))[key];
    const api = JSON.parse(saved?.items['memchat:hackerMsApi_v1']?.value || '{}');
    return api.bearerEnabled === true && typeof api.token === 'string' && authorization === 'Bearer ' + api.token;
}
function privateStorageNotify(origin, sender, key, item) {
    for (const [tabId, subscriber] of privateStorageSubscribers) {
        if (tabId === (sender.tab?.id ?? 'native:' + sender.url) || subscriber.origin !== origin) continue;
        if (String(tabId).endsWith(':api') !== API_WRITE_KEYS.has(key)) continue;
        if (typeof tabId === 'string') {
            try { nativeRuntimeNotify(subscriber.sender, { type: 'memchat:storage-changed', key, item }); }
            catch { privateStorageSubscribers.delete(tabId); }
            continue;
        }
        const options = subscriber.documentId ? { documentId: subscriber.documentId } : { frameId: 0 };
        chrome.tabs.sendMessage(tabId, { type: 'memchat:storage-changed', key, item }, options).catch(() => {
            if (privateStorageSubscribers.get(tabId) === subscriber) privateStorageSubscribers.delete(tabId);
        });
    }
}
function privateStorageSubscribe(sender) {
    const operation = privateStorageChain.then(async () => {
        if (!trustedContentSender(sender)) throw Error('Untrusted subscriber');
        await privateStorageReady;
        const origin = runtimeSenderOrigin(sender);
        const saved = (await chrome.storage.local.get('memchatPrivate_v1:' + origin))['memchatPrivate_v1:' + origin];
        if (saved && (saved.version !== 1 || !saved.items || typeof saved.items !== 'object')) throw Error('Invalid schema');
        const keys = ['memchat:clearTextEnabled', 'memchat:clearTextDelay_v1'];
        const items = Object.fromEntries(keys.map(key => [key, saved?.items[key] || { value: null, revision: 0 }]));
        privateStorageSubscribers.set(sender.tab.id, { origin, documentId: sender.documentId, sender });
        return { ok: true, items };
    });
    privateStorageChain = operation.catch(() => {});
    return operation;
}
function privateStorageSubscribeApi(sender) {
    const operation = privateStorageChain.then(async () => {
        if (!trustedContentSender(sender)) throw Error('Untrusted subscriber');
        await privateStorageReady;
        const origin = runtimeSenderOrigin(sender);
        const saved = (await chrome.storage.local.get('memchatPrivate_v1:' + origin))['memchatPrivate_v1:' + origin];
        if (saved && (saved.version !== 1 || !saved.items || typeof saved.items !== 'object')) throw Error('Invalid schema');
        const items = Object.fromEntries([...API_WRITE_KEYS].map(key => [key, saved?.items[key] || { value: null, revision: 0 }]));
        privateStorageSubscribers.set(sender.tab.id + ':api', { origin, documentId: sender.documentId, sender });
        return { ok: true, items };
    });
    privateStorageChain = operation.catch(() => {});
    return operation;
}
function privateStorageMessage(message, sender) {
    const operation = privateStorageChain.then(async () => {
        await privateStorageReady;
        const origin = runtimeSenderOrigin(sender);
        const storageKey = 'memchatPrivate_v1:' + origin;
        const saved = (await chrome.storage.local.get(storageKey))[storageKey];
        const bucket = saved || { version: 1, items: {}, legacyBackup: {} };
        if (bucket.version !== 1 || !bucket.items || typeof bucket.items !== 'object') throw Error('Invalid schema');
        if (message.type === 'memchat:storage-init') {
            const legacy = message.legacy;
            if (trustedNativeRuntimeSender(sender) && Object.keys(legacy || {}).length) throw Error('Native runtime cannot migrate page data');
            if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw Error('Invalid legacy snapshot');
            const cleanup = [];
            for (const [key, raw] of Object.entries(legacy)) {
                if (typeof raw !== 'string' || raw.length > 5 * 1024 * 1024) throw Error('Invalid value');
                if (key === 'clearTextEnabled' && ['true', 'false'].includes(raw)) {
                    if (!Object.hasOwn(bucket.items, 'memchat:clearTextEnabled')) {
                        const value = ['true', 'false'].includes(legacy['memchat:clearTextEnabled']) ? legacy['memchat:clearTextEnabled'] : raw;
                        bucket.items['memchat:clearTextEnabled'] = { value, revision: 1 };
                    } else if (bucket.items['memchat:clearTextEnabled'].value !== raw) {
                        bucket.legacyBackup ||= {};
                        bucket.legacyBackup.clearTextEnabled = raw;
                    }
                }
                if (MEMCHAT_RETIRED_STORAGE_KEYS.has(key)) { cleanup.push(key); continue; }
                if (!MEMCHAT_STORAGE_KEYS.has(key)) continue;
                const value = extensionSanitizeStoredValue(key, raw);
                if (!saved) bucket.items[key] = { value, revision: 1 };
                else if (bucket.items[key]?.value !== value) {
                    // An older userscript may recreate old keys. Preserve that copy
                    // privately, but never roll back the canonical extension state.
                    bucket.legacyBackup ||= {};
                    bucket.legacyBackup[key] = value;
                }
                cleanup.push(key);
            }
            // Acknowledge only after Chrome commits and a read-back verifies it.
            const committed = await privateStorageCommit(storageKey, bucket);
            privateStorageSubscribers.set(sender.tab?.id ?? 'native:' + sender.url, { origin, documentId: sender.documentId, sender });
            return { ok: true, items: committed.items, cleanup, recoveries: privateStorageRecoveryList(committed) };
        }
        if (message.type === 'memchat:settings-set') {
            // Only a capability-bound sidebar runtime may issue these commands.
            // The page content world is a consumer, never the state owner.
            if (!trustedNativeRuntimeSender(sender)) throw Error('Untrusted settings writer');
            const { key, value, sequence } = message;
            const valid = key === 'memchat:clearTextEnabled' ? ['true', 'false'].includes(value)
                : key === 'memchat:clearTextDelay_v1' && typeof value === 'string'
                    && /^(?:[1-9]\d{0,2}|1\d{3}|2000)$/.test(value);
            if (!valid || !Number.isSafeInteger(sequence) || sequence < 1) throw Error('Invalid settings command');
            const session = nativeRuntimeIdentities.get(sender);
            if (!session || session.closed || message.epoch !== session.settingsEpoch) throw Error('Stale settings session');
            const last = session.settingsLast;
            if (last && sequence <= last.sequence) {
                if (sequence !== last.sequence || key !== last.key || value !== last.value) throw Error('Stale settings command');
                return { ok: true, key, item: bucket.items[key] || { value: null, revision: 0 }, replay: true };
            }
            const previous = bucket.items[key] || { value: null, revision: 0 };
            if (!Number.isSafeInteger(previous.revision) || previous.revision >= Number.MAX_SAFE_INTEGER) throw Error('Invalid settings revision');
            const item = previous.value === value ? previous : { value, revision: previous.revision + 1 };
            bucket.items[key] = item;
            await privateStorageCommit(storageKey, bucket);
            // A worker wake destroys this session capability. Old commands cannot
            // replay into the new session: it must hydrate before issuing another.
            session.settingsLast = { sequence, key, value };
            if (item !== previous) privateStorageNotify(origin, sender, key, item);
            return { ok: true, key, item };
        }
        if (message.type === 'memchat:storage-prune') {
            // Explicit irreversible deletion of ONE immutable ID, never a bulk clear.
            // Keep its document fence after deletion, and never recycle IDs (stale UI/ack retries).
            const sequence = Math.max(bucket.recoverySequence || 0, ...(bucket.recoveries || []).map(entry => entry.id));
            if (message.confirmed !== true || !Number.isSafeInteger(message.id) || message.id < 1 || message.id > sequence) throw Error('Invalid prune');
            const entry = bucket.recoveries?.find(item => item.id === message.id);
            bucket.recoverySequence = sequence;
            if (entry) {
                if (entry.document) {
                    bucket.recoveryFences ||= [];
                    if (!bucket.recoveryFences.some(([key, document]) => key === entry.key && document === entry.document)) {
                        bucket.recoveryFences.push([entry.key, entry.document]);
                    }
                }
                bucket.recoveries = bucket.recoveries.filter(item => item.id !== message.id);
            }
            const committed = await privateStorageCommit(storageKey, bucket);
            return { ok: true, recoveries: privateStorageRecoveryList(committed) };
        }
        if (['memchat:storage-write', 'memchat:storage-restore'].includes(message.type)) {
            const restoring = message.type === 'memchat:storage-restore';
            const recovery = restoring && Number.isSafeInteger(message.id)
                && bucket.recoveries?.find(entry => entry.id === message.id);
            if (restoring && !recovery) throw Error('Invalid recovery');
            const key = restoring ? recovery.key : message.key, revision = message.revision;
            if (['memchat:clearTextEnabled', 'memchat:clearTextDelay_v1'].includes(key)
                && (!restoring || !trustedNativeRuntimeSender(sender))) throw Error('Worker-owned setting requires a sidebar command');
            const raw = restoring ? recovery.value : message.value;
            if (!MEMCHAT_STORAGE_KEYS.has(key) || !Number.isSafeInteger(revision) || revision < 0
                || revision >= Number.MAX_SAFE_INTEGER
                || (raw !== null && (typeof raw !== 'string' || raw.length > 5 * 1024 * 1024))) throw Error('Invalid write');
            const previous = bucket.items[key] || { value: null, revision: 0 };
            const value = raw === null ? null : extensionSanitizeStoredValue(key, raw);
            const document = sender.documentId || (trustedNativeRuntimeSender(sender) ? 'native:' + sender.url : 'tab:' + sender.tab.id);
            // Persist the document fence with the first conflict. Already sent
            // optimistic writes cannot accidentally overwrite the winner later,
            // including after worker suspension. Reload creates a new document.
            const blocked = !restoring && (bucket.recoveries?.some(entry => entry.key === key && entry.document === document)
                || bucket.recoveryFences?.some(([fencedKey, fencedDocument]) => fencedKey === key && fencedDocument === document));
            // A concurrent writer may have committed the identical desired value.
            // Only accept the immediately preceding revision so optimistic queued
            // writes continue from the revision the content adapter predicted.
            if (!blocked && !restoring && previous.revision === revision + 1 && previous.value === value) return { ok: true, item: previous };
            if (blocked || previous.revision !== revision || message.previousValue !== previous.value) {
                if (!restoring) {
                    privateStorageRecover(bucket, key, value, revision, document);
                    await privateStorageCommit(storageKey, bucket);
                }
                memchatDebugRecord({ level: 'error', scope: 'storage', event: 'conflict', detail: { key } }, 'worker');
                return { ok: false, conflict: true, recovered: true, key, item: previous,
                    recoveries: privateStorageRecoveryList(bucket) };
            }
            if (restoring && previous.value !== value) privateStorageRecover(bucket, key, previous.value, previous.revision, null);
            const item = { value, revision: revision + 1 };
            bucket.items[key] = item;
            await privateStorageCommit(storageKey, bucket);
            privateStorageNotify(origin, sender, key, item);
            return { ok: true, key, item, ...(restoring ? { recoveries: privateStorageRecoveryList(bucket) } : {}) };
        }
        throw Error('Invalid operation');
    });
    privateStorageChain = operation.catch(() => {});
    // Any rejected write is refused before it becomes durable; keep the key only,
    // never the value or the error text.
    operation.catch(() => {
        memchatDebugRecord({ level: 'error', scope: 'storage', event: 'rejected',
            detail: { key: typeof message.key === 'string' ? message.key.slice(0, 128) : null } }, 'worker');
    });
    return operation;
}
/* module: extension/worker/debug-log.js */
// Extension-wide ring buffer shared by the worker, the native panel and the
// content world. It lives in chrome.storage.session so worker suspension does
// not lose the trail while the browser stays open. Never prefer local storage:
// the log is diagnostic data, not durable state, and may be exported by a user.
const MEMCHAT_DEBUG_LOG_KEY = 'memchatDebugLog_v1';
const MEMCHAT_DEBUG_FLAG_KEY = 'memchatDebugEnabled_v1';
const MEMCHAT_DEBUG_LOG_LIMIT = 500;
const MEMCHAT_DEBUG_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MEMCHAT_DEBUG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
const MEMCHAT_DEBUG_WORLDS = Object.freeze(['panel', 'content', 'runtime', 'worker']);
const MEMCHAT_DEBUG_SECRET_KEY = /token|password|authorization|cookie|secret|credential|csrf|apikey|api_key|session|bearer|signature|private/i;
// Query strings carry bearer-like values (?token=, ?access_token=, signed URLs)
// and the path can embed a session id; keep only origin+pathname for diagnostics.
function memchatDebugSafeUrl(raw) {
    try {
        const url = new URL(String(raw));
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return '[URL]';
        return url.origin + url.pathname;
    } catch { return '[URL]'; }
}

function memchatDebugSanitize(value, key = '', depth = 0) {
    if (MEMCHAT_DEBUG_SECRET_KEY.test(key)) return '[REDACTED]';
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (depth >= 5) return '[MAX_DEPTH]';
    if (value instanceof Error) return {
        name: value.name,
        message: memchatDebugSanitize(String(value.message || ''), 'message', depth + 1),
        stack: memchatDebugSanitize(String(value.stack || ''), 'stack', depth + 1)
    };
    if (typeof value === 'string') {
        return value
            .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
            .replace(/\b(?:eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})\b/g, '[JWT]')
            .replace(/\b[0-9a-f]{32,}\b/gi, '[HEX]')
            .replace(/(?<![\d+])(?:\+?7|8)[\s().-]*\d{3}[\s().-]*\d{3}[\s().-]*\d{2}[\s().-]*\d{2}\b/g, '[PHONE]')
            .slice(0, 3000);
    }
    if (Array.isArray(value)) return value.slice(0, 40).map(item => memchatDebugSanitize(item, key, depth + 1));
    if (typeof value === 'object') {
        const result = {};
        Object.keys(value).slice(0, 50).forEach(childKey => {
            try {
                result[childKey] = /^(url|href|origin|referrer)$/i.test(childKey) && typeof value[childKey] === 'string'
                    ? memchatDebugSafeUrl(value[childKey])
                    : memchatDebugSanitize(value[childKey], childKey, depth + 1);
            }
            catch { result[childKey] = '[UNREADABLE]'; }
        });
        return result;
    }
    return String(value).slice(0, 3000);
}

// In-memory mirror of the session buffer. All mutations share one promise chain
// so a burst of records cannot interleave a read-modify-write and lose entries.
let memchatDebugEntries = [];
let memchatDebugLoaded = false;
let memchatDebugChain = Promise.resolve();
let memchatDebugSequence = 0;

function memchatDebugFresh(entries) {
    const cutoff = Date.now() - MEMCHAT_DEBUG_LOG_MAX_AGE_MS;
    return (Array.isArray(entries) ? entries : [])
        .filter(entry => entry && typeof entry.at === 'number' && entry.at >= cutoff)
        .slice(-MEMCHAT_DEBUG_LOG_LIMIT);
}

async function memchatDebugHydrate() {
    if (memchatDebugLoaded) return memchatDebugEntries;
    try {
        const saved = (await chrome.storage.session.get(MEMCHAT_DEBUG_LOG_KEY))[MEMCHAT_DEBUG_LOG_KEY];
        memchatDebugEntries = memchatDebugFresh(saved);
    } catch { memchatDebugEntries = []; }
    memchatDebugLoaded = true;
    return memchatDebugEntries;
}

async function memchatDebugEnabled() {
    try { return (await chrome.storage.local.get(MEMCHAT_DEBUG_FLAG_KEY))[MEMCHAT_DEBUG_FLAG_KEY] === 'true'; }
    catch { return false; }
}

async function memchatDebugSetEnabled(enabled) {
    const value = String(enabled === true);
    try {
        await chrome.storage.local.set({ [MEMCHAT_DEBUG_FLAG_KEY]: value });
        return (await chrome.storage.local.get(MEMCHAT_DEBUG_FLAG_KEY))[MEMCHAT_DEBUG_FLAG_KEY] === value;
    } catch { return false; }
}

function memchatDebugRecord(entry, world = 'worker') {
    const work = memchatDebugChain.then(async () => {
        try {
            const level = MEMCHAT_DEBUG_LEVELS.includes(entry?.level) ? entry.level : 'info';
            // Errors are always kept: they are what a user reports. Everything
            // else is opt-in because the buffer is shared and may be exported.
            if (level !== 'error' && !await memchatDebugEnabled()) return;
            const entries = await memchatDebugHydrate();
            const now = Date.now();
            entries.push({
                id: 'dl-' + now + '-' + (++memchatDebugSequence),
                at: now,
                world: MEMCHAT_DEBUG_WORLDS.includes(world) ? world : 'worker',
                level,
                scope: typeof entry?.scope === 'string' ? entry.scope.slice(0, 64) : 'app',
                event: typeof entry?.event === 'string' ? entry.event.slice(0, 200) : '',
                detail: memchatDebugSanitize(entry?.detail)
            });
            memchatDebugEntries = memchatDebugFresh(entries);
            try { await chrome.storage.session.set({ [MEMCHAT_DEBUG_LOG_KEY]: memchatDebugEntries }); }
            catch { /* Diagnostics must never disturb the operation being traced. */ }
        } catch { /* Same: a broken buffer cannot break business logic. */ }
    });
    memchatDebugChain = work.catch(() => {});
    return work;
}

// Entries are returned newest first so a pasted excerpt starts at the latest
// failure. `limit` is clamped to the ring size.
function memchatDebugRead(options = {}) {
    const work = memchatDebugChain.then(async () => {
        const enabled = await memchatDebugEnabled();
        let entries;
        try { entries = memchatDebugFresh(await memchatDebugHydrate()); memchatDebugEntries = entries; }
        catch { entries = []; }
        const limit = Number.isInteger(options?.limit)
            ? Math.min(Math.max(options.limit, 1), MEMCHAT_DEBUG_LOG_LIMIT) : MEMCHAT_DEBUG_LOG_LIMIT;
        return { ok: true, enabled, entries: entries.slice(-limit).reverse() };
    });
    memchatDebugChain = work.catch(() => {});
    return work.catch(() => ({ ok: true, enabled: false, entries: [] }));
}

function memchatDebugClear() {
    const work = memchatDebugChain.then(async () => {
        memchatDebugEntries = [];
        memchatDebugLoaded = true;
        try { await chrome.storage.session.set({ [MEMCHAT_DEBUG_LOG_KEY]: [] }); }
        catch { /* Clearing is best effort. */ }
        return { ok: true };
    });
    memchatDebugChain = work.catch(() => {});
    return work.catch(() => ({ ok: true }));
}
/* module: extension/worker/network.js */
'use strict';

const pendingRequests = new Map();
const rulesReady = chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1, 2],
    addRules: [
        { id: 1, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [
            { header: 'Origin', operation: 'set', value: 'https://panel.hatiko.ru' },
            { header: 'Referer', operation: 'set', value: 'https://panel.hatiko.ru/products' }
        ] }, condition: { initiatorDomains: [chrome.runtime.id], urlFilter: '|https://panel.hatiko.ru/', resourceTypes: ['xmlhttprequest'] } },
        { id: 2, priority: 2, action: { type: 'block' }, condition: {
            initiatorDomains: [chrome.runtime.id],
            excludedRequestDomains: [...new Set(MEMCHAT_EXTENSION_CONFIG.networkHosts.map(host => host.replace(/^\*\./, '')))],
            resourceTypes: ['xmlhttprequest']
        } }
    ]
});
// Fail closed: a failed DNR setup is caught here and blocks subsequent requests.
let ruleFailure = false;
rulesReady.catch(() => { ruleFailure = true; });

function matchesHost(hostname, pattern) {
    return pattern.startsWith('*.')
        ? hostname === pattern.slice(2) || hostname.endsWith('.' + pattern.slice(2))
        : hostname === pattern;
}

function allowedUrl(raw) {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
        || !MEMCHAT_EXTENSION_CONFIG.networkHosts.some(host => matchesHost(url.hostname, host))) {
        throw new Error('URL not permitted');
    }
    return url;
}

function trustedContentSender(sender) {
    if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0) return false;
    try {
        const url = new URL(sender.url);
        return url.protocol === 'https:' && !url.port && MEMCHAT_EXTENSION_CONFIG.pageMatches.some(pattern =>
            matchesHost(url.hostname, new URL(pattern.replace('*.', 'wildcard.')).hostname.replace('wildcard.', '*.')));
    } catch { return false; }
}

function requestKey(sender, id) {
    return trustedNativeRuntimeSender(sender) ? `native:${sender.url}:${id}` : `${sender.tab.id}:${sender.frameId}:${id}`;
}

// Dispatch MS requests directly. Only a failed read waits for its own retry;
// no profile-wide quota state, reservations, concurrency cap or pacing.
function isMsJsonApi(url) {
    return url.hostname === 'api.moysklad.ru' && /^\/api\/remap\/1\.2(?:\/|$)/.test(url.pathname);
}
function msRetryDelay(response, text = '') {
    if (response) {
        let quotaError = false;
        try { quotaError = JSON.parse(text)?.errors?.some(error => Number(error.code) === 1073) === true; } catch { /* Not JSON. */ }
        if (![408, 429].includes(response.status) && response.status < 500 && !quotaError) return null;
    }
    const lognex = Number(response?.headers.get('X-Lognex-Retry-After') || 0);
    const retryAfter = response?.headers.get('Retry-After');
    const seconds = retryAfter?.trim() ? Number(retryAfter) : 0;
    const standard = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    const delay = Math.max(500, Number.isFinite(lognex) ? lognex : 0, Number.isFinite(standard) ? standard : 0);
    return delay;
}
function msWaitForRetry(signal, delay) {
    return new Promise(resolve => {
        let remaining = delay;
        let timer;
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const schedule = () => {
            const chunk = Math.min(remaining, 2147483647);
            timer = setTimeout(() => {
                remaining -= chunk;
                if (remaining > 0) schedule();
                else done();
            }, chunk);
        };
        signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
        else schedule();
    });
}

async function performRequest(message, sender, backgroundSignal, backgroundCredentialCurrent) {
    const request = message.request;
    const url = allowedUrl(request?.url);
    const method = String(request.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('Method not permitted');
    if (request.data != null && typeof request.data !== 'string') throw new Error('Body must be text');
    if (request.data != null && ['GET', 'HEAD'].includes(method)) throw new Error('Unexpected body');
    if (request.responseType && !['text', 'json'].includes(request.responseType)) throw new Error('Unsupported response type');
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers || {})) {
        if (typeof value !== 'string') throw new Error('Invalid header');
        if (/^authorization$/i.test(name) && url.hostname !== 'api.moysklad.ru') throw new Error('Authorization host not permitted');
        if (/^(origin|referer|user-agent|cookie|host|content-length|connection|accept-encoding|proxy-.*|sec-.*)$/i.test(name)) continue;
        headers.set(name, value);
    }
    if (trustedNativeRuntimeSender(sender) && isMsJsonApi(url) && request.credentialGuard !== true) throw Error('Native credentials must be guarded');
    const key = requestKey(sender, message.id);
    if (pendingRequests.has(key)) throw new Error('Duplicate request');
    const entry = { controller: new AbortController(), event: '' };
    pendingRequests.set(key, entry);
    const cancelBackground = () => { entry.event = 'abort'; entry.controller.abort(); };
    backgroundSignal?.addEventListener('abort', cancelBackground, { once: true });
    if (backgroundSignal?.aborted) cancelBackground();
    const timeout = Math.min(30000, Math.max(1, Number(request.timeout) || 30000));
    let timer;
    const checkCurrent = backgroundCredentialCurrent ? async () => {
        try { if (await backgroundCredentialCurrent()) return; } catch { /* Fail closed. */ }
        entry.event = 'abort';
        entry.controller.abort();
    } : request.credentialGuard === true ? async () => {
        let checkTimer;
        try {
            const result = await Promise.race([
                trustedNativeRuntimeSender(sender)
                    ? nativeRuntimeRequest(nativeRuntimeIdentities.get(sender), { type: 'memchat:request-current', id: message.id })
                    : chrome.tabs.sendMessage(sender.tab.id, { type: 'memchat:request-current', id: message.id }, sender.documentId ? { documentId: sender.documentId } : { frameId: sender.frameId }),
                new Promise(resolve => { checkTimer = setTimeout(() => resolve(null), 1000); })
            ]);
            if (result?.current === true && (!isMsJsonApi(url) || typeof privateStorageCredentialCurrent !== 'function'
                || await privateStorageCredentialCurrent(sender, headers.get('authorization')))) return;
        } catch { /* Missing/invalidated content world fails closed. */ }
        finally { clearTimeout(checkTimer); }
        entry.event = 'abort';
        entry.controller.abort();
    } : null;
    try {
        await rulesReady;
        if (ruleFailure) throw new Error('Network rules unavailable');
        if (url.origin === 'https://panel.hatiko.ru' && panelSession?.tab) {
            if (checkCurrent) await checkCurrent();
            return await panelRequestViaTab({ ...request, method }, entry.controller.signal);
        }
        for (let attempt = 0; ; attempt++) {
            if (entry.event) return { event: entry.event };
            if (checkCurrent) await checkCurrent();
            if (entry.event) return { event: entry.event };
            const canRetry = isMsJsonApi(url) && ['GET', 'HEAD'].includes(method) && attempt === 0;
            let retryDelay;
            try {
                const controller = entry.controller;
                timer = setTimeout(() => { entry.event = 'timeout'; controller.abort(); }, timeout);
                const response = await fetch(url.href, {
                    method, headers, body: request.data ?? undefined,
                    credentials: request.anonymous === true ? 'omit' : 'include',
                    signal: controller.signal, redirect: isMsJsonApi(url) ? 'error' : 'follow'
                });
                // DNR blocks redirects to ungranted hosts before sending bytes.
                allowedUrl(response.url || url.href);
                const responseText = await response.text();
                if (trustedNativeRuntimeSender(sender) && checkCurrent) await checkCurrent();
                if (entry.event) throw new Error('Cancelled');
                retryDelay = canRetry ? msRetryDelay(response, responseText) : null;
                // Path only: query strings can carry search terms or identifiers.
                if (response.status >= 400) memchatDebugRecord({ level: 'error', scope: 'network', event: 'http-error',
                    detail: { url: url.origin + url.pathname, status: response.status, retryDelay, attempt } }, 'worker');
                if (retryDelay === null) {
                    let parsed = responseText;
                    if (request.responseType === 'json') {
                        try { parsed = JSON.parse(responseText); } catch { parsed = null; }
                    }
                    return { event: 'load', response: {
                        status: response.status, statusText: response.statusText, responseText,
                        response: parsed, responseHeaders: [...response.headers].map(([name, value]) => `${name}: ${value}`).join(String.fromCharCode(13, 10)),
                        finalUrl: response.url || url.href, readyState: 4
                    } };
                }
            } catch {
                if (entry.event !== 'abort') memchatDebugRecord({ level: 'error', scope: 'network', event: 'network-error',
                    detail: { url: url.origin + url.pathname, status: null, retryDelay: canRetry ? 500 : null, attempt } }, 'worker');
                if (!canRetry || entry.event === 'abort') return { event: entry.event || 'error', error: 'Ошибка сети расширения Memchat' };
                retryDelay = 500;
            } finally { clearTimeout(timer); }
            // A timeout aborts its attempt, not the next one. Explicit aborts and
            // credential changes still cancel this wait and suppress the retry.
            entry.event = '';
            entry.controller = new AbortController();
            await msWaitForRetry(entry.controller.signal, retryDelay);
        }
    } catch {
        return { event: entry.event || 'error', error: 'Ошибка сети расширения Memchat' };
    } finally {
        clearTimeout(timer);
        backgroundSignal?.removeEventListener('abort', cancelBackground);
        pendingRequests.delete(key);
    }
}
/* module: extension/worker/panel-session.js */
// A single worker owns the Panel token. Never persist it into page storage.
const PANEL_SESSION_TTL = 12 * 60 * 1000;
const PANEL_SESSION_TIMEOUT = 15000;
let panelSession = null;
let normalPanelSessionFlight = null;
let forcedPanelSessionFlight = null;
let queuedPanelSessionFlight = null;

function extractPanelSessionToken(html) {
    const clean = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(clean)) return '';
    for (const tag of clean.match(/<meta\b[^>]*>/gi) || []) {
        const attrs = {};
        for (const match of tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            attrs[match[1].toLowerCase()] = match[2] ?? match[3];
        }
        if (attrs.name?.toLowerCase() === 'csrf-token' && /^[A-Za-z0-9_-]{16,512}$/.test(attrs.content || '')) return attrs.content;
    }
    return '';
}

let panelTabSequence = 0;
function panelTabUrl(raw) {
    try { const url = new URL(raw); return url.origin === 'https://panel.hatiko.ru' && !url.username && !url.password && !/^\/login\/?$/.test(url.pathname); }
    catch { return false; }
}
function panelTabRequestAllowed(request) {
    try {
        const url = new URL(request?.url), method = String(request.method || 'GET').toUpperCase();
        return panelTabUrl(url.href) && !url.hash && !url.search && ((method === 'GET'
            && (url.pathname === '/api/filter/context' || /^\/api\/bonuses\/check\/\d{1,20}$/.test(url.pathname)))
            || (method === 'POST' && (url.pathname === '/api/filter/products' || url.pathname === '/api/search/details')
                && typeof request.data === 'string' && request.data.length <= 32768));
    } catch { return false; }
}
async function panelTabMessage(tabId, payload, signal) {
    const id = 'panel-' + Date.now() + '-' + (++panelTabSequence);
    let timer, abort;
    try {
        const timeout = new Promise(resolve => {
            abort = () => {
                chrome.tabs.sendMessage(tabId, { type: 'memchat:panel-tab', id, operation: 'cancel' }, { frameId: 0 }).catch(() => {});
                resolve(null);
            };
            timer = setTimeout(abort, PANEL_SESSION_TIMEOUT);
            signal?.addEventListener('abort', abort, { once: true });
        });
        if (signal?.aborted) return null;
        return await Promise.race([chrome.tabs.sendMessage(tabId, { type: 'memchat:panel-tab', id, ...payload }, { frameId: 0 }), timeout]);
    } catch { return null; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
async function recoverPanelFromTab(signal) {
    if (!chrome.tabs?.query || !chrome.tabs?.get || signal.aborted) return null;
    try {
        const tabs = (await chrome.tabs.query({ url: 'https://panel.hatiko.ru/*' })).filter(tab => Number.isInteger(tab.id) && panelTabUrl(tab.url));
        tabs.sort((a, b) => Number(!!b.active) - Number(!!a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.id - b.id);
        for (const tab of tabs.slice(0, 3)) {
            if (signal.aborted) return null;
            const reply = await panelTabMessage(tab.id, { operation: 'session' }, signal);
            const current = await chrome.tabs.get(tab.id).catch(() => null);
            if (signal.aborted) return null;
            if (reply?.ok && /^[A-Za-z0-9_-]{16,512}$/.test(reply.token || '') && typeof reply.instance === 'string'
                && reply.instance.length <= 100 && panelTabUrl(current?.url)) {
                panelSession = { token: reply.token, savedAt: Date.now(), tab: { id: tab.id, instance: reply.instance } };
                return { ok: true, token: reply.token };
            }
        }
    } catch { /* Closed/navigated tabs are not an authenticated session. */ }
    return null;
}
async function panelRequestViaTab(request, signal) {
    const route = panelSession?.tab;
    if (!route || !panelTabRequestAllowed(request)) return { event: 'error', error: 'Panel: запрос отклонён' };
    const current = await chrome.tabs.get(route.id).catch(() => null);
    if (!panelTabUrl(current?.url) || signal.aborted) return { event: signal.aborted ? 'abort' : 'error', error: 'Panel: вкладка закрыта или изменена. Повторите проверку panel.' };
    const reply = await panelTabMessage(route.id, { operation: 'request', instance: route.instance, request }, signal);
    if (signal.aborted) return { event: 'abort' };
    const after = await chrome.tabs.get(route.id).catch(() => null);
    if (!reply?.ok || reply.instance !== route.instance || !panelTabUrl(after?.url) || reply.result?.event !== 'load'
        || !Number.isInteger(reply.result.response?.status) || reply.result.response?.finalUrl !== request.url) {
        if (panelSession?.tab === route) panelSession = null;
        memchatDebugRecord({ level: 'error', scope: 'panel', event: 'session-lost', detail: { reason: 'context' } }, 'worker');
        return { event: 'error', error: 'Panel: контекст вкладки изменился. Нажмите panel для повторной проверки.' };
    }
    return reply.result;
}

function startPanelSessionFlight(force) {
    // A queued normal flight may have populated the cache since force was requested.
    if (force) panelSession = null;
    const flight = { promise: null };
    flight.promise = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PANEL_SESSION_TIMEOUT);
        const failure = async (reason, error) => {
            memchatDebugRecord({ level: 'error', scope: 'panel', event: 'session-failed', detail: { reason } }, 'worker');
            return (await recoverPanelFromTab(controller.signal)) || { ok: false, reason, error };
        };
        try {
            await rulesReady;
            if (ruleFailure || controller.signal.aborted) throw new Error('Panel unavailable');
            const response = await fetch('https://panel.hatiko.ru/products', {
                method: 'GET', headers: { Accept: 'text/html' }, credentials: 'include',
                cache: 'no-store', redirect: 'follow', signal: controller.signal
            });
            const finalUrl = new URL(response.url || 'https://panel.hatiko.ru/products');
            if (finalUrl.origin !== 'https://panel.hatiko.ru' || !/^\/products\/?$/.test(finalUrl.pathname)
                || response.status < 200 || response.status >= 300) {
                return await failure('auth', 'Panel: фоновый вход недоступен. Откройте авторизованную panel.hatiko.ru в этом профиле и нажмите panel.');
            }
            const token = extractPanelSessionToken(await response.text());
            if (!token || controller.signal.aborted) return await failure('auth', 'Panel: не удалось подтвердить вход. Откройте panel.hatiko.ru и нажмите panel.');
            // Laravel issues CSRF even for anonymous login pages. Confirm access
            // to an actual protected read-only API with the same browser cookies.
            const auth = await fetch('https://panel.hatiko.ru/api/filter/context', {
                method: 'GET', headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'include', cache: 'no-store', redirect: 'follow', signal: controller.signal
            });
            const authUrl = new URL(auth.url || 'https://panel.hatiko.ru/api/filter/context');
            if (auth.status < 200 || auth.status >= 300 || authUrl.origin !== 'https://panel.hatiko.ru'
                || authUrl.pathname !== '/api/filter/context' || !/application\/json/i.test(auth.headers.get('content-type') || '')) {
                panelSession = null;
                return await failure(auth.status >= 500 ? 'network' : 'auth', 'Panel: нет доступа к API. Откройте авторизованную panel.hatiko.ru и нажмите panel.');
            }
            const proof = await auth.json();
            if (!proof || typeof proof !== 'object' || controller.signal.aborted) throw Error('Invalid Panel auth proof');
            panelSession = { token, savedAt: Date.now() };
            return { ok: true, token };
        } catch {
            return await failure('network', 'Panel: не удалось проверить вход. Проверьте соединение и открытую вкладку panel.hatiko.ru.');
        } finally {
            clearTimeout(timer);
            if (force) {
                if (forcedPanelSessionFlight === flight) forcedPanelSessionFlight = null;
            } else if (normalPanelSessionFlight === flight) normalPanelSessionFlight = null;
        }
    })();
    if (force) forcedPanelSessionFlight = flight;
    else normalPanelSessionFlight = flight;
    return flight.promise;
}

function getPanelSession(force) {
    if (force) panelSession = null;
    if (forcedPanelSessionFlight) return forcedPanelSessionFlight.promise;
    if (queuedPanelSessionFlight) return queuedPanelSessionFlight.promise;
    if (force && normalPanelSessionFlight) {
        const queued = { promise: null };
        queued.promise = (async () => {
            try { await normalPanelSessionFlight.promise; }
            finally {
                if (queuedPanelSessionFlight === queued) queuedPanelSessionFlight = null;
            }
            return startPanelSessionFlight(true);
        })();
        queuedPanelSessionFlight = queued;
        return queued.promise;
    }
    if (!force && panelSession && Date.now() - panelSession.savedAt < PANEL_SESSION_TTL) return Promise.resolve({ ok: true, token: panelSession.token });
    if (!force && normalPanelSessionFlight) return normalPanelSessionFlight.promise;
    return startPanelSessionFlight(force);
}
/* module: extension/worker/order-alerts.js */
// Extension-owned presentation. No site DOM, tokens, or content-tab audio.
const ORDER_NOTIFICATION_ID = 'memchat-orders';
const ORDER_NOTIFICATION_EXPIRY = 'memchat-order-notification-expire';
function orderBearIcon(size) {
    const canvas = new OffscreenCanvas(size, size), ctx = canvas.getContext('2d'), s = size / 32;
    const oval = (x, y, rx, ry, color) => { ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(x * s, y * s, rx * s, ry * s, 0, 0, Math.PI * 2); ctx.fill(); };
    oval(7, 7, 6, 6, '#713f2a'); oval(25, 7, 6, 6, '#713f2a');
    oval(7, 7, 3, 3, '#d8aa78'); oval(25, 7, 3, 3, '#d8aa78');
    oval(16, 18, 14, 13, '#98623b');
    oval(16, 24, 8, 6, '#edc99b');
    oval(10, 17, 2, 2.5, '#23150e'); oval(22, 17, 2, 2.5, '#23150e');
    oval(16, 22, 3, 2, '#23150e'); oval(16, 26, 2, 1, '#713f2a');
    return ctx.getImageData(0, 0, size, size);
}
async function orderUpdateIcon() {
    if (!chrome.action?.setIcon) return;
    const enabled = orderConfig?.settings.enabled === true;
    await chrome.action.setIcon(enabled ? { imageData: { 16: orderBearIcon(16), 32: orderBearIcon(32) } } : { path: 'icon.png' });
    await chrome.action.setTitle({ title: enabled ? '🐻 Оповещатель включён · Открыть боковую панель Memchat' : 'Открыть Мемчат в боковой панели' });
}
let orderAudioCreating = null;
let orderAudioGeneration = 0;
async function orderStopAudio() {
    orderAudioGeneration++;
    if (!chrome.runtime.getContexts) return;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chrome.runtime.getURL('offscreen.html')] });
    if (contexts.length) await chrome.runtime.sendMessage({ target: 'memchat-offscreen', type: 'memchat:audio-stop' });
}
async function orderEnsureAudio() {
    if (orderAudioCreating) return orderAudioCreating;
    orderAudioCreating = (async () => {
        const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chrome.runtime.getURL('offscreen.html')] });
        if (!contexts.length) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['AUDIO_PLAYBACK'], justification: 'One shared Memchat order alarm, independent of open MoySklad tabs.' });
    })().finally(() => { orderAudioCreating = null; });
    return orderAudioCreating;
}
async function orderPlayAudio(isCurrent = () => true) {
    const generation = orderAudioGeneration;
    await orderEnsureAudio();
    if (!isCurrent() || generation !== orderAudioGeneration) return;
    const response = await chrome.runtime.sendMessage({ target: 'memchat-offscreen', type: 'memchat:audio-play' });
    if (!response?.ok) throw Error('Звук расширения недоступен');
}
async function orderPresentResult(result, config, controller) {
    const current = () => config === orderConfig && config.settings.enabled && !controller.signal.aborted;
    if (!result.orders.length || !current()) return [];
    const notify = async () => {
        const permission = await chrome.notifications.getPermissionLevel();
        if (!current()) return;
        if (permission !== 'granted') throw Error('Уведомления отключены в браузере');
        const orders = result.orders;
        await chrome.notifications.create(ORDER_NOTIFICATION_ID, { type: 'basic', iconUrl: 'icon.png',
            title: '🐻 Memchat · Заказы: ' + orders.length,
            message: orders.slice(0, 3).map(item => String(item.name).slice(0, 80) + ' · ' + String(item.organizationName).slice(0, 80)).join('\n') + (result.partial ? '\n⚠ Опрос неполный' : ''),
            priority: 0, silent: true, requireInteraction: config.settings.toastDurationMinutes === 0 });
        if (!current()) { await chrome.notifications.clear(ORDER_NOTIFICATION_ID); return; }
        if (config.settings.toastDurationMinutes > 0) await chrome.alarms.create(ORDER_NOTIFICATION_EXPIRY, { when: Date.now() + config.settings.toastDurationMinutes * 60000 });
        else await chrome.alarms.clear(ORDER_NOTIFICATION_EXPIRY);
    };
    const tasks = [notify()];
    if (config.settings.soundEnabled) tasks.push(orderPlayAudio(current));
    const outcomes = await Promise.allSettled(tasks);
    return outcomes.flatMap((item, index) => item.status === 'rejected' ? [index === 0 ? 'Системные уведомления недоступны' : 'Звук расширения недоступен'] : []);
}
if (chrome.notifications?.onClicked) chrome.notifications.onClicked.addListener(id => {
    if (id !== ORDER_NOTIFICATION_ID) return;
    chrome.tabs.create({ url: 'https://online.moysklad.ru/app/#customerorder', active: true }).catch(() => {});
    chrome.notifications.clear(id).catch(() => {});
    chrome.alarms.clear(ORDER_NOTIFICATION_EXPIRY).catch(() => {});
});
/* module: extension/worker/orders.js */
// Shared order polling is independent of the lifetime/number of content tabs.
// Session storage is extension-private; bearer never enters a broadcast or logs.
const ORDER_SESSION_KEY = 'memchatOrderService_v1';
let orderConfig = null;
let orderSubscribers = new Set();
let orderRevision = 0;
let orderFlight = null;
let orderController = null;
let orderLastResult = null;
let orderConfigChain = Promise.resolve();
function orderMutate(callback) {
    const next = orderConfigChain.then(callback);
    orderConfigChain = next.catch(() => {});
    return next;
}
const orderReady = (async () => {
    try {
        const saved = (await chrome.storage.session.get(ORDER_SESSION_KEY))[ORDER_SESSION_KEY];
        if (saved) { orderConfig = saved.config; orderRevision = saved.revision || 0; orderSubscribers = new Set(saved.subscribers || []); }
        await orderUpdateIcon();
    } catch { /* Configure must successfully persist before enabling polling. */ }
})();
function orderPublicConfig() {
    return { ok: true, settings: orderConfig?.settings, revision: orderRevision };
}
function orderReference(value, kind) {
    return typeof value === 'string' && new RegExp('^https://api\\.moysklad\\.ru/api/remap/1\\.2/entity/' + kind + '/[A-Za-z0-9-]+$').test(value);
}
function orderSettings(raw) {
    const refs = (values, kind) => {
        if (!Array.isArray(values) || !values.every(value => orderReference(value, kind))) throw Error('Invalid references');
        return [...new Set(values)];
    };
    return { enabled: raw?.enabled !== false, soundEnabled: raw?.soundEnabled !== false,
        intervalMinutes: Math.min(1440, Math.max(1, Math.round(Number(raw?.intervalMinutes) || 1))),
        toastDurationMinutes: Math.min(1440, Math.max(0, Math.round(Number(raw?.toastDurationMinutes) || 0))),
        organizationHrefs: refs(raw?.organizationHrefs, 'organization'),
        statusHrefs: refs(raw?.statusHrefs, 'customerorder/metadata/states') };
}
async function orderSetAlarm() {
    if (!orderConfig?.settings.enabled || !orderConfig.settings.soundEnabled) await orderStopAudio().catch(() => {});
    if (!orderConfig?.settings.enabled && chrome.notifications?.clear) await chrome.notifications.clear(ORDER_NOTIFICATION_ID).catch(() => {});
    // Toolbar presentation must never prevent scheduling or pausing the service.
    await orderUpdateIcon().catch(() => {});
    if (!chrome.alarms) return;
    if (!orderConfig?.settings.enabled) await chrome.alarms.clear(ORDER_NOTIFICATION_EXPIRY);
    if (orderConfig?.settings.enabled && orderConfig.settings.organizationHrefs.length && orderConfig.settings.statusHrefs.length) {
        await chrome.alarms.create('memchat-orders', { periodInMinutes: orderConfig.settings.intervalMinutes });
    } else await chrome.alarms.clear('memchat-orders');
}
async function configureOrders(message, sender) {
    await orderReady;
    if (typeof message.token !== 'string' || !message.token.trim() || message.token.length > 4096) throw Error('Invalid token');
    const settings = orderSettings(message.settings);
    const unchanged = orderConfig?.token === message.token && JSON.stringify(orderConfig.settings) === JSON.stringify(settings);
    if (orderConfig && (message.update !== true || unchanged)) {
        if (orderConfig.token !== message.token) return { ok: false, revision: orderRevision, error: 'Другой Bearer в фоне. Сохраните настройки явно для смены аккаунта.' };
        if (sender.tab) orderSubscribers.add(sender.tab.id);
        await chrome.storage.session.set({ [ORDER_SESSION_KEY]: { config: orderConfig, revision: orderRevision, subscribers: [...orderSubscribers] } });
        if (chrome.alarms?.get && !(await chrome.alarms.get('memchat-orders'))) await orderSetAlarm();
        return { ...orderPublicConfig(), pollRequired: false };
    }
    if (orderConfig && message.revision !== orderRevision) return { ...orderPublicConfig(), ok: false, conflict: true, error: 'Настройки изменены в другой вкладке. Повторите изменение.' };
    const subscribers = orderConfig?.token === message.token ? new Set(orderSubscribers) : new Set();
    if (sender.tab) subscribers.add(sender.tab.id);
    const config = { token: message.token, settings, organizations: (Array.isArray(message.organizations) ? message.organizations : [])
        .filter(item => settings.organizationHrefs.includes(item?.href)).map(item => ({ href: item.href, name: String(item.name || '').slice(0, 300) })) };
    await chrome.storage.session.set({ [ORDER_SESSION_KEY]: { config, revision: orderRevision + 1, subscribers: [...subscribers] } });
    orderController?.abort();
    orderConfig = config; orderSubscribers = subscribers; orderRevision++; orderLastResult = null;
    await orderSetAlarm();
    return { ...orderPublicConfig(), pollRequired: true };
}
async function orderGet(path, config, controller) {
    const response = await performRequest({ id: 'background-orders', request: {
        url: 'https://api.moysklad.ru/api/remap/1.2' + path, method: 'GET',
        headers: { Authorization: 'Bearer ' + config.token, Accept: 'application/json;charset=utf-8' },
        anonymous: true, backgroundOrder: true
    } }, { tab: { id: -1 }, frameId: 0 }, controller.signal);
    if (controller.signal.aborted || config !== orderConfig) throw Error('Cancelled');
    if (response.event !== 'load') throw Error('Ошибка соединения с МойСклад');
    const status = response.response.status;
    if (status < 200 || status >= 300) { const error = Error('МойСклад: HTTP ' + status); error.status = status; throw error; }
    let data;
    try { data = JSON.parse(response.response.responseText); } catch { throw Error('Некорректный ответ МойСклад'); }
    if (!Array.isArray(data?.rows)) throw Error('Неполный ответ списка заказов');
    return data;
}
async function deliverOrderResult(result, config, controller, revision) {
    if (!chrome.tabs?.query) return;
    const tabs = await chrome.tabs.query({});
    if (config !== orderConfig || controller.signal.aborted) return;
    const candidates = tabs.filter(tab => orderSubscribers.has(tab.id) && trustedContentSender({ id: chrome.runtime.id, tab, frameId: 0, url: tab.url }));
    candidates.sort((a, b) => Number(!!b.active) - Number(!!a.active));
    for (const tab of candidates) {
            if (config !== orderConfig || controller.signal.aborted) return;
            try {
            const ack = await chrome.tabs.sendMessage(tab.id, { type: 'memchat:orders-result', result, revision, settings: config.settings }, { frameId: 0 });
            if (ack?.ok) return;
        } catch { /* Try another live content world, not every tab. */ }
    }
    for (const native of nativeRuntimeSessions.values()) {
        if (native.orderToken !== config.token || native.orderRevision !== revision || config !== orderConfig || controller.signal.aborted) continue;
        try {
            if (!await privateStorageCredentialCurrent(native.sender, 'Bearer ' + config.token)) continue;
            const ack = await nativeRuntimeRequest(native, { type: 'memchat:orders-result', result, revision, settings: config.settings });
            if (ack?.ok) return;
        } catch { /* A closed native document is not another subscriber. */ }
    }
}
async function pollOrders() {
    await orderReady;
    await orderConfigChain;
    if (orderFlight) return orderFlight;
    const config = orderConfig;
    if (!config?.settings.enabled || !config.settings.organizationHrefs.length || !config.settings.statusHrefs.length) return { ok: false, error: 'Оповещатель выключен или не настроен' };
    const controller = new AbortController();
        const revision = orderRevision;
        orderController = controller;
    orderFlight = (async () => {
        const found = new Map(), failed = [];
        let authFailed = false;
        for (const href of config.settings.organizationHrefs) {
            const label = config.organizations.find(item => item.href === href)?.name || 'Организация недоступна';
            try {
                const rows = new Map();
                let offset = 0;
                for (;;) {
                    const filter = ['organization=' + href, ...config.settings.statusHrefs.map(state => 'state=' + state)].join(';');
                    const data = await orderGet('/entity/customerorder?filter=' + encodeURIComponent(filter)
                        + '&expand=state,organization&order=moment,desc&limit=100&offset=' + offset, config, controller);
                    const previous = rows.size;
                    for (const row of data.rows) {
                        if (!row?.id) throw Error('Заказ без идентификатора');
                        rows.set(row.id, row);
                    }
                    offset += data.rows.length;
                    const more = !!data.meta?.nextHref || (Number.isFinite(data.meta?.size) ? offset < data.meta.size : data.rows.length >= 100);
                    if (!more) break;
                    if (!data.rows.length || rows.size === previous) throw Error('Пагинация заказов не продвигается');
                }
                for (const row of rows.values()) if (config.settings.statusHrefs.includes(row.state?.meta?.href)) {
                    found.set(row.id, { id: row.id, name: row.name || row.id, stateName: row.state?.name || 'Новый', organizationName: label, organizationHref: href });
                }
            } catch (error) {
                if (controller.signal.aborted || config !== orderConfig) return { ok: false, error: 'Опрос отменён: настройки изменены' };
                failed.push(label + ' — ' + (error.message || 'Ошибка запроса'));
                if ([401, 403].includes(error.status)) { authFailed = true; break; }
            }
        }
        if (controller.signal.aborted || config !== orderConfig) return { ok: false, error: 'Опрос отменён' };
        if (authFailed) {
            await orderMutate(async () => {
                if (config !== orderConfig || controller.signal.aborted) return;
                config.settings.enabled = false;
                await chrome.storage.session.set({ [ORDER_SESSION_KEY]: { config, revision: ++orderRevision, subscribers: [...orderSubscribers] } });
                await orderSetAlarm();
            });
        }
        if (config !== orderConfig || controller.signal.aborted) return { ok: false, error: 'Опрос отменён' };
        const result = { id: String(Date.now()) + '-' + orderRevision, orders: [...found.values()], failed, partial: failed.length > 0,
            bearer: authFailed ? 'error' : failed.length === config.settings.organizationHrefs.length ? 'unknown' : 'ok', at: Date.now() };
        result.orders.forEach(order => { order.partial = result.partial; });
        orderLastResult = result;
        result.alertWarnings = await orderPresentResult(result, config, controller);
        if (config !== orderConfig || controller.signal.aborted) return { ok: false, error: 'Опрос отменён: настройки изменены' };
        await deliverOrderResult(result, config, controller, revision);
        return { ok: true, result };
    })().finally(() => { orderFlight = null; if (orderController === controller) orderController = null; });
    return orderFlight;
}
if (chrome.alarms) chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ORDER_NOTIFICATION_EXPIRY) return chrome.notifications.clear(ORDER_NOTIFICATION_ID).catch(() => {});
    if (alarm.name === 'memchat-orders') return pollOrders().catch(() => {});
});
/* module: extension/native-runtime-worker.js */
// Native runtime identities are real Chrome MessageSenders, never synthetic tabs.
// A one-use capability, delivered only to a verified SIDE_PANEL document, binds
// its child port to one window/origin for its entire lifetime.
const nativeRuntimeIdentities = new WeakMap();
const nativeRuntimeSessions = new Map();
const nativeRuntimeTickets = new Map();
let nativeDraftChain = Promise.resolve();
const NATIVE_LAST_ORIGIN_KEY = 'memchatNativeLastOrigin_v1';
let nativeSelectionChain = Promise.resolve();
function nativeSupportedOrigin(origin) {
    try {
        const url = new URL(origin);
        return url.origin === origin && url.protocol === 'https:' && !url.port && !url.username && !url.password
            && MEMCHAT_EXTENSION_CONFIG.pageMatches.some(pattern => {
                const host = new URL(pattern.replace('*.', 'wildcard.')).hostname.replace('wildcard.', '*.');
                return host.startsWith('*.') ? url.hostname === host.slice(2) || url.hostname.endsWith('.' + host.slice(2)) : url.hostname === host;
            });
    } catch { return false; }
}
function nativeDocumentUrl(raw, query, hash) {
    try {
        const url = new URL(raw);
        return url.origin === new URL(chrome.runtime.getURL('offscreen.html')).origin && url.pathname === '/offscreen.html'
            && url.hash === '#' + hash && new RegExp('^\\?' + query + '=[a-f0-9-]{36}$').test(url.search);
    } catch { return false; }
}
const nativePanelWindows = new Map();
async function nativePanelIdentity(sender, windowId) {
    if (!Number.isInteger(windowId) || windowId < 0 || sender?.id !== chrome.runtime.id || sender.tab || sender.frameId !== undefined && sender.frameId !== 0
        || !nativeDocumentUrl(sender.url, 'panel', 'sidebar')) return false;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], documentUrls: [sender.url] });
    const context = contexts.find(context => context.contextType === 'SIDE_PANEL' && context.documentUrl === sender.url
        && (!sender.documentId || context.documentId === sender.documentId));
    if (!context) { nativePanelWindows.delete(sender.url); return false; }
    // Chrome reports windowId=-1 for a global SIDE_PANEL (observed in Chromium).
    // Only our verified native UI can establish this first binding; it obtains
    // its window via windows.getCurrent(). Never let a document retarget later.
    if (context.windowId !== -1 && context.windowId !== windowId) return false;
    if (!nativePanelWindows.has(sender.url)) nativePanelWindows.set(sender.url, windowId);
    return nativePanelWindows.get(sender.url) === windowId;
}
async function nativeLastOrigin() {
    await privateStorageReady;
    await nativeSelectionChain;
    const saved = (await chrome.storage.local.get(NATIVE_LAST_ORIGIN_KEY))[NATIVE_LAST_ORIGIN_KEY];
    return nativeSupportedOrigin(saved) ? saved : 'https://online.moysklad.ru';
}
function nativeRememberOrigin(origin) {
    const work = nativeSelectionChain.then(async () => {
        if (!nativeSupportedOrigin(origin)) throw Error('Invalid origin');
        await privateStorageReady;
        if ((await chrome.storage.local.get(NATIVE_LAST_ORIGIN_KEY))[NATIVE_LAST_ORIGIN_KEY] === origin) return;
        await chrome.storage.local.set({ [NATIVE_LAST_ORIGIN_KEY]: origin });
        if ((await chrome.storage.local.get(NATIVE_LAST_ORIGIN_KEY))[NATIVE_LAST_ORIGIN_KEY] !== origin) throw Error('Selection not durable');
    });
    nativeSelectionChain = work.catch(() => {});
    return work;
}
async function nativeRuntimeTicket(sender, windowId, origin) {
    if (!nativeSupportedOrigin(origin) || !await nativePanelIdentity(sender, windowId)) throw Error('Invalid native identity');
    for (const [ticket, binding] of nativeRuntimeTickets) if (binding.expires < Date.now() || binding.parent.url === sender.url && binding.origin === origin) nativeRuntimeTickets.delete(ticket);
    const ticket = crypto.randomUUID();
    nativeRuntimeTickets.set(ticket, { parent: sender, windowId, origin, expires: Date.now() + 15000 });
    return ticket;
}
function trustedNativeRuntimeSender(sender) { return nativeRuntimeIdentities.has(sender); }
function runtimeSenderOrigin(sender) {
    const native = nativeRuntimeIdentities.get(sender);
    if (native) return native.origin;
    if (typeof trustedContentSender === 'function' && trustedContentSender(sender)) return new URL(sender.url).origin;
    throw Error('Unbound runtime identity');
}
// Track actual focused-site use, not periodic snapshots from a background window.
let nativeFocusGeneration = 0;
async function nativeTrackActiveWindow(windowId) {
    const generation = ++nativeFocusGeneration;
    try {
        const window = await chrome.windows.get(windowId);
        if (!window.focused) return;
        const [tab] = await chrome.tabs.query({ active: true, windowId });
        if (generation === nativeFocusGeneration && supportedActionTab(tab)) await nativeRememberOrigin(new URL(tab.url).origin);
    } catch { /* Closed/unavailable window must not change the saved selection. */ }
}
chrome.tabs?.onActivated?.addListener(info => { void nativeTrackActiveWindow(info.windowId); });
chrome.tabs?.onUpdated?.addListener((id, change, tab) => { if (tab.active && change.url) void nativeTrackActiveWindow(tab.windowId); });
chrome.windows?.onFocusChanged?.addListener(windowId => { if (windowId >= 0) void nativeTrackActiveWindow(windowId); else nativeFocusGeneration++; });
if (chrome.windows?.getLastFocused) chrome.windows.getLastFocused().then(window => nativeTrackActiveWindow(window.id), () => {});
function nativeDraftMessage(message, sender) {
    const session = nativeRuntimeIdentities.get(sender);
    if (!session || session.closed) return Promise.reject(Error('Unbound runtime'));
    const key = 'memchatNativeDraft_v1:' + session.windowId + ':' + session.origin;
    const work = nativeDraftChain.then(async () => {
        if (message.type === 'memchat:native-draft-write') {
            if (typeof message.value !== 'string' || message.value.length > 1024 * 1024) throw Error('Invalid draft');
            await chrome.storage.session.set({ [key]: message.value });
            if ((await chrome.storage.session.get(key))[key] !== message.value) throw Error('Draft not durable');
        }
        const value = (await chrome.storage.session.get(key))[key];
        return { ok: true, value: typeof value === 'string' ? value : '' };
    });
    nativeDraftChain = work.catch(() => {});
    return work;
}
function nativeRuntimeSessionKey(parent, origin) { return parent.url + ':' + origin; }
function nativeRuntimeRequest(session, message) {
    if (session.closed) return Promise.reject(Error('Runtime disconnected'));
    const id = ++session.sequence;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            session.pending.delete(id);
            // Keep the deadline reason distinct so the panel can tell a frozen
            // runtime from an ordinary disconnect instead of backing off blindly.
            const error = Error('Runtime timed out');
            error.code = 'timeout';
            reject(error);
        }, 5000);
        session.pending.set(id, { resolve, reject, timer });
        try { session.port.postMessage({ call: id, message }); }
        catch { clearTimeout(timer); session.pending.delete(id); reject(Error('Runtime disconnected')); }
    });
}
function nativeRuntimeNotify(sender, message) {
    const session = nativeRuntimeIdentities.get(sender);
    if (!session || session.closed) throw Error('Runtime disconnected');
    session.port.postMessage({ message });
}
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'memchat-native-runtime') return;
    const sender = port.sender;
    if (sender?.id !== chrome.runtime.id || sender.tab || sender.frameId !== undefined && sender.frameId !== 0
        || !nativeDocumentUrl(sender.url, 'runtime', 'runtime')) { port.disconnect(); return; }
    let session, binding = false, disconnected = false;
    const close = () => {
        disconnected = true;
        if (!session || session.closed) return;
        session.closed = true; nativeRuntimeIdentities.delete(sender);
        if (nativeRuntimeSessions.get(session.key) === session) nativeRuntimeSessions.delete(session.key);
        privateStorageSubscribers.delete('native:' + sender.url);
        for (const pending of session.pending.values()) { clearTimeout(pending.timer); pending.reject(Error('Runtime disconnected')); }
        session.pending.clear();
        for (const [key, request] of pendingRequests) if (key.startsWith('native:' + sender.url + ':')) { request.event = 'abort'; request.controller.abort(); }
    };
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async packet => {
        try {
            if (!session) {
                if (binding) throw Error('Already binding');
                binding = true;
                const capability = nativeRuntimeTickets.get(packet?.ticket);
                nativeRuntimeTickets.delete(packet?.ticket);
                if (!capability || capability.expires < Date.now() || !await nativePanelIdentity(capability.parent, capability.windowId) || disconnected) throw Error('Invalid native capability');
                const key = nativeRuntimeSessionKey(capability.parent, capability.origin);
                if (nativeRuntimeSessions.has(key)) throw Error('Runtime already bound');
                session = { ...capability, key, sender, port, pending: new Map(), sequence: 0, closed: false,
                    settingsEpoch: crypto.randomUUID(), settingsLast: null };
                nativeRuntimeIdentities.set(sender, session); nativeRuntimeSessions.set(key, session);
                port.postMessage({ ready: true, settingsEpoch: session.settingsEpoch }); return;
            }
            if (Number.isSafeInteger(packet?.answer)) {
                const pending = session.pending.get(packet.answer);
                if (pending) { session.pending.delete(packet.answer); clearTimeout(pending.timer); pending.resolve(packet.reply); }
                return;
            }
            if (!Number.isSafeInteger(packet?.id) || packet.id < 1 || !packet.message || session.closed) throw Error('Invalid native packet');
            // Check the parent is still a native document in the bound window.
            if (!await nativePanelIdentity(session.parent, session.windowId) || session.closed) throw Error('Native parent closed');
            let answered = false;
            const handled = extensionHandleMessage(packet.message, sender, reply => {
                answered = true;
                if (!session.closed) port.postMessage({ id: packet.id, reply });
            });
            if (!handled && !answered) port.postMessage({ id: packet.id, reply: { ok: false, error: 'Недопустимый запрос расширения' } });
        } catch { close(); try { port.disconnect(); } catch { /* Already gone. */ } }
    });
});
/* module: extension/history-worker.js */
// Exact-panel private port: never broadcast history and never persist it.
const sidebarHistoryOwners = new Map();
const SIDEBAR_CHAT_MODES = new Set(['checkHatiko', 'checkHatikoBonuses', 'calculator',
    'calculator_reverse', 'calculator_discount', 'calculator_simple']);
function sidebarHistoryTarget(sender) {
    if (trustedNativeRuntimeSender(sender)) return 'native:' + sender.url;
    if (trustedContentSender(sender)) return 'tab:' + sender.tab.id;
    return null;
}
function sidebarHistoryBind(parent, target, documentToken) {
    const owner = sidebarHistoryOwners.get(parent.url);
    if (!owner || !target || typeof documentToken !== 'string') return;
    owner.targets.set(target, documentToken);
}
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'memchat-sidebar-history') return;
    const sender = port.sender;
    let owner, disconnected = false, binding = false;
    const close = () => {
        disconnected = true;
        if (!owner) return;
        if (sidebarHistoryOwners.get(sender.url) === owner) sidebarHistoryOwners.delete(sender.url);
        for (const pending of owner.pending.values()) { clearTimeout(pending.timer); pending.resolve({ ok: false, closed: true }); }
        owner.pending.clear(); owner.targets.clear();
    };
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async message => {
        if (disconnected) return;
        try {
            if (!owner) {
                if (binding || message?.type !== 'bind') throw Error('Invalid history binding');
                binding = true;
                if (!await nativePanelIdentity(sender, message.windowId) || disconnected) throw Error('Invalid panel');
                // A replacement port may not hijack an existing conversation.
                if (sidebarHistoryOwners.has(sender.url)) throw Error('Already bound');
                owner = { id: crypto.randomUUID(), sender, windowId: message.windowId, port, targets: new Map(), pending: new Map() };
                sidebarHistoryOwners.set(sender.url, owner);
                port.postMessage({ ready: true, owner: owner.id }); return;
            }
            if (message?.type !== 'ack' || typeof message.id !== 'string') return;
            const pending = owner.pending.get(message.id);
            if (pending) { owner.pending.delete(message.id); clearTimeout(pending.timer); pending.resolve({ ok: true }); }
        } catch { close(); try { port.disconnect(); } catch { /* already closed */ } }
    });
});
function sidebarHistoryMessage(message, sender, reply) {
    if (message?.type !== 'memchat:chat-event') return false;
    const run = async () => {
        const target = sidebarHistoryTarget(sender);
        const owner = [...sidebarHistoryOwners.values()].find(value => value.id === message.owner);
        if (!owner) return { ok: false, closed: true };
        if (!target || owner.targets.get(target) !== message.documentToken || !await nativePanelIdentity(owner.sender, owner.windowId)) return { ok: false };
        if (!SIDEBAR_CHAT_MODES.has(message.action) || !Number.isSafeInteger(message.epoch) || message.epoch < 0
            || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)
            || !['append', 'clear'].includes(message.operation)) return { ok: false };
        if (message.operation === 'append') {
            const entry = message.entry;
            if (!entry || entry.action !== message.action || !['user', 'bot', 'system'].includes(entry.sender)
                || !['message', 'emoji', 'timestamp', 'query'].every(key => typeof entry[key] === 'string')
                || JSON.stringify(entry).length > 1024 * 1024) return { ok: false };
        }
        if (owner.pending.has(message.id) || owner.pending.size >= 128) return { ok: false };
        return new Promise(resolve => {
            const timer = setTimeout(() => { owner.pending.delete(message.id); resolve({ ok: false }); }, 5000);
            owner.pending.set(message.id, { resolve, timer });
            try { owner.port.postMessage({ event: { id: message.id, operation: message.operation,
                epoch: message.epoch, action: message.action, entry: message.entry } }); }
            catch { clearTimeout(timer); owner.pending.delete(message.id); resolve({ ok: false, closed: true }); }
        });
    };
    run().then(reply, () => reply({ ok: false })); return true;
}
/* module: extension/sidebar-worker.js */
// Private native-view channel. Never broadcast view data: replies go only to the
// exact requesting native panel. Site/account state stays in its content world.
const SIDEBAR_FEATURES = Object.freeze(['checkHatiko', 'checkHatikoBonuses', 'today', 'tomorrow',
    'calculator', 'calculator_reverse', 'calculator_discount', 'calculator_simple', 'hacker', 'settings']);
async function sidebarDispatch(message) {
    const [tab] = await chrome.tabs.query({ active: true, windowId: message.windowId });
    if (!supportedActionTab(tab)) return { ok: false, reason: 'unsupported' };
    if (message.type === 'memchat:sidebar-command' && tab.id !== message.tabId) return { ok: false, reason: 'changed' };
    const command = message.type === 'memchat:sidebar-status'
        ? { type: 'memchat:feature-status' } : { type: 'memchat:open-feature', feature: message.feature };
    let reply;
    try { reply = await chrome.tabs.sendMessage(tab.id, command, { frameId: 0 }); }
    catch { return { ok: false, reason: 'missing' }; }
    if (!reply?.ok) return { ok: false, reason: ['storage', 'conflict'].includes(reply?.reason) ? reply.reason : 'failed' };
    // Never forward an arbitrary content reply, tab title, URL path/query or persisted data.
    return { ok: true, tabId: tab.id, host: new URL(tab.url).hostname };
}

// A panel's target is captured once and then read, never recomputed from the
// live tab URL: {tabId, windowId, origin, supported}. The origin (and with it
// the private bucket) therefore stays put while the bound tab navigates, loses
// focus or is restored. Only an explicit (re)bind (no tabId) or a tab/window
// mismatch rewrites it; liveness is checked separately.
// MV3 kills the worker after idle time, so the Map alone would restore from the
// global last-origin guess on wake. A copy per panel document lives in
// chrome.storage.session (browser lifetime, never disk) and is read back first.
const SIDEBAR_BINDING_KEY = 'memchatSidebarBinding_v1';
const SIDEBAR_BINDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const sidebarBindings = new Map();
let sidebarBindingRecords = null;
let sidebarBindingChain = Promise.resolve();
async function sidebarBindingLoad() {
    if (sidebarBindingRecords) return sidebarBindingRecords;
    try {
        const saved = (await chrome.storage.session.get(SIDEBAR_BINDING_KEY))[SIDEBAR_BINDING_KEY];
        sidebarBindingRecords = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch {
        memchatDebugRecord({ level: 'error', scope: 'sidebar', event: 'binding-storage', detail: { reason: 'read' } }, 'worker');
        sidebarBindingRecords = {};
    }
    return sidebarBindingRecords;
}
function sidebarBindingValid(binding) {
    return !!binding && Number.isInteger(binding.tabId) && binding.tabId >= 0
        && Number.isInteger(binding.windowId) && binding.windowId >= 0
        && typeof binding.origin === 'string' && typeof binding.supported === 'boolean';
}
// One owner, one assignment: only an explicit rebind or a post-sleep rebuild
// writes. Rewriting by panel URL bounds the record set; stale entries are
// dropped here instead of by a separate collector.
function sidebarBindingSave(panelUrl, binding) {
    const work = sidebarBindingChain.then(async () => {
        const records = await sidebarBindingLoad();
        const cutoff = Date.now() - SIDEBAR_BINDING_MAX_AGE_MS;
        const next = {};
        for (const [key, value] of Object.entries(records)) {
            if (key !== panelUrl && sidebarBindingValid(value) && typeof value.at === 'number' && value.at >= cutoff) next[key] = value;
        }
        next[panelUrl] = { tabId: binding.tabId, windowId: binding.windowId, origin: binding.origin,
            supported: binding.supported, at: Date.now() };
        await chrome.storage.session.set({ [SIDEBAR_BINDING_KEY]: next });
        sidebarBindingRecords = next;
    });
    sidebarBindingChain = work.catch(() => {});
    // A failed write falls back to the in-memory binding for this worker's life.
    return work.catch(() => {
        memchatDebugRecord({ level: 'error', scope: 'sidebar', event: 'binding-storage', detail: { reason: 'write' } }, 'worker');
    });
}
function sidebarBindingLog(binding, source) {
    memchatDebugRecord({ level: 'info', scope: 'sidebar', event: 'binding-created', detail: {
        tabId: binding.tabId, origin: binding.origin, supported: binding.supported, source
    } }, 'worker');
}
function sidebarBindingMismatch(expected, actual) {
    memchatDebugRecord({ level: 'warn', scope: 'sidebar', event: 'binding-mismatch', detail: {
        expected: { tabId: expected.tabId, origin: expected.origin },
        actual: { tabId: actual.tabId, windowId: actual.windowId }
    } }, 'worker');
}
function sidebarDebugHost(origin) {
    try { return typeof origin === 'string' ? new URL(origin).hostname : null; }
    catch { return null; }
}
function sidebarClickId(message) {
    const id = message.clickId;
    return message.event === 'click' && typeof id === 'string' && /^[g-v]{32}$/.test(id) ? id : null;
}
// A failed view is the signal a panel-only report usually lacks: keep the exact
// reason and which captured binding produced it, never page content.
function sidebarDebugFailure(message, binding, reason) {
    const clickId = sidebarClickId(message);
    memchatDebugRecord({ level: 'error', scope: 'sidebar', event: 'view-failed', detail: {
        reason, tabId: Number.isInteger(binding?.tabId) ? binding.tabId : (Number.isInteger(message.tabId) ? message.tabId : null),
        supported: binding?.supported === true, host: sidebarDebugHost(binding?.origin), ...(clickId ? { clickId } : {})
    } }, 'worker');
}
async function sidebarBindingFor(message, sender) {
    const current = sidebarBindings.get(sender.url);
    if (message.tabId === undefined) {
        const [active] = await chrome.tabs.query({ active: true, windowId: message.windowId });
        if (!active) return { reason: 'changed' };
        const supported = supportedActionTab(active);
        const origin = supported ? new URL(active.url).origin : await nativeLastOrigin();
        const binding = { tabId: active.id, windowId: message.windowId, origin, supported };
        sidebarBindings.set(sender.url, binding);
        sidebarBindingLog(binding, 'explicit');
        await sidebarBindingSave(sender.url, binding);
        return { binding };
    }
    if (current) {
        // The binding is immutable for its life; a poll naming another tab is a
        // stale or foreign request, not a rebind.
        if (current.tabId !== message.tabId || current.windowId !== message.windowId) {
            sidebarBindingMismatch(current, message);
            return { reason: 'changed' };
        }
        return { binding: current };
    }
    // The worker slept or restarted. Read the panel's own captured record from
    // session storage first: that copy is the fix for a silently moving private
    // bucket. Only a panel without any record is rebuilt from live tab state.
    const saved = (await sidebarBindingLoad())[sender.url];
    if (sidebarBindingValid(saved) && saved.windowId === message.windowId) {
        if (saved.tabId !== message.tabId) {
            sidebarBindingMismatch(saved, message);
            return { reason: 'changed' };
        }
        const binding = { tabId: saved.tabId, windowId: saved.windowId, origin: saved.origin, supported: saved.supported };
        sidebarBindings.set(sender.url, binding);
        sidebarBindingLog(binding, 'session');
        await sidebarBindingSave(sender.url, binding);
        return { binding };
    }
    let tab;
    try { tab = await chrome.tabs.get(message.tabId); } catch {
        sidebarDebugFailure(message, null, 'closed');
        return { reason: 'closed' };
    }
    if (tab.windowId !== message.windowId) {
        sidebarDebugFailure(message, { tabId: tab.id, windowId: tab.windowId, origin: null, supported: false }, 'changed');
        return { reason: 'changed' };
    }
    const supported = supportedActionTab(tab);
    const origin = supported ? new URL(tab.url).origin : await nativeLastOrigin();
    const binding = { tabId: tab.id, windowId: message.windowId, origin, supported };
    sidebarBindings.set(sender.url, binding);
    // A recovered binding was rebuilt after worker suspension without any saved
    // record; unlike an explicit selection it re-reads current tab state, which
    // is the risky case and should stay rare.
    sidebarBindingLog(binding, 'recovered');
    await sidebarBindingSave(sender.url, binding);
    return { binding };
}
// Availability only: the tab exists, belongs to the panel's window and is not
// discarded/unloaded. Whether the page is a supported site is captured policy in
// the binding, not a liveness test.
async function sidebarBoundTab(message, binding) {
    let tab;
    try { tab = await chrome.tabs.get(binding.tabId); } catch { return { reason: 'closed' }; }
    if (tab.windowId !== message.windowId) return { reason: 'changed' };
    if (tab.status === 'unloaded' || tab.discarded === true) return { reason: 'missing' };
    return { tab };
}
// The UI view/event channel is served exclusively by the panel's own
// extension-hosted runtime. The bound tab is only an optional site-action target:
// its liveness and support decide the separate `site` flag, never whether the
// panel keeps rendering. No request is ever delivered to the site content world.
function sidebarDocumentContext(tab) {
    if (!tab || typeof tab.url !== 'string') return null;
    let hash;
    try { hash = new URL(tab.url).hash; } catch { return null; }
    const match = hash.match(/^#(customerorder|demand)\/edit\?id=([0-9a-fA-F-]{8,64})$/);
    return match ? { type: match[1], id: match[2] } : null;
}
async function sidebarViewDispatch(message, sender) {
    const resolved = await sidebarBindingFor(message, sender);
    if (!resolved.binding) {
        sidebarDebugFailure(message, null, resolved.reason || 'changed');
        return { ok: false, reason: resolved.reason || 'changed' };
    }
    const binding = resolved.binding;
    const origin = binding.origin;
    const bound = await sidebarBoundTab(message, binding);
    const tab = bound.tab;
    // Site availability is a separate capability. A missing, discarded or
    // navigated page only removes the site-action target and the document context;
    // the captured origin keeps rendering the UI from the private runtime.
    if (!tab && bound.reason === 'changed') {
        sidebarDebugFailure(message, binding, 'changed');
        return { ok: false, reason: 'changed' };
    }
    const site = !!tab && binding.supported && supportedActionTab(tab) && new URL(tab.url).origin === origin;
    // The history channel is a private per-panel sink, never a precondition for
    // rendering: a panel that lost it still shows the view and reports its own
    // history error, exactly as a missing credentials path must stay fail-closed
    // for storage alone.
    const history = sidebarHistoryOwners.get(sender.url);
    const clickId = sidebarClickId(message);
    const request = message.type === 'memchat:sidebar-view'
        ? { type: 'memchat:view-snapshot' }
        : { type: 'memchat:view-event', documentToken: message.documentToken,
            key: message.key, event: message.event, value: message.value,
            checked: message.checked, selected: message.selected,
            ...(message.event === 'click' && message.trustedGesture === true ? { trustedGesture: true } : {}),
            ...(clickId ? { clickId } : {}),
            ...(message.event === 'enter' ? { eventId: message.eventId } : {}) };
    // Forward the panel's ETag only on snapshot polls; events always need the
    // full view. Unknown fields stay absent so old content worlds see an
    // ordinary request.
    if (message.type === 'memchat:sidebar-view' && typeof message.knownHash === 'string') request.knownHash = message.knownHash;
    if (message.type === 'memchat:sidebar-view' && typeof message.knownDocumentToken === 'string') request.knownDocumentToken = message.knownDocumentToken;
    // The panel's chat memory is addressed by owner id plus the exact document
    // token that will answer it; a rewritten epoch map can neither move an
    // answer into another mode nor revive a cleared history.
    if (history) {
        request.historyOwner = history.id;
        request.chatMode = SIDEBAR_FEATURES.includes(message.chatMode) ? message.chatMode : null;
        request.chatEpochs = Object.fromEntries([...SIDEBAR_CHAT_MODES].map(mode =>
            [mode, Number.isSafeInteger(message.chatEpochs?.[mode]) && message.chatEpochs[mode] >= 0 ? message.chatEpochs[mode] : 0]));
    }
    // The bounded open-document context is derived only from the captured tab URL
    // and only while that page is still the supported site. No path/query, title
    // or page-supplied selector crosses the channel.
    request.documentContext = site ? sidebarDocumentContext(tab) : null;
    let historyTarget;
    let view;
    const relayClickTrace = route => {
        if (clickId) memchatDebugRecord({ level: 'debug', scope: 'sidebar', event: 'click-relayed', detail: { clickId, route } }, 'worker');
    };
    try {
        const session = nativeRuntimeSessions.get(nativeRuntimeSessionKey(sender, origin));
        if (!session) {
            // The panel's own runtime is the only view host. If it is not bound yet,
            // hand the panel a one-use capability instead of ever falling back to
            // the site content world.
            if (message.type !== 'memchat:sidebar-view') return { ok: false, reason: 'changed' };
            return { ok: true, tabId: binding.tabId, host: new URL(origin).hostname, site, native: !site,
                runtime: { origin, ticket: await nativeRuntimeTicket(sender, message.windowId, origin) } };
        }
        historyTarget = 'native:' + session.sender.url;
        relayClickTrace('runtime');
        view = await nativeRuntimeRequest(session, request);
    } catch (error) {
        const reason = error?.code === 'timeout' ? 'timeout' : 'missing';
        sidebarDebugFailure(message, binding, reason);
        return { ok: false, reason };
    }
    if (!await nativePanelIdentity(sender, message.windowId)) {
        sidebarDebugFailure(message, binding, 'changed');
        return { ok: false, reason: 'changed' };
    }
    if (!view?.ok) {
        const reason = ['storage', 'conflict', 'changed', 'timeout', 'too-large'].includes(view?.reason) ? view.reason : 'failed';
        sidebarDebugFailure(message, binding, reason);
        return { ok: false, reason };
    }
    // Only a first binding or an event from the visible bound tab records the
    // selection; a background poll of a non-active tab must not overwrite it.
    const activeBound = message.tabId === undefined || (message.type === 'memchat:sidebar-event'
        && (await chrome.tabs.query({ active: true, windowId: message.windowId }))[0]?.id === binding.tabId);
    if (site && activeBound && (await chrome.windows.get(message.windowId)).focused) await nativeRememberOrigin(origin);
    // Only a view that really answered may become the target of this panel's
    // chat sink; a refused request must not bind a document that never rendered.
    if (history) sidebarHistoryBind(sender, historyTarget, view.documentToken);
    return { ok: true, tabId: binding.tabId, host: new URL(origin).hostname, site, native: !site, view };
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!['memchat:sidebar-status', 'memchat:sidebar-command', 'memchat:sidebar-view', 'memchat:sidebar-event'].includes(message?.type)) return false;
    if (sender.id !== chrome.runtime.id || sender.tab || (sender.frameId !== undefined && sender.frameId !== 0)
        || !nativeDocumentUrl(sender.url, 'panel', 'sidebar')
        || !Number.isInteger(message.windowId) || message.windowId < 0
        || (message.type === 'memchat:sidebar-command' && (!Number.isInteger(message.tabId) || message.tabId < 0
            || !SIDEBAR_FEATURES.includes(message.feature)))
        || (message.type === 'memchat:sidebar-view' && message.tabId !== undefined && (!Number.isInteger(message.tabId) || message.tabId < 0))
        || (message.type === 'memchat:sidebar-view' && ((message.knownHash !== undefined
            && (typeof message.knownHash !== 'string' || message.knownHash.length > 64))
            || (message.knownDocumentToken !== undefined
            && (typeof message.knownDocumentToken !== 'string' || message.knownDocumentToken.length > 100))))
        || (message.type === 'memchat:sidebar-event' && (!Number.isInteger(message.tabId) || message.tabId < 0
            || typeof message.documentToken !== 'string' || message.documentToken.length > 100
            || typeof message.key !== 'string' || !/^\d{1,8}$/.test(message.key)
            || !['click', 'input', 'change', 'enter'].includes(message.event)
            || (message.event === 'enter' && (typeof message.eventId !== 'string'
                || !/^[a-f0-9-]{1,64}$/.test(message.eventId)))))) {
        sendResponse({ ok: false, reason: 'invalid' }); return false;
    }
    nativePanelIdentity(sender, message.windowId).then(valid => valid
        ? (['memchat:sidebar-view', 'memchat:sidebar-event'].includes(message.type)
            ? sidebarViewDispatch(message, sender) : sidebarDispatch(message))
        : { ok: false, reason: 'invalid' }).then(sendResponse, () => sendResponse({ ok: false, reason: 'failed' }));
    return true;
});
/* module: src/features/reprice/service.js */
const MEMCHAT_REPRICE_API = 'https://api.moysklad.ru/api/remap/1.2';
const MEMCHAT_REPRICE_PRICE_TYPES = '/context/companysettings/pricetype';
const MEMCHAT_REPRICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEMCHAT_REPRICE_DEFAULTS = Object.freeze({ multiplier: '1.041', rounding: 'up', step: '100', subtract: '10' });

function memchatRepriceFormula(rules) {
    const decimal = (value, places) => {
        if (typeof value !== 'string' || !new RegExp(`^\\d{1,8}(?:\\.\\d{1,${places}})?$`).test(value)) {
            throw Error('Введите десятичные значения коэффициента, шага и вычитания.');
        }
        const [whole, fraction = ''] = value.split('.');
        const suffix = fraction.replace(/0+$/, '');
        return String(Number(whole)) + (suffix ? '.' + suffix : '');
    };
    const multiplier = decimal(rules.multiplier, 6);
    const step = decimal(rules.step, 2);
    const subtract = decimal(rules.subtract, 2);
    const rounding = rules.rounding;
    if (Number(multiplier) <= 0 || Number(step) <= 0) throw Error('Коэффициент и шаг должны быть больше нуля.');
    if (!['up', 'nearest', 'down'].includes(rounding)) throw Error('Выберите направление округления.');
    return { multiplier, rounding, step, subtract };
}

function memchatRepricePriceTypes(payload) {
    if (!Array.isArray(payload)) throw Error('Справочник типов цен недоступен.');
    const types = new Map();
    for (const row of payload) {
        if (typeof row?.id !== 'string' || !MEMCHAT_REPRICE_UUID.test(row.id) || types.has(row.id)
            || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 300
            || row.meta?.href !== MEMCHAT_REPRICE_API + MEMCHAT_REPRICE_PRICE_TYPES + '/' + row.id) {
            throw Error('Некорректный справочник типов цен.');
        }
        types.set(row.id, row.name);
    }
    return types;
}

function createMemchatRepriceService(config) {
    'use strict';

    const ORDER_ID = config.orderId;
    const BASE_PRICE_TYPE_ID = config.baseTypeId;
    const BASE_PRICE_TYPE_NAME = config.baseTypeName;
    const TARGET_PRICE_TYPE_ID = config.targetTypeId;
    const TARGET_PRICE_TYPE_NAME = config.targetTypeName;
    const PRICE_TYPE_CONTEXT_PATH = MEMCHAT_REPRICE_PRICE_TYPES;
    const API = MEMCHAT_REPRICE_API;
    const POSITIONS_LIMIT = 1000;
    const formula = memchatRepriceFormula({ ...MEMCHAT_REPRICE_DEFAULTS, ...config });
    const scaled = (value, places) => {
        const [whole, fraction = ''] = value.split('.');
        return BigInt(whole + fraction.padEnd(places, '0'));
    };
    const multiplier = scaled(formula.multiplier, 6);
    const step = scaled(formula.step, 2);
    const subtract = scaled(formula.subtract, 2);
    const divisor = 1000000n * step;
    const UUID_PATTERN = MEMCHAT_REPRICE_UUID;
    const CARD_VOLATILE = ['meta', 'context', 'updated', 'salePrices'];
    const DOCUMENT_VOLATILE = ['meta', 'context', 'positions', 'updated'];

    function failure(code, message) {
        const error = new Error(message);
        error.code = code;
        return error;
    }

    function invalid(code, message) {
        const error = failure(code, message);
        error.validation = true;
        return error;
    }

    function integer(value) {
        if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
        if (typeof value === 'bigint') {
            const converted = Number(value);
            return Number.isSafeInteger(converted) ? converted : null;
        }
        if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
            const converted = Number(value.trim());
            return Number.isSafeInteger(converted) ? converted : null;
        }
        return null;
    }

    function calculate(baseKopecks) {
        const base = integer(baseKopecks);
        if (base === null || base <= 0) {
            throw failure('invalid-base', 'Базовая цена должна быть положительным целым числом копеек');
        }
        const offset = formula.rounding === 'up' ? divisor - 1n : formula.rounding === 'nearest' ? divisor / 2n : 0n;
        const rounded = (BigInt(base) * multiplier + offset) / divisor;
        const result = rounded * step - subtract;
        if (result <= 0n || !Number.isSafeInteger(Number(result))) {
            throw invalid('out-of-range', 'Рассчитанная цена должна быть положительной и в безопасном диапазоне');
        }
        return Number(result);
    }

    function canonical(value) {
        if (value === void 0) return 'null';
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
        return '{' + Object.keys(value).sort()
            .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }

    function copy(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function lastSegment(href) {
        const parts = String(href).split('?')[0].split('/');
        return parts[parts.length - 1];
    }

    function readPath(path) {
        if (typeof path !== 'string' || path.length === 0) {
            throw failure('invalid-read-path', 'Некорректный адрес чтения МойСклад');
        }
        if (path === PRICE_TYPE_CONTEXT_PATH) return path;
        if (!path.startsWith('/entity/') || path.indexOf('//') !== -1) {
            throw failure('invalid-read-path', 'Чтение разрешено только в /entity');
        }
        return path;
    }

    async function readJson(read, path) {
        const data = await read(readPath(path));
        if (data && Array.isArray(data.errors) && data.errors.length) {
            throw failure('api-response', 'Ответ МойСклад содержит ошибки');
        }
        return data;
    }

    function linkBase(href, marker) {
        if (typeof href !== 'string' || !href) {
            throw failure('identity', 'Не удалось определить адрес API МойСклад');
        }
        const clean = href.split('?')[0];
        if (clean !== API + marker) {
            throw failure('identity', 'Ссылка вне согласованного адреса МойСклад');
        }
        return API;
    }

    function orderBase(order) {
        return linkBase(order && order.meta && order.meta.href,
            '/entity/internalorder/' + ORDER_ID);
    }

    function cardBase(card, id) {
        return linkBase(card && card.meta && card.meta.href, '/entity/product/' + id);
    }

    function relative(href, base) {
        if (typeof href !== 'string' || !href) {
            throw failure('scope', 'Некорректная ссылка МойСклад');
        }
        if (href.charAt(0) === '/') {
            if (!href.startsWith('/entity/') || href.indexOf('//') !== -1) {
                throw failure('scope', 'Ссылка вне согласованного API МойСклад');
            }
            return href;
        }
        if (!href.startsWith(base + '/entity/')) {
            throw failure('scope', 'Ссылка вне согласованного API МойСклад');
        }
        return href.slice(base.length);
    }

    function productRef(href, base) {
        const path = relative(href, base);
        const segments = path.split('?')[0].split('/');
        if (segments.length !== 4 || segments[1] !== 'entity' || segments[2] !== 'product'
            || !UUID_PATTERN.test(segments[3])) {
            throw invalid('product-ref', 'Некорректная ссылка product');
        }
        return { id: segments[3], path };
    }

    function priceTypeId(price) {
        const priceType = price && price.priceType;
        if (!priceType) return '';
        if (typeof priceType.id === 'string' && priceType.id) return priceType.id;
        return priceType.meta && typeof priceType.meta.href === 'string'
            ? lastSegment(priceType.meta.href) : '';
    }

    function selectPrice(card, id, name) {
        if (!card || !Array.isArray(card.salePrices)) {
            throw invalid('prices', 'В карточке нет типов цен');
        }
        const matches = card.salePrices.filter(price => priceTypeId(price) === id);
        if (matches.length !== 1 || (name !== undefined && matches[0].priceType?.name !== name)
            || matches[0].priceType?.meta?.href !== API + PRICE_TYPE_CONTEXT_PATH + '/' + id) {
            throw invalid('prices', 'Отсутствует или переименован тип цены ' + name);
        }
        const price = matches[0];
        if (!price.currency || !price.currency.meta
            || typeof price.currency.meta.href !== 'string') {
            throw invalid('currency', 'У типа цены нет валюты');
        }
        return price;
    }

    async function requireRuble(read, price, base, cache) {
        const path = relative(price.currency.meta.href, base);
        const segments = path.split('?')[0].split('/');
        if (segments.length !== 4 || segments[2] !== 'currency'
            || !UUID_PATTERN.test(segments[3])) {
            throw invalid('currency', 'Некорректная ссылка валюты');
        }
        let iso = cache.get(path);
        if (iso === void 0) {
            const data = await readJson(read, path);
            iso = data && data.isoCode;
            cache.set(path, iso);
        }
        if (iso !== 'RUB') throw invalid('currency', 'Валюта цены не RUB');
    }

    function otherPrices(card) {
        const prices = card && Array.isArray(card.salePrices) ? card.salePrices : [];
        return prices
            .filter(price => priceTypeId(price) !== TARGET_PRICE_TYPE_ID)
            .map(price => ({
                id: priceTypeId(price),
                value: Number(price.value),
                currency: price.currency && price.currency.meta
                    ? String(price.currency.meta.href) : ''
            }))
            .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    }

    function businessFields(card) {
        const fields = {};
        Object.keys(card || {}).forEach(key => {
            if (CARD_VOLATILE.indexOf(key) === -1) fields[key] = card[key];
        });
        return fields;
    }

    function documentSignature(order, positions) {
        const header = {};
        Object.keys(order || {}).forEach(key => {
            if (DOCUMENT_VOLATILE.indexOf(key) === -1) header[key] = order[key];
        });
        const rows = positions.map(position => {
            const row = {};
            Object.keys(position || {}).forEach(key => {
                if (key !== 'meta' && key !== 'assortment') row[key] = position[key];
            });
            row.assortment = position && position.assortment && position.assortment.meta
                ? position.assortment.meta.href : null;
            return row;
        }).sort((left, right) => {
            const a = String(left.id === void 0 ? '' : left.id);
            const b = String(right.id === void 0 ? '' : right.id);
            return a < b ? -1 : a > b ? 1 : 0;
        });
        return canonical({ header, positions: rows });
    }

    async function collectPages(read, first, base, endpoint) {
        const rows = [];
        const visited = new Set();
        let expectedSize;
        let next = first;
        while (next) {
            const path = relative(next, base);
            if (path.split('?')[0] !== endpoint) {
                throw failure('pagination', 'Некорректная пагинация МойСклад');
            }
            if (visited.has(path)) {
                throw failure('pagination', 'Повторная страница пагинации МойСклад');
            }
            visited.add(path);
            const page = await readJson(read, path);
            if (!page || !Array.isArray(page.rows) || !page.meta) {
                throw failure('pagination', 'Неполная страница пагинации МойСклад');
            }
            const size = integer(page.meta.size);
            if (size === null || size < 0) {
                throw failure('pagination', 'Не указан размер выборки МойСклад');
            }
            if (page.meta.offset !== void 0 && integer(page.meta.offset) !== rows.length) {
                throw failure('pagination', 'Неверное смещение пагинации МойСклад');
            }
            if (expectedSize !== void 0 && size !== expectedSize) {
                throw failure('pagination', 'Размер выборки изменился во время чтения МойСклад');
            }
            expectedSize = size;
            rows.push.apply(rows, page.rows);
            if (rows.length > size) {
                throw failure('pagination', 'Лишние строки в выборке МойСклад');
            }
            if (page.meta.nextHref) {
                if (typeof page.meta.nextHref !== 'string' || !page.rows.length || rows.length >= size) {
                    throw failure('pagination', 'Некорректное продолжение пагинации МойСклад');
                }
                next = page.meta.nextHref;
            } else {
                if (rows.length !== size) {
                    throw failure('pagination', 'Неполная выборка МойСклад');
                }
                next = null;
            }
        }
        if (expectedSize === void 0) throw failure('pagination', 'Неполная выборка МойСклад');
        return rows;
    }

    function checkPriceTypes(payload) {
        const types = memchatRepricePriceTypes(payload);
        if (BASE_PRICE_TYPE_ID === TARGET_PRICE_TYPE_ID || !types.has(BASE_PRICE_TYPE_ID) || !types.has(TARGET_PRICE_TYPE_ID)
            || types.get(BASE_PRICE_TYPE_ID) !== BASE_PRICE_TYPE_NAME || types.get(TARGET_PRICE_TYPE_ID) !== TARGET_PRICE_TYPE_NAME) {
            throw failure('pricetype-context', 'Тип цены не совпадает с настройкой. Обновите правила переоценки.');
        }
    }

    async function makePlan(read) {
        if (typeof read !== 'function') throw new TypeError('plan requires a read function');
        if (typeof ORDER_ID !== 'string' || !UUID_PATTERN.test(ORDER_ID)) throw failure('identity', 'Некорректный внутренний заказ');
        checkPriceTypes(await readJson(read, PRICE_TYPE_CONTEXT_PATH));

        const order = await readJson(read, '/entity/internalorder/' + ORDER_ID);
        const base = orderBase(order);
        if (!order || order.id !== ORDER_ID || typeof order.name !== 'string' || !order.name.trim()) {
            throw failure('identity', 'Внутренний заказ не совпадает со ссылкой');
        }
        const endpoint = '/entity/internalorder/' + ORDER_ID + '/positions';
        const positions = await collectPages(read,
            endpoint + '?expand=assortment&limit=' + POSITIONS_LIMIT, base, endpoint);

        const entries = [];
        const skipped = [];
        const seen = new Set();
        const cache = new Map();

        for (const position of positions) {
            const assortment = position && position.assortment;
            const href = assortment && assortment.meta && assortment.meta.href;
            const type = assortment && assortment.meta && assortment.meta.type;
            const label = assortment && typeof assortment.name === 'string' && assortment.name
                ? assortment.name : (typeof href === 'string' ? href : 'позиция');
            if (type !== 'product' || typeof href !== 'string') {
                skipped.push({ name: label, reason: 'поддерживаются только карточки product' });
                continue;
            }
            let product;
            try {
                product = productRef(href, base);
            } catch (error) {
                if (error && error.validation === true) {
                    skipped.push({ name: label, reason: error.message });
                    continue;
                }
                throw error;
            }
            if (seen.has(product.id)) continue;
            seen.add(product.id);

            const card = await readJson(read, product.path);
            if (!card || card.id !== product.id || typeof card.name !== 'string') {
                throw failure('identity', 'Карточка не совпадает с позицией заказа');
            }
            try {
                const basePrice = selectPrice(card, BASE_PRICE_TYPE_ID, BASE_PRICE_TYPE_NAME);
                const targetPrice = selectPrice(card, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME);
                await requireRuble(read, basePrice, base, cache);
                await requireRuble(read, targetPrice, base, cache);
                const baseKopecks = integer(basePrice.value);
                if (baseKopecks === null || baseKopecks <= 0) {
                    throw invalid('base', 'Базовая цена должна быть положительной и целой');
                }
                const old = integer(targetPrice.value);
                if (old === null) throw invalid('target', 'Ценник должен быть целым числом копеек');
                if (old < 0) throw invalid('target', 'Отрицательный текущий ценник');
                const next = Number(calculate(baseKopecks));
                entries.push({ id: product.id, name: card.name, base: baseKopecks, old, new: next });
            } catch (error) {
                if (error && error.validation === true) {
                    skipped.push({ name: label, reason: error.message });
                    continue;
                }
                throw error;
            }
        }
        return { orderName: order.name, signature: documentSignature(order, positions), entries, skipped };
    }

    async function plan(read) {
        return makePlan(read);
    }

    function differences(entries) {
        const changed = {};
        for (const entry of entries) {
            if (entry && entry.new !== entry.old) {
                changed[entry.id] = { base: entry.base, old: entry.old, new: entry.new };
            }
        }
        return changed;
    }

    function metaCopy(meta) {
        if (!meta || typeof meta !== 'object') {
            throw invalid('prices', 'Нет метаданных типа цены');
        }
        const result = {};
        Object.keys(meta).forEach(key => { result[key] = meta[key]; });
        return result;
    }

    function payloadFor(entry, targetPrice) {
        return {
            salePrices: [{
                value: entry.new,
                priceType: { meta: metaCopy(targetPrice.priceType.meta) },
                currency: { meta: metaCopy(targetPrice.currency.meta) }
            }]
        };
    }

    function verifyWritable(card, entry, before) {
        if (!card || card.id !== entry.id || card.name !== entry.name) {
            throw invalid('identity', 'Карточка изменилась во время переоценки');
        }
        const basePrice = selectPrice(card, BASE_PRICE_TYPE_ID, BASE_PRICE_TYPE_NAME);
        const targetPrice = selectPrice(card, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME);
        if (integer(basePrice.value) !== entry.base) {
            throw invalid('base', 'Базовая цена изменилась во время переоценки');
        }
        if (integer(targetPrice.value) !== entry.new) {
            throw invalid('target', 'Ценник не подтверждён обратным чтением');
        }
        if (targetPrice.currency.meta.href !== selectPrice(before, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME).currency.meta.href) {
            throw invalid('currency', 'Изменилась валюта целевой цены');
        }
        if (canonical(otherPrices(card)) !== canonical(otherPrices(before))) {
            throw invalid('prices', 'Изменился другой тип цены');
        }
        if (canonical(businessFields(card)) !== canonical(businessFields(before))) {
            throw invalid('fields', 'Изменились другие поля карточки');
        }
    }

    async function verifyStable(card, entry, expected, read, base, cache) {
        if (!card || card.id !== entry.id || card.name !== entry.name) {
            throw invalid('identity', 'Итоговая карточка не совпадает с планом');
        }
        const basePrice = selectPrice(card, BASE_PRICE_TYPE_ID, BASE_PRICE_TYPE_NAME);
        const targetPrice = selectPrice(card, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME);
        await requireRuble(read, basePrice, base, cache);
        await requireRuble(read, targetPrice, base, cache);
        if (integer(basePrice.value) !== entry.base) {
            throw invalid('base', 'Итоговая базовая цена не совпадает');
        }
        if (integer(targetPrice.value) !== expected) {
            throw invalid('target', 'Итоговый ценник не совпадает');
        }
    }

    function makeJournal(fresh, changed) {
        return {
            status: 'writing',
            checked: 0,
            verified: 0,
            signature: fresh.signature,
            total: fresh.entries.length,
            changed: changed.length,
            intent: null,
            records: changed.map(entry => ({
                id: entry.id,
                name: entry.name,
                old: entry.old,
                new: entry.new,
                outcome: 'pending'
            })),
            error: null
        };
    }

    async function saveJournal(persist, journal) {
        if (typeof persist !== 'function') return false;
        const snapshot = copy(journal);
        try {
            const stored = await persist(snapshot);
            return stored !== null && typeof stored === 'object'
                && canonical(stored) === canonical(snapshot);
        } catch (error) {
            return false;
        }
    }

    function setOutcome(journal, id, outcome) {
        for (const record of journal.records) {
            if (record.id === id) record.outcome = outcome;
        }
    }

    function recount(journal) {
        let checked = 0;
        let verified = 0;
        for (const record of journal.records) {
            if (record.outcome === 'pending' || record.outcome === 'writing') continue;
            checked += 1;
            if (record.outcome === 'verified' || record.outcome === 'applied'
                || record.outcome === 'applied-after-error') verified += 1;
        }
        journal.checked = checked;
        journal.verified = verified;
    }

    function failureStatus(journal) {
        return journal.verified > 0 ? 'interrupted' : 'failed';
    }

    async function finalAudit(journal, read, fresh) {
        let checked = 0;
        let verified = 0;
        try {
            const cache = new Map();
            for (const entry of fresh.entries) {
                const card = await readJson(read, '/entity/product/' + entry.id);
                cardBase(card, entry.id);
                await verifyStable(card, entry, entry.new, read, API, cache);
                checked += 1;
                verified += 1;
            }
            const order = await readJson(read, '/entity/internalorder/' + ORDER_ID);
            const base = orderBase(order);
            if (!order || order.id !== ORDER_ID || order.name !== fresh.orderName) {
                throw invalid('identity', 'Итоговый внутренний заказ не совпадает');
            }
            const endpoint = '/entity/internalorder/' + ORDER_ID + '/positions';
            const positions = await collectPages(read,
                endpoint + '?expand=assortment&limit=' + POSITIONS_LIMIT, base, endpoint);
            if (documentSignature(order, positions) !== fresh.signature) {
                journal.status = failureStatus(journal);
                journal.checked = checked;
                journal.verified = verified;
                journal.error = 'signature-changed';
                return journal;
            }
            journal.checked = checked;
            journal.verified = verified;
            journal.status = 'verified';
            journal.intent = null;
            journal.error = null;
            for (const record of journal.records) record.outcome = 'verified';
            return journal;
        } catch (error) {
            journal.status = failureStatus(journal);
            journal.checked = checked;
            journal.verified = verified;
            journal.error = 'final-read-failed';
            return journal;
        }
    }

    async function finish(journal, persist) {
        const stored = await saveJournal(persist, journal);
        if (journal.status === 'verified' && !stored) {
            journal.status = 'uncertain';
            journal.error = 'persist-failed';
        }
        return journal;
    }

    async function apply(preview, ports) {
        const options = ports || {};
        const read = options.read;
        const write = options.write;
        const persist = options.persist;
        if (typeof read !== 'function' || typeof write !== 'function') {
            throw new TypeError('apply requires read and write functions');
        }
        if (!preview || typeof preview !== 'object' || typeof preview.signature !== 'string'
            || !Array.isArray(preview.entries)) {
            throw new TypeError('apply requires an explicitly captured preview');
        }

        let fresh;
        try {
            fresh = await makePlan(read);
        } catch (error) {
            return {
                status: 'failed', checked: 0, verified: 0,
                signature: preview.signature, total: 0, changed: 0,
                intent: null, records: [], error: 'plan-failed'
            };
        }

        const changed = fresh.entries.filter(entry => entry.new !== entry.old);
        const journal = makeJournal(fresh, changed);
        const sorted = rows => rows.slice().sort((left, right) => left.id.localeCompare(right.id));
        const stale = fresh.signature !== preview.signature
            || canonical(sorted(fresh.entries)) !== canonical(sorted(preview.entries))
            || canonical(fresh.skipped) !== canonical(preview.skipped);
        if (stale) {
            journal.status = 'failed';
            journal.error = 'stale-preview';
            await saveJournal(persist, journal);
            return journal;
        }

        if (!changed.length) {
            const audited = await finalAudit(journal, read, fresh);
            return finish(audited, persist);
        }

        for (const entry of changed) {
            const path = '/entity/product/' + entry.id;
            let before;
            try {
                before = await readJson(read, path);
            } catch (error) {
                journal.status = failureStatus(journal);
                journal.error = 'prewrite-read-failed';
                await saveJournal(persist, journal);
                return journal;
            }

            let targetPrice;
            try {
                if (!before || before.id !== entry.id || before.name !== entry.name) {
                    throw invalid('identity', 'Карточка изменилась после предпросмотра');
                }
                const basePrice = selectPrice(before, BASE_PRICE_TYPE_ID, BASE_PRICE_TYPE_NAME);
                targetPrice = selectPrice(before, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME);
                if (integer(basePrice.value) !== entry.base
                    || integer(targetPrice.value) !== entry.old) {
                    throw invalid('preview', 'Цена изменилась после предпросмотра');
                }
                const base = cardBase(before, entry.id);
                const cache = new Map();
                await requireRuble(read, basePrice, base, cache);
                await requireRuble(read, targetPrice, base, cache);
            } catch (error) {
                journal.status = failureStatus(journal);
                journal.error = error && error.validation === true
                    ? 'prewrite-mismatch' : 'prewrite-read-failed';
                await saveJournal(persist, journal);
                return journal;
            }

            journal.intent = {
                id: entry.id,
                name: entry.name,
                path,
                base: entry.base,
                old: entry.old,
                new: entry.new,
                priceType: {
                    id: TARGET_PRICE_TYPE_ID,
                    name: TARGET_PRICE_TYPE_NAME,
                    href: String(targetPrice.priceType.meta.href)
                },
                currency: { href: String(targetPrice.currency.meta.href) },
                others: otherPrices(before),
                fields: canonical(businessFields(before))
            };
            journal.status = 'writing';
            setOutcome(journal, entry.id, 'writing');
            recount(journal);
            if (!await saveJournal(persist, journal)) {
                journal.status = 'failed';
                journal.intent = null;
                journal.error = 'persist-failed';
                return journal;
            }

            const payload = payloadFor(entry, targetPrice);
            let writeFailed = false;
            try {
                await write(path, payload);
            } catch (error) {
                writeFailed = true;
            }

            let after;
            try {
                after = await readJson(read, path);
            } catch (error) {
                journal.status = 'uncertain';
                journal.error = 'readback-failed';
                setOutcome(journal, entry.id, 'uncertain');
                recount(journal);
                await saveJournal(persist, journal);
                return journal;
            }

            try {
                verifyWritable(after, entry, before);
            } catch (error) {
                journal.status = 'uncertain';
                journal.error = writeFailed ? 'write-failed-unverified' : 'readback-mismatch';
                setOutcome(journal, entry.id, 'uncertain');
                recount(journal);
                await saveJournal(persist, journal);
                return journal;
            }

            journal.intent = null;
            setOutcome(journal, entry.id, writeFailed ? 'applied-after-error' : 'verified');
            recount(journal);
            if (!await saveJournal(persist, journal)) {
                journal.status = 'uncertain';
                journal.error = 'persist-failed';
                return journal;
            }
            if (writeFailed) {
                journal.status = 'interrupted';
                journal.error = 'write-failed-applied';
                await saveJournal(persist, journal);
                return journal;
            }
        }

        const audited = await finalAudit(journal, read, fresh);
        return finish(audited, persist);
    }

    async function unresolved(journal, persist) {
        journal.status = 'uncertain';
        await saveJournal(persist, journal);
        return {
            summary: 'interrupted', status: journal.status, resolved: false, blocked: true,
            outcome: 'unresolved', checked: journal.checked, verified: journal.verified,
            intent: journal.intent
        };
    }

    async function reconcile(journal, ports) {
        const options = ports || {};
        const read = options.read;
        const persist = options.persist;
        if (typeof read !== 'function') throw new TypeError('reconcile requires a read function');
        if (!journal || typeof journal !== 'object') {
            throw new TypeError('reconcile requires a journal');
        }

        journal = copy(journal);
        const intent = journal.intent;
        if (journal.status === 'verified' && !intent) {
            return {
                summary: 'finished', status: 'verified', resolved: true, blocked: false,
                outcome: 'verified', checked: journal.checked, verified: journal.verified, intent: null
            };
        }
        if (!intent) {
            journal.status = 'interrupted';
            const resolved = await saveJournal(persist, journal);
            return {
                summary: 'interrupted', status: journal.status, resolved, blocked: !resolved,
                outcome: 'none', checked: journal.checked, verified: journal.verified, intent: null
            };
        }

        let card;
        try {
            if (!UUID_PATTERN.test(intent.id) || intent.path !== '/entity/product/' + intent.id) throw Error('Некорректное намерение записи');
            card = await readJson(read, intent.path);
        } catch (error) {
            return unresolved(journal, persist);
        }

        try {
            if (!card || card.id !== intent.id || card.name !== intent.name) {
                throw invalid('identity', 'Карточка не совпадает с намерением');
            }
            const base = cardBase(card, intent.id);
            const basePrice = selectPrice(card, BASE_PRICE_TYPE_ID, BASE_PRICE_TYPE_NAME);
            const targetPrice = selectPrice(card, TARGET_PRICE_TYPE_ID, TARGET_PRICE_TYPE_NAME);
            const cache = new Map();
            await requireRuble(read, basePrice, base, cache);
            await requireRuble(read, targetPrice, base, cache);
            if (integer(basePrice.value) !== intent.base) {
                throw invalid('base', 'Базовая цена не совпадает с намерением');
            }
            if (canonical(otherPrices(card)) !== canonical(intent.others)) {
                throw invalid('prices', 'Другие типы цен не совпадают с намерением');
            }
            if (canonical(businessFields(card)) !== intent.fields || targetPrice.currency.meta.href !== intent.currency.href
                || targetPrice.priceType.meta.href !== intent.priceType.href) {
                throw invalid('fields', 'Поля карточки не совпадают с намерением');
            }
            const value = integer(targetPrice.value);
            if (value !== intent.old && value !== intent.new) {
                throw invalid('target', 'Ценник не совпадает ни со старым, ни с новым значением');
            }
            const applied = value === intent.new;
            setOutcome(journal, intent.id, applied ? 'applied' : 'not-applied');
            recount(journal);
            journal.intent = null;
            journal.status = 'interrupted';
            journal.error = null;
            if (!await saveJournal(persist, journal)) {
                return {
                    summary: 'interrupted', status: 'uncertain', resolved: false, blocked: true,
                    outcome: 'unresolved', checked: journal.checked, verified: journal.verified,
                    intent: { id: intent.id, path: intent.path }
                };
            }
            return {
                summary: 'finished', status: 'interrupted', resolved: true, blocked: false,
                outcome: applied ? 'applied' : 'not-applied',
                checked: journal.checked, verified: journal.verified, intent: null
            };
        } catch (error) {
            return unresolved(journal, persist);
        }
    }

    return Object.freeze({ plan, apply, reconcile, calculate });
}
/* module: extension/worker/reprice.js */
// One Memchat writer across all native panels. An unfinished journal survives worker restarts.
const MEMCHAT_REPRICE_JOURNAL = 'memchatRepriceJournal_v1';

const repricePreviews = new Map();
const repriceSettings = new Map();
const repricePending = new Set();
let repriceBusy = false;

function repriceOwner(sender) {
    if (trustedNativeRuntimeSender(sender)) return 'native:' + sender.url;
    if (trustedContentSender(sender) && typeof sender.documentId === 'string' && sender.documentId) {
        return `content:${sender.tab.id}:${sender.documentId}`;
    }
    return '';
}

async function repriceAccess(sender) {
    if (!repriceOwner(sender)) throw Error('Панель отключена');
    const origin = runtimeSenderOrigin(sender);
    await privateStorageReady;
    await privateStorageChain;
    const key = 'memchatPrivate_v1:' + origin;
    const bucket = (await chrome.storage.local.get(key))[key];
    const api = JSON.parse(bucket?.items?.['memchat:hackerMsApi_v1']?.value || '{}');
    if (!repriceOwner(sender) || api.bearerEnabled !== true || typeof api.token !== 'string' || !api.token.trim()
        || typeof api.referenceScope !== 'string' || !api.referenceScope) throw Error('Bearer недоступен');
    return { origin, scope: api.referenceScope, token: api.token };
}

function repriceSameAccount(left, right) {
    return left.origin === right.origin && left.scope === right.scope;
}

let salesSettingsChain = Promise.resolve();
function salesSettingsMessage(message, sender) {
    const work = salesSettingsChain.then(async () => {
        const { accountId } = message;
        const save = message.type === 'memchat:sales-settings-save';
        if (typeof accountId !== 'string' || !MEMCHAT_REPRICE_UUID.test(accountId)) return { ok: false };
        const credential = await repriceAccess(sender);
        const key = 'memchatSalesStore_v1:' + credential.origin + ':' + accountId;
        const storeId = save ? message.storeId : (await chrome.storage.local.get(key))[key];
        if (!save && storeId == null) return { ok: true, storeId: null };
        if (typeof storeId !== 'string' || !MEMCHAT_REPRICE_UUID.test(storeId)) return { ok: false };
        const current = async () => {
            const active = await repriceAccess(sender);
            return repriceSameAccount(active, credential) && active.token === credential.token;
        };
        const response = await performRequest({ id: 'sales-store-' + crypto.randomUUID(), request: {
            url: MEMCHAT_REPRICE_API + '/entity/store/' + storeId, method: 'GET', anonymous: true, credentialGuard: true,
            headers: { Authorization: 'Bearer ' + credential.token, Accept: 'application/json;charset=utf-8' },
        } }, sender, undefined, current);
        if (response.event !== 'load' || !await current()) return { ok: false };
        if (!save && response.response.status === 404) return { ok: true, storeId: null };
        if (response.response.status !== 200) return { ok: false };
        const store = JSON.parse(response.response.responseText);
        if (store.id !== storeId || store.accountId !== accountId || store.archived === true) {
            return save ? { ok: false } : { ok: true, storeId: null };
        }
        if (save) {
            await chrome.storage.local.set({ [key]: storeId });
            if ((await chrome.storage.local.get(key))[key] !== storeId) return { ok: false };
        }
        return { ok: true, storeId };
    });
    salesSettingsChain = work.catch(() => {});
    return work.catch(() => ({ ok: false }));
}

function repriceRulesKey(origin) { return 'memchatRepriceRules_v1:' + origin; }

async function repriceLoadRules(access) {
    const key = repriceRulesKey(access.origin);
    const record = (await chrome.storage.local.get(key))[key];
    if (record?.scope !== access.scope) return null;
    if (typeof record.revision !== 'string' || !record.rules) throw Error('Правила переоценки недоступны.');
    return record;
}

function repriceOrderId(raw) {
    if (typeof raw !== 'string' || raw.length > 256) return null;
    const prefix = 'https://online.moysklad.ru/app/#internalorder/edit?id=';
    const url = raw.trim();
    const id = url.slice(prefix.length);
    return url.startsWith(prefix) && MEMCHAT_REPRICE_UUID.test(id) ? id : null;
}

async function repriceLive(sender, origin) {
    if (trustedNativeRuntimeSender(sender)) return runtimeSenderOrigin(sender) === origin;
    let timer;
    try {
        const reply = await Promise.race([
            chrome.tabs.sendMessage(sender.tab.id, { type: 'memchat:reprice-current' }, { documentId: sender.documentId }),
            new Promise(resolve => { timer = setTimeout(resolve, 1000); })
        ]);
        return reply?.current === true && reply.url === sender.url && new URL(reply.url).origin === origin;
    } catch { return false; }
    finally { clearTimeout(timer); }
}

function repriceRemember(map, owner, value) {
    map.delete(owner);
    for (const [key, entry] of map) if (entry.expires < Date.now()) map.delete(key);
    if (map.size >= 32) return false;
    map.set(owner, { ...value, expires: Date.now() + 5 * 60 * 1000 });
    return true;
}

function repriceRecoveryConfig(saved) {
    if (saved.config) return saved.config;
    // V1 journals predate configurable rules. Use only the IDs captured in the
    // original journal; the legacy setup key and current defaults are not needed.
    const old = JSON.parse(saved.configKey || 'null');
    if (!old || !['orderId', 'baseTypeId', 'targetTypeId'].every(key =>
        typeof old[key] === 'string' && MEMCHAT_REPRICE_UUID.test(old[key])) || old.baseTypeId === old.targetTypeId) {
        throw Error('Журнал недоступен');
    }
    return { orderId: old.orderId, baseTypeId: old.baseTypeId, targetTypeId: old.targetTypeId,
        targetTypeName: saved.journal.intent?.priceType?.name };
}

function repriceUnfinished(record) {
    return !!record && (record.journal?.intent != null || !['verified', 'interrupted', 'failed'].includes(record.journal?.status));
}

function repriceJournalJson(value) {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

async function repriceLoadJournal() {
    await privateStorageReady;
    const record = (await chrome.storage.local.get(MEMCHAT_REPRICE_JOURNAL))[MEMCHAT_REPRICE_JOURNAL];
    if (record === undefined) return null;
    if (!record || typeof record.origin !== 'string' || typeof record.scope !== 'string' || !record.journal
        || !['writing', 'verified', 'uncertain', 'interrupted', 'failed'].includes(record.journal.status)) throw Error('Журнал недоступен');
    return record;
}

async function repriceMessage(message, sender) {
    const action = message.action;
    const refuse = (error, recovery = false) => ({ ok: false, error, recovery });
    const owner = repriceOwner(sender);
    if (!owner || !['preview', 'apply', 'recover', 'settings-load', 'settings-save'].includes(action)) {
        return refuse('Запрос переоценки отклонён.');
    }
    const settings = action.startsWith('settings-');
    const changesState = ['apply', 'recover', 'settings-save'].includes(action);
    if (repriceBusy || repricePending.has(owner)) return refuse('Другой запрос переоценки уже выполняется.');
    const orderId = action === 'preview' ? repriceOrderId(message.orderLink) : null;
    if (action === 'preview') {
        repricePreviews.delete(owner);
        if (!orderId) return refuse('Вставьте ссылку на внутренний заказ из online.moysklad.ru.');
    }
    if (changesState) repriceBusy = true;
    repricePending.add(owner);
    let enteredService = false;
    let runId = null;
    try {
        const credential = await repriceAccess(sender);
        const rulesRecord = action === 'recover' ? null : await repriceLoadRules(credential);
        const revision = rulesRecord?.revision ?? null;
        const isCurrent = async () => {
            if (!await repriceLive(sender, credential.origin)) return false;
            const current = await repriceAccess(sender);
            if (!repriceSameAccount(current, credential) || current.token !== credential.token) return false;
            const latest = action === 'recover' ? null : await repriceLoadRules(current);
            return repriceOwner(sender) === owner && (latest?.revision ?? null) === revision
                && repriceJournalJson(latest?.rules ?? null) === repriceJournalJson(rulesRecord?.rules ?? null);
        };
        const request = async (method, path, body) => {
            const url = new URL(MEMCHAT_REPRICE_API + path);
            if (url.origin !== 'https://api.moysklad.ru' || !/^\/api\/remap\/1\.2\/(?:entity|context)\//.test(url.pathname) || url.hash) throw Error('Invalid API path');
            const response = await performRequest({ id: 'reprice-' + crypto.randomUUID(), request: {
                url: url.href, method, anonymous: true, credentialGuard: true,
                headers: { Authorization: 'Bearer ' + credential.token, Accept: 'application/json;charset=utf-8', ...(body ? { 'Content-Type': 'application/json;charset=utf-8' } : {}) },
                data: body ? JSON.stringify(body) : undefined
            } }, sender, undefined, isCurrent);
            if (response.event !== 'load' || !await isCurrent()) throw Error('Соединение с МойСклад потеряно');
            const status = response.response.status;
            if (status < 200 || status >= 300) { const error = Error('МойСклад: HTTP ' + status); error.status = status; throw error; }
            return method === 'GET' ? JSON.parse(response.response.responseText) : undefined;
        };
        if (settings) {
            if (action === 'settings-load') {
                repriceSettings.delete(owner);
                const types = memchatRepricePriceTypes(await request('GET', MEMCHAT_REPRICE_PRICE_TYPES));
                if (types.size < 2) return refuse('В МойСклад нужны хотя бы два типа цен.');
                const id = crypto.randomUUID();
                if (!repriceRemember(repriceSettings, owner, { id, credential, revision, types, sourceUrl: sender.url })) {
                    return refuse('Слишком много открытых настроек. Повторите позже.');
                }
                return { ok: true, id, rules: rulesRecord?.rules || MEMCHAT_REPRICE_DEFAULTS,
                    priceTypes: Array.from(types, ([id, name]) => ({ id, name })) };
            }
            const opened = repriceSettings.get(owner);
            if (message.confirmed !== true || !opened || opened.id !== message.id || opened.expires < Date.now()
                || !repriceSameAccount(opened.credential, credential) || opened.credential.token !== credential.token
                || opened.revision !== revision || opened.sourceUrl !== sender.url) return refuse('Настройки устарели. Загрузите типы цен заново.');
            const { baseTypeId, targetTypeId } = message.rules ?? {};
            if (!opened.types.has(baseTypeId) || !opened.types.has(targetTypeId) || baseTypeId === targetTypeId) {
                return refuse('Выберите два разных типа цен из справочника.');
            }
            let formula;
            try { formula = memchatRepriceFormula(message.rules); } catch (error) { return refuse(error.message); }
            const rules = { baseTypeId, baseTypeName: opened.types.get(baseTypeId), targetTypeId,
                targetTypeName: opened.types.get(targetTypeId), ...formula };
            const key = repriceRulesKey(credential.origin);
            const expected = { scope: credential.scope, revision: crypto.randomUUID(), rules };
            if (!await isCurrent()) return refuse('Настройки устарели. Загрузите типы цен заново.');
            repriceSettings.delete(owner);
            await chrome.storage.local.set({ [key]: expected });
            if (repriceJournalJson((await chrome.storage.local.get(key))[key]) !== repriceJournalJson(expected)) {
                return refuse('Сохранение правил не подтверждено. Откройте настройки заново.');
            }
            return { ok: true, rules };
        }
        const saved = await repriceLoadJournal();
        const unfinished = repriceUnfinished(saved);
        if (unfinished && !repriceSameAccount(saved, credential)) {
            return refuse('Есть незавершённая переоценка. Для проверки нужен прежний профиль Bearer.');
        }
        if (unfinished && action !== 'recover') return refuse('Незавершённая переоценка. Сначала проверьте запись в МойСклад.', true);
        if (action === 'recover' && !unfinished) return { ok: true, status: 'none', verified: 0 };
        if (action !== 'recover' && !rulesRecord) return refuse('Выберите и сохраните типы цен в настройках переоценки.');
        const preview = action === 'apply' ? repricePreviews.get(owner) : null;
        if (action === 'apply' && (message.confirmed !== true || !preview || message.id !== preview.id || preview.expires < Date.now()
            || !repriceSameAccount(preview.credential, credential) || preview.credential.token !== credential.token
            || preview.revision !== revision || preview.sourceUrl !== sender.url
            || repriceJournalJson(preview.rules) !== repriceJournalJson(rulesRecord.rules))) {
            return refuse('Предпросмотр устарел или не подтверждён. Загрузите его снова.');
        }
        const config = action === 'recover' ? repriceRecoveryConfig(saved) : { ...rulesRecord.rules, orderId: orderId || preview.orderId };
        const read = path => request('GET', path);
        runId = action === 'recover' ? saved.run : crypto.randomUUID();
        let durableIntent = null;
        const persist = async journal => {
            const expected = { origin: credential.origin, scope: credential.scope, config, run: runId, journal };
            const encoded = repriceJournalJson(expected);
            if (encoded.length > 1024 * 1024) throw Error('Журнал слишком большой');
            await chrome.storage.local.set({ [MEMCHAT_REPRICE_JOURNAL]: JSON.parse(encoded) });
            const committed = (await chrome.storage.local.get(MEMCHAT_REPRICE_JOURNAL))[MEMCHAT_REPRICE_JOURNAL];
            if (repriceJournalJson(committed) !== encoded) throw Error('Журнал не подтверждён');
            durableIntent = journal.intent ? { path: journal.intent.path, value: journal.intent.new } : null;
            return committed.journal;
        };
        const service = createMemchatRepriceService(config);
        if (action === 'preview') {
            const data = await service.plan(read);
            if (data.entries.length + data.skipped.length > 500) return refuse('В заказе больше 500 карточек. Переоценка не запущена.');
            if (!await isCurrent() || repriceBusy) return refuse('План устарел. Обновите предпросмотр.');
            const id = crypto.randomUUID();
            if (!repriceRemember(repricePreviews, owner, { id, data, credential, orderId, revision, rules: rulesRecord.rules, sourceUrl: sender.url })) {
                return refuse('Слишком много активных предпросмотров. Повторите через несколько минут.');
            }
            return { ok: true, id, orderName: data.orderName, baseName: config.baseTypeName, targetName: config.targetTypeName,
                entries: data.entries.map(({ id, name, base, old, new: next }) => ({ id, name, base, old, next })), skipped: data.skipped };
        }
        if (!await isCurrent()) return refuse('Документ или настройки изменились. Повторите проверку.', unfinished);
        if (action === 'recover') {
            const outcome = await service.reconcile(saved.journal, { read, persist });
            const latest = await repriceLoadJournal();
            return { ok: true, status: latest?.journal.status || outcome?.status, verified: latest?.journal.verified || 0,
                recovery: repriceUnfinished(latest) };
        }
        repricePreviews.delete(owner);
        const changes = new Map(preview.data.entries.filter(entry => entry.new !== entry.old)
            .map(entry => ['/entity/product/' + entry.id, entry.new]));
        if (!changes.size) return refuse('В предпросмотре нет изменений.');
        const write = (path, body) => {
            const line = body?.salePrices?.[0];
            if (!/^\/entity\/product\/[a-f0-9-]{36}$/i.test(path) || !changes.has(path)
                || durableIntent?.path !== path || durableIntent.value !== line?.value
                || Object.keys(body || {}).length !== 1 || !Array.isArray(body.salePrices) || body.salePrices.length !== 1
                || Object.keys(line || {}).length !== 3 || line.value !== changes.get(path)
                || !Number.isSafeInteger(line.value) || line.value <= 0
                || line.priceType?.meta?.href !== 'https://api.moysklad.ru/api/remap/1.2/context/companysettings/pricetype/' + config.targetTypeId
                || !/^https:\/\/api\.moysklad\.ru\/api\/remap\/1\.2\/entity\/currency\/[a-f0-9-]{36}$/i.test(line.currency?.meta?.href)) throw Error('Недопустимая запись ценника');
            changes.delete(path); // No second PUT even if its first response is ambiguous.
            durableIntent = null;
            return request('PUT', path, body);
        };
        enteredService = true;
        const journal = await service.apply(preview.data, { read, write, persist });
        const stored = await repriceLoadJournal();
        const recovery = repriceUnfinished(stored);
        const verified = journal.verified;
        const error = recovery ? 'Запуск не завершён. Проверьте незавершённую запись в МойСклад.'
            : journal.error === 'stale-preview' ? 'План изменился. Загрузите новый предпросмотр.'
                : verified ? `Переоценка остановлена. Сверено до остановки: ${verified}. Загрузите свежий предпросмотр.`
                    : 'Переоценка не завершена. Проверьте данные и доступ МойСклад.';
        return { ok: journal.status === 'verified', status: journal.status, verified: journal.verified,
            checked: journal.checked, changed: journal.changed, recovery,
            ...(journal.status === 'verified' ? {} : { error }) };
    } catch (error) {
        if (settings) return refuse(Number.isInteger(error?.status) ? 'МойСклад: HTTP ' + error.status + '. Проверьте доступ Bearer.'
            : 'Не удалось загрузить или сохранить правила. Проверьте доступ Bearer и откройте настройки заново.');
        const saved = await repriceLoadJournal().catch(() => null);
        const unresolved = repriceUnfinished(saved);
        const partial = enteredService && saved?.run === runId && saved.journal.verified > 0;
        const status = error?.status;
        return { ...refuse(unresolved ? 'Запуск не завершён. Перед повтором проверьте журнал: часть цен могла измениться.'
            : partial ? 'Переоценка выполнена частично. Загрузите свежий предпросмотр.'
                : error?.code === 'pricetype-context' ? 'Тип цены изменился. Откройте и сохраните настройки переоценки заново.'
                : Number.isInteger(status) ? 'МойСклад: HTTP ' + status + '. Проверьте доступ и план.'
                : enteredService ? 'План устарел или не подтверждён. Загрузите новый предпросмотр.'
                    : 'Не удалось проверить заказ, Bearer или журнал переоценки.', unresolved || enteredService),
            ...(unresolved || partial ? { verified: saved?.journal?.verified || 0 } : {}) };
    } finally {
        repricePending.delete(owner);
        if (changesState) repriceBusy = false;
    }
}
/* module: extension/worker.js */
'use strict';

// The panel is a verified SIDE_PANEL document; it has no tab and no subframe.
function debugPanelSender(sender) {
    return sender?.id === chrome.runtime.id && !sender.tab
        && (sender.frameId === undefined || sender.frameId === 0)
        && nativeDocumentUrl(sender.url, 'panel', 'sidebar');
}
function debugWorldFor(sender, panel) {
    if (panel) return 'panel';
    if (trustedContentSender(sender)) return 'content';
    if (trustedNativeRuntimeSender(sender)) return 'runtime';
    return 'worker';
}
async function debugMessage(message, sender, panel) {
    if (message.type === 'memchat:debug-flag') {
        if (typeof message.enabled !== 'boolean') return { ok: false, error: 'Недопустимый журнал расширения' };
        // memchatDebugSetEnabled returns whether the write verified, not the value.
        // Read the persisted flag back so turning the log OFF is also confirmed.
        const verified = await memchatDebugSetEnabled(message.enabled);
        const enabled = await memchatDebugEnabled();
        return verified && enabled === message.enabled
            ? { ok: true, enabled }
            : { ok: false, error: 'Флаг журнала не подтверждён' };
    }
    if (message.type === 'memchat:debug-read') {
        if (message.limit !== undefined && (!Number.isInteger(message.limit) || message.limit < 1
            || message.limit > MEMCHAT_DEBUG_LOG_LIMIT)) return { ok: false, error: 'Недопустимый журнал расширения' };
        return memchatDebugRead({ limit: message.limit });
    }
    if (message.type === 'memchat:debug-clear') return memchatDebugClear();
    // The world is derived from the authenticated sender, never trusted from the
    // payload: a content world cannot claim to be the panel or the worker.
    if (!MEMCHAT_DEBUG_LEVELS.includes(message.level)
        || typeof message.scope !== 'string' || !/^[a-z0-9:-]{1,64}$/.test(message.scope)
        || typeof message.event !== 'string' || message.event.length < 1 || message.event.length > 200
        || (message.world !== undefined && !MEMCHAT_DEBUG_WORLDS.includes(message.world))) {
        return { ok: false, error: 'Недопустимый журнал расширения' };
    }
    await memchatDebugRecord({ level: message.level, scope: message.scope, event: message.event, detail: message.detail },
        debugWorldFor(sender, panel));
    return { ok: true };
}

// Website injectors hydrate settings and API-produced data over separate
// channels. A setting may only be hydrated through the settings channel.
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'memchat-settings-subscribe') return;
    if (!trustedContentSender(port.sender)) { port.disconnect(); return; }
    const tabId = port.sender.tab.id;
    let closed = false;
    const unregister = () => {
        const existing = privateStorageSubscribers.get(tabId);
        if (existing?.sender === port.sender) privateStorageSubscribers.delete(tabId);
    };
    port.onDisconnect.addListener(() => { closed = true; unregister(); });
    privateStorageSubscribe(port.sender).then(snapshot => {
        if (closed) { unregister(); return; }
        try { port.postMessage(snapshot); } catch { port.disconnect(); }
    }, () => { try { port.disconnect(); } catch { /* Already disconnected. */ } });
});
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'memchat-api-subscribe') return;
    if (!trustedContentSender(port.sender)) { port.disconnect(); return; }
    const key = port.sender.tab.id + ':api';
    let closed = false;
    const unregister = () => {
        const existing = privateStorageSubscribers.get(key);
        if (existing?.sender === port.sender) privateStorageSubscribers.delete(key);
    };
    port.onDisconnect.addListener(() => { closed = true; unregister(); });
    privateStorageSubscribeApi(port.sender).then(snapshot => {
        if (closed) { unregister(); return; }
        try { port.postMessage(snapshot); } catch { port.disconnect(); }
    }, () => { try { port.disconnect(); } catch { /* Already disconnected. */ } });
});
function extensionHandleMessage(message, sender, sendResponse) {
    if (message?.type === 'memchat:chat-event') return sidebarHistoryMessage(message, sender, sendResponse);
    if (['memchat:reprice', 'memchat:sales-settings-get', 'memchat:sales-settings-save'].includes(message?.type)) {
        if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender))) {
            sendResponse({ ok: false, error: 'Запрос переоценки отклонён.' });
            return false;
        }
        const operation = message.type === 'memchat:reprice' ? repriceMessage(message, sender) : salesSettingsMessage(message, sender);
        operation.then(sendResponse,
            () => sendResponse({ ok: false, error: 'Переоценка недоступна.', recovery: true }));
        return true;
    }
    if (['memchat:debug-log', 'memchat:debug-read', 'memchat:debug-clear', 'memchat:debug-flag'].includes(message?.type)) {
        const panel = debugPanelSender(sender);
        // The verbose-log switch lives in the settings window, which is rendered by
        // our own content script (or the native runtime), not by the panel document.
        // A page cannot forge any of these senders: sender.id must be our extension.
        const trusted = panel || trustedContentSender(sender) || trustedNativeRuntimeSender(sender);
        if (!trusted) {
            sendResponse({ ok: false, error: 'Запрос расширения отклонён' });
            return false;
        }
        debugMessage(message, sender, panel).then(sendResponse,
            () => sendResponse({ ok: false, error: 'Журнал расширения недоступен' }));
        return true;
    }
    if (['memchat:native-draft-read', 'memchat:native-draft-write'].includes(message?.type)) {
        if (!trustedNativeRuntimeSender(sender)) { sendResponse({ ok: false, error: 'Запрос расширения отклонён' }); return false; }
        nativeDraftMessage(message, sender).then(sendResponse, () => sendResponse({ ok: false, error: 'Черновик не подтверждён. Не закрывайте панель.' }));
        return true;
    }
    if (message?.type === 'memchat:orders-test-sound') {
        if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender))) { sendResponse({ ok: false, error: 'Запрос расширения отклонён' }); return false; }
        orderPlayAudio().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false, error: 'Звук расширения недоступен' }));
        return true;
    }
    if (['memchat:storage-init', 'memchat:storage-write', 'memchat:storage-restore', 'memchat:storage-prune', 'memchat:settings-set'].includes(message?.type)) {
        if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender))) { sendResponse({ ok: false, error: 'Запрос хранилища отклонён' }); return false; }
        privateStorageMessage(message, sender).then(sendResponse,
            () => sendResponse({ ok: false, error: 'Данные не подтверждены хранилищем. Не закрывайте и не перезагружайте вкладку.' }));
        return true;
    }
    if (['memchat:orders-configure', 'memchat:orders-poll', 'memchat:orders-stop'].includes(message?.type)) {
        if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender))) { sendResponse({ ok: false, error: 'Запрос расширения отклонён' }); return false; }
        const work = async () => {
            await orderReady;
            if (trustedNativeRuntimeSender(sender) && message.type !== 'memchat:orders-stop'
                && !await privateStorageCredentialCurrent(sender, 'Bearer ' + message.token)) return { ok: false, error: 'Учётные данные изменены. Подтвердите ключ.' };
            if (message.type === 'memchat:orders-configure') {
                const result = await orderMutate(() => configureOrders(message, sender));
                const native = nativeRuntimeIdentities.get(sender);
                if (native && result.ok) { native.orderToken = message.token; native.orderRevision = result.revision; }
                return result;
            }
            if (message.type === 'memchat:orders-stop') return orderMutate(async () => {
                if (!orderConfig || message.token !== orderConfig.token) return { ok: false, error: 'Bearer не совпадает с фоновым опросом' };
                orderController?.abort();
                orderConfig.settings.enabled = false;
                await chrome.storage.session.set({ [ORDER_SESSION_KEY]: { config: orderConfig, revision: ++orderRevision, subscribers: [...orderSubscribers] } });
                await orderSetAlarm();
                return orderPublicConfig();
            });
            await orderConfigChain;
            if (!orderConfig || message.token !== orderConfig.token) return { ok: false, error: 'Bearer не совпадает с фоновым опросом' };
            return pollOrders();
        };
        work().then(sendResponse, () => sendResponse({ ok: false, error: 'Не удалось настроить фоновый опрос' }));
        return true;
    }
    if (message?.type === 'memchat:panel-csrf') {
        if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender)) || (message.force !== undefined && typeof message.force !== 'boolean')) {
            sendResponse({ ok: false, error: 'Запрос расширения отклонён' });
            return false;
        }
        getPanelSession(message.force === true).then(sendResponse,
            () => sendResponse({ ok: false, error: 'Panel: фоновая сессия недоступна.' }));
        return true;
    }
    if (!['memchat:http', 'memchat:abort'].includes(message?.type)) return false;
    if (!(trustedContentSender(sender) || trustedNativeRuntimeSender(sender)) || typeof message.id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(message.id)) {
        sendResponse({ event: 'error', error: 'Запрос расширения отклонён' });
        return false;
    }
    if (message.type === 'memchat:abort') {
        const entry = pendingRequests.get(requestKey(sender, message.id));
        if (entry) { entry.event = 'abort'; entry.controller.abort(); }
        sendResponse({ ok: true });
        return false;
    }
    performRequest(message, sender).then(result => {
        if (result.event === 'load' && [401, 403, 419].includes(result.response?.status)
            && new URL(message.request.url).origin === 'https://panel.hatiko.ru') {
            const sentToken = new Headers(message.request.headers || {}).get('x-csrf-token');
            if (sentToken && sentToken === panelSession?.token) {
                panelSession = null;
                result.panelAuthLost = true;
                memchatDebugRecord({ level: 'error', scope: 'panel', event: 'auth-lost',
                    detail: { status: result.response?.status } }, 'worker');
            }
        }
        sendResponse(result);
    }, () => sendResponse({ event: 'error', error: 'Недопустимый запрос расширения' }));
    return true;
}
chrome.runtime.onMessage.addListener(extensionHandleMessage);

// Register toolbar/context-menu listeners synchronously on every worker wake.
importScripts('controls.js');
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoid29ya2VyLmpzIiwic291cmNlcyI6WyJleHRlbnNpb24vc3RvcmFnZS1zY2hlbWEuanMiLCJleHRlbnNpb24vc3RvcmFnZS13b3JrZXIuanMiLCJleHRlbnNpb24vd29ya2VyL2RlYnVnLWxvZy5qcyIsImV4dGVuc2lvbi93b3JrZXIvbmV0d29yay5qcyIsImV4dGVuc2lvbi93b3JrZXIvcGFuZWwtc2Vzc2lvbi5qcyIsImV4dGVuc2lvbi93b3JrZXIvb3JkZXItYWxlcnRzLmpzIiwiZXh0ZW5zaW9uL3dvcmtlci9vcmRlcnMuanMiLCJleHRlbnNpb24vbmF0aXZlLXJ1bnRpbWUtd29ya2VyLmpzIiwiZXh0ZW5zaW9uL2hpc3Rvcnktd29ya2VyLmpzIiwiZXh0ZW5zaW9uL3NpZGViYXItd29ya2VyLmpzIiwic3JjL2ZlYXR1cmVzL3JlcHJpY2Uvc2VydmljZS5qcyIsImV4dGVuc2lvbi93b3JrZXIvcmVwcmljZS5qcyIsImV4dGVuc2lvbi93b3JrZXIuanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8gQnVuZGxlZCBpbnRvIHdvcmtlciBhbmQgaXNvbGF0ZWQgY29udGVudDsgbmV2ZXIgZXhwb3NlZCBpbiB0aGUgcGFnZSB3b3JsZC5cbmNvbnN0IE1FTUNIQVRfU1RPUkFHRV9LRVlTID0gbmV3IFNldChbXG4gICAgJ2RlYnVnJywgJ2NhbGNSdWxlc192MicsICdzY2hlZHVsZVJlcGxhY2VtZW50c192MScsICdzY2hlZHVsZUNhY2hlRW5hYmxlZF92MScsXG4gICAgJ3NjaGVkdWxlQ2FjaGVfdjFfdG9kYXknLCAnc2NoZWR1bGVDYWNoZV92MV90b21vcnJvdycsICdzZWxlY3RlZEFjdGlvbl92MScsXG4gICAgJ3Nob3dIYXRpa29MaW5rc192MScsICdoYXRpa29TZWFyY2hNb2RlX3YxJywgJ3JldHJ5QmVoYXZpb3JfdjEnLCAnaGlkZGVuRmllbGRzX3YxJyxcbiAgICAnbXNRdWlja1BhbmVsX3YxJywgJ2Zsb2F0V2luZG93UG9zX3YxJywgJ2NoYXRIaXN0b3J5X3YxJywgJ2NsZWFyVGV4dERlbGF5X3YxJyxcbiAgICAnY2xlYXJUZXh0RW5hYmxlZCcsICdoYWNrZXJEZWZhdWx0Q2hhbm5lbF92MScsICdoYWNrZXJRdWlja0J1dHRvbnNfdjEnLFxuICAgICdtc01hZ2ljQ29uZmlnX3YxJywgJ21zRmllbGRzU3BvaWxlck9wZW5fdjEnLCAnbXNSZWZlcmVuY2VDYWNoZV92MScsXG4gICAgJ2hhY2tlck1zQXBpX3YxJywgJ2hhY2tlclN0YXRlc192MScsICdoYWNrZXJPcmRlck5vdGlmaWVyX3YxJyxcbiAgICAnaGFja2VyTm90aWZpZXJPcmdhbml6YXRpb25zX3YxJywgJ2hhY2tlck5vdGlmaWVyU2Vlbl92MScsXG4gICAgJ2hhY2tlckludGVybmFsT3JkZXJDaGVja192MScsICdoYWNrZXJJbnRlcm5hbE9yZGVyV2FyZWhvdXNlc192MSdcbl0ubWFwKGtleSA9PiAnbWVtY2hhdDonICsga2V5KS5jb25jYXQoWydjYWxjUnVsZXNfdjInLCAnc2NoZWR1bGVSZXBsYWNlbWVudHNfdjEnXSkpO1xuLy8gRGF0YSBwcm9kdWNlZCBieSBQYW5lbC9NUyByZWFkcy4gVGhlc2UgdmFsdWVzIGFyZSBub3Qgb3BlcmF0b3Igc2V0dGluZ3MgYW5kXG4vLyBmb2xsb3cgdGhlaXIgQVBJIGNoYW5uZWw7IGV2ZXJ5dGhpbmcgZWxzZSBpbiB0aGUgc2NoZW1hIGlzIHVzZXItb3duZWQgc3RhdGUuXG5jb25zdCBBUElfV1JJVEVfS0VZUyA9IG5ldyBTZXQoW1xuICAgICdtZW1jaGF0Om1zUmVmZXJlbmNlQ2FjaGVfdjEnLCAnbWVtY2hhdDpoYWNrZXJTdGF0ZXNfdjEnLCAnbWVtY2hhdDpoYWNrZXJOb3RpZmllclNlZW5fdjEnLFxuICAgICdtZW1jaGF0OmhhY2tlck5vdGlmaWVyT3JnYW5pemF0aW9uc192MSdcbl0pO1xuY29uc3QgTUVNQ0hBVF9SRVRJUkVEX1NUT1JBR0VfS0VZUyA9IG5ldyBTZXQoWydtZW1jaGF0OnBhbmVsQ3NyZl92MScsICdjbGVhclRleHRFbmFibGVkJ10pO1xuZnVuY3Rpb24gZXh0ZW5zaW9uU2FuaXRpemVTdG9yZWRWYWx1ZShrZXksIHZhbHVlKSB7XG4gICAgaWYgKGtleSA9PT0gJ21lbWNoYXQ6Y2hhdEhpc3RvcnlfdjEnKSB7XG4gICAgICAgIHRyeSB7IGNvbnN0IGhpc3RvcnkgPSBKU09OLnBhcnNlKHZhbHVlKTtcbiAgICAgICAgICAgIGlmIChoaXN0b3J5ICYmIHR5cGVvZiBoaXN0b3J5ID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShoaXN0b3J5KSkge1xuICAgICAgICAgICAgICAgIGRlbGV0ZSBoaXN0b3J5LmNoZWNrSGF0aWtvQm9udXNlcztcbiAgICAgICAgICAgICAgICByZXR1cm4gSlNPTi5zdHJpbmdpZnkoaGlzdG9yeSk7XG4gICAgICAgICAgICB9XG4gICAgICAgIH0gY2F0Y2ggeyAvKiBQcmVzZXJ2ZSBtYWxmb3JtZWQgZXhpc3RpbmcgZGF0YSwgbm90IGEgZmFicmljYXRlZCByZXBsYWNlbWVudC4gKi8gfVxuICAgIH1cbiAgICByZXR1cm4gdmFsdWU7XG59XG4iLCIvLyBQcml2YXRlIHN0b3JhZ2UgaXMgb3JpZ2luLXNjb3BlZCB0byBwcmVzZXJ2ZSBleGlzdGluZyBzaXRlL2FjY291bnQgc2VwYXJhdGlvbi5cbi8vIENocm9tZSBvd25zIHBlcnNpc3RlbmNlOyBwYWdlIGxvY2FsU3RvcmFnZSBpcyB1c2VkIG9ubHkgZm9yIG9uZS10aW1lIG1pZ3JhdGlvbi5cbmNvbnN0IHByaXZhdGVTdG9yYWdlUmVhZHkgPSAoYXN5bmMgKCkgPT4ge1xuICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldEFjY2Vzc0xldmVsKHsgYWNjZXNzTGV2ZWw6ICdUUlVTVEVEX0NPTlRFWFRTJyB9KTtcbn0pKCk7XG4vLyBIYW5kbGUgaW5pdGlhbGl6YXRpb24gcmVqZWN0aW9uIGltbWVkaWF0ZWx5LCB3aGlsZSByZXRhaW5pbmcgZmFpbC1jbG9zZWQgYXdhaXRzLlxucHJpdmF0ZVN0b3JhZ2VSZWFkeS5jYXRjaCgoKSA9PiB7fSk7XG5sZXQgcHJpdmF0ZVN0b3JhZ2VDaGFpbiA9IFByb21pc2UucmVzb2x2ZSgpO1xuY29uc3QgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycyA9IG5ldyBNYXAoKTtcbmZ1bmN0aW9uIHByaXZhdGVTdG9yYWdlU25hcHNob3QoYnVja2V0KSB7XG4gICAgcmV0dXJuIEpTT04uc3RyaW5naWZ5KFtidWNrZXQudmVyc2lvbiwgT2JqZWN0LmtleXMoYnVja2V0Lml0ZW1zKS5zb3J0KCkubWFwKGtleSA9PlxuICAgICAgICBba2V5LCBidWNrZXQuaXRlbXNba2V5XS5yZXZpc2lvbiwgYnVja2V0Lml0ZW1zW2tleV0udmFsdWVdKSxcbiAgICBPYmplY3Qua2V5cyhidWNrZXQubGVnYWN5QmFja3VwIHx8IHt9KS5zb3J0KCkubWFwKGtleSA9PiBba2V5LCBidWNrZXQubGVnYWN5QmFja3VwW2tleV1dKSxcbiAgICAoYnVja2V0LnJlY292ZXJpZXMgfHwgW10pLm1hcChlbnRyeSA9PiBbZW50cnkuaWQsIGVudHJ5LmtleSwgZW50cnkudmFsdWUsIGVudHJ5LmRvY3VtZW50LCBlbnRyeS5yZXZpc2lvbl0pLFxuICAgIGJ1Y2tldC5yZWNvdmVyeVNlcXVlbmNlIHx8IDAsIGJ1Y2tldC5yZWNvdmVyeUZlbmNlcyB8fCBbXV0pO1xufVxuLy8gUHJpdmF0ZSB2YXJpYW50cyBhcHBlbmQgbm9ybWFsbHk7IG9ubHkgZXhwbGljaXQgY29uZmlybWVkIHBydW5lIGRlbGV0ZXMgb25lLlxuLy8gTm8gYXV0b21hdGljIGV2aWN0aW9uOiBleGhhdXN0aW9uIGZhaWxzIGNsb3NlZCxcbi8vIGFuZCBjb250ZW50IG11c3QgZXhwbGljaXRseSB3YXJuIHRoYXQgdGhlIG5ld2VzdCBlZGl0IGlzIE5PVCB5ZXQgZHVyYWJsZS5cbmZ1bmN0aW9uIHByaXZhdGVTdG9yYWdlUmVjb3ZlcihidWNrZXQsIGtleSwgdmFsdWUsIHJldmlzaW9uLCBkb2N1bWVudCkge1xuICAgIGJ1Y2tldC5yZWNvdmVyaWVzIHx8PSBbXTtcbiAgICBjb25zdCBleGlzdGluZyA9IGJ1Y2tldC5yZWNvdmVyaWVzLmZpbmQoZW50cnkgPT4gZW50cnkua2V5ID09PSBrZXkgJiYgZW50cnkudmFsdWUgPT09IHZhbHVlXG4gICAgICAgICYmIGVudHJ5LmRvY3VtZW50ID09PSBkb2N1bWVudCAmJiBlbnRyeS5yZXZpc2lvbiA9PT0gcmV2aXNpb24pO1xuICAgIGlmIChleGlzdGluZykgcmV0dXJuO1xuICAgIGlmIChidWNrZXQucmVjb3Zlcmllcy5sZW5ndGggPj0gMTI4KSB7XG4gICAgICAgIG1lbWNoYXREZWJ1Z1JlY29yZCh7IGxldmVsOiAnZXJyb3InLCBzY29wZTogJ3N0b3JhZ2UnLCBldmVudDogJ2NhcGFjaXR5JywgZGV0YWlsOiB7IGtleSB9IH0sICd3b3JrZXInKTtcbiAgICAgICAgdGhyb3cgRXJyb3IoJ1JlY292ZXJ5IGNhcGFjaXR5IGV4aGF1c3RlZCcpO1xuICAgIH1cbiAgICBjb25zdCBpZCA9IE1hdGgubWF4KGJ1Y2tldC5yZWNvdmVyeVNlcXVlbmNlIHx8IDAsIC4uLmJ1Y2tldC5yZWNvdmVyaWVzLm1hcChlbnRyeSA9PiBlbnRyeS5pZCkpICsgMTtcbiAgICBpZiAoIU51bWJlci5pc1NhZmVJbnRlZ2VyKGlkKSkge1xuICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzdG9yYWdlJywgZXZlbnQ6ICdjYXBhY2l0eScsIGRldGFpbDogeyBrZXkgfSB9LCAnd29ya2VyJyk7XG4gICAgICAgIHRocm93IEVycm9yKCdSZWNvdmVyeSBJRCBleGhhdXN0ZWQnKTtcbiAgICB9XG4gICAgYnVja2V0LnJlY292ZXJ5U2VxdWVuY2UgPSBpZDtcbiAgICBidWNrZXQucmVjb3Zlcmllcy5wdXNoKHsgaWQsIGtleSwgdmFsdWUsIHJldmlzaW9uLCBkb2N1bWVudCB9KTtcbiAgICBpZiAoSlNPTi5zdHJpbmdpZnkoYnVja2V0LnJlY292ZXJpZXMpLmxlbmd0aCA+IDUgKiAxMDI0ICogMTAyNCkge1xuICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzdG9yYWdlJywgZXZlbnQ6ICdjYXBhY2l0eScsIGRldGFpbDogeyBrZXkgfSB9LCAnd29ya2VyJyk7XG4gICAgICAgIHRocm93IEVycm9yKCdSZWNvdmVyeSBjYXBhY2l0eSBleGhhdXN0ZWQnKTtcbiAgICB9XG59XG5mdW5jdGlvbiBwcml2YXRlU3RvcmFnZVJlY292ZXJ5TGlzdChidWNrZXQpIHtcbiAgICAvLyBOZXZlciBzZW5kIHJlY292ZXJ5IHZhbHVlcyAoZXNwZWNpYWxseSBjcmVkZW50aWFscy9oaXN0b3J5KSBpbnRvIGEgdmlldy5cbiAgICByZXR1cm4gKGJ1Y2tldC5yZWNvdmVyaWVzIHx8IFtdKS5tYXAoKHsgaWQsIGtleSwgdmFsdWUsIHJldmlzaW9uIH0pID0+ICh7IGlkLCBrZXksIGRlbGV0ZWQ6IHZhbHVlID09PSBudWxsLCByZXZpc2lvbiB9KSk7XG59XG5hc3luYyBmdW5jdGlvbiBwcml2YXRlU3RvcmFnZUNvbW1pdChzdG9yYWdlS2V5LCBidWNrZXQpIHtcbiAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5zZXQoeyBbc3RvcmFnZUtleV06IGJ1Y2tldCB9KTtcbiAgICBjb25zdCBjb21taXR0ZWQgPSAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KHN0b3JhZ2VLZXkpKVtzdG9yYWdlS2V5XTtcbiAgICBpZiAoIWNvbW1pdHRlZCB8fCBwcml2YXRlU3RvcmFnZVNuYXBzaG90KGNvbW1pdHRlZCkgIT09IHByaXZhdGVTdG9yYWdlU25hcHNob3QoYnVja2V0KSkge1xuICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzdG9yYWdlJywgZXZlbnQ6ICd2ZXJpZmljYXRpb24nLCBkZXRhaWw6IHt9IH0sICd3b3JrZXInKTtcbiAgICAgICAgdGhyb3cgRXJyb3IoJ1N0b3JhZ2UgdmVyaWZpY2F0aW9uIGZhaWxlZCcpO1xuICAgIH1cbiAgICByZXR1cm4gY29tbWl0dGVkO1xufVxuYXN5bmMgZnVuY3Rpb24gcHJpdmF0ZVN0b3JhZ2VDcmVkZW50aWFsQ3VycmVudChzZW5kZXIsIGF1dGhvcml6YXRpb24pIHtcbiAgICBhd2FpdCBwcml2YXRlU3RvcmFnZVJlYWR5O1xuICAgIGF3YWl0IHByaXZhdGVTdG9yYWdlQ2hhaW47XG4gICAgY29uc3Qga2V5ID0gJ21lbWNoYXRQcml2YXRlX3YxOicgKyBydW50aW1lU2VuZGVyT3JpZ2luKHNlbmRlcik7XG4gICAgY29uc3Qgc2F2ZWQgPSAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KGtleSkpW2tleV07XG4gICAgY29uc3QgYXBpID0gSlNPTi5wYXJzZShzYXZlZD8uaXRlbXNbJ21lbWNoYXQ6aGFja2VyTXNBcGlfdjEnXT8udmFsdWUgfHwgJ3t9Jyk7XG4gICAgcmV0dXJuIGFwaS5iZWFyZXJFbmFibGVkID09PSB0cnVlICYmIHR5cGVvZiBhcGkudG9rZW4gPT09ICdzdHJpbmcnICYmIGF1dGhvcml6YXRpb24gPT09ICdCZWFyZXIgJyArIGFwaS50b2tlbjtcbn1cbmZ1bmN0aW9uIHByaXZhdGVTdG9yYWdlTm90aWZ5KG9yaWdpbiwgc2VuZGVyLCBrZXksIGl0ZW0pIHtcbiAgICBmb3IgKGNvbnN0IFt0YWJJZCwgc3Vic2NyaWJlcl0gb2YgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycykge1xuICAgICAgICBpZiAodGFiSWQgPT09IChzZW5kZXIudGFiPy5pZCA/PyAnbmF0aXZlOicgKyBzZW5kZXIudXJsKSB8fCBzdWJzY3JpYmVyLm9yaWdpbiAhPT0gb3JpZ2luKSBjb250aW51ZTtcbiAgICAgICAgaWYgKFN0cmluZyh0YWJJZCkuZW5kc1dpdGgoJzphcGknKSAhPT0gQVBJX1dSSVRFX0tFWVMuaGFzKGtleSkpIGNvbnRpbnVlO1xuICAgICAgICBpZiAodHlwZW9mIHRhYklkID09PSAnc3RyaW5nJykge1xuICAgICAgICAgICAgdHJ5IHsgbmF0aXZlUnVudGltZU5vdGlmeShzdWJzY3JpYmVyLnNlbmRlciwgeyB0eXBlOiAnbWVtY2hhdDpzdG9yYWdlLWNoYW5nZWQnLCBrZXksIGl0ZW0gfSk7IH1cbiAgICAgICAgICAgIGNhdGNoIHsgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycy5kZWxldGUodGFiSWQpOyB9XG4gICAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBvcHRpb25zID0gc3Vic2NyaWJlci5kb2N1bWVudElkID8geyBkb2N1bWVudElkOiBzdWJzY3JpYmVyLmRvY3VtZW50SWQgfSA6IHsgZnJhbWVJZDogMCB9O1xuICAgICAgICBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgeyB0eXBlOiAnbWVtY2hhdDpzdG9yYWdlLWNoYW5nZWQnLCBrZXksIGl0ZW0gfSwgb3B0aW9ucykuY2F0Y2goKCkgPT4ge1xuICAgICAgICAgICAgaWYgKHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlcnMuZ2V0KHRhYklkKSA9PT0gc3Vic2NyaWJlcikgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycy5kZWxldGUodGFiSWQpO1xuICAgICAgICB9KTtcbiAgICB9XG59XG5mdW5jdGlvbiBwcml2YXRlU3RvcmFnZVN1YnNjcmliZShzZW5kZXIpIHtcbiAgICBjb25zdCBvcGVyYXRpb24gPSBwcml2YXRlU3RvcmFnZUNoYWluLnRoZW4oYXN5bmMgKCkgPT4ge1xuICAgICAgICBpZiAoIXRydXN0ZWRDb250ZW50U2VuZGVyKHNlbmRlcikpIHRocm93IEVycm9yKCdVbnRydXN0ZWQgc3Vic2NyaWJlcicpO1xuICAgICAgICBhd2FpdCBwcml2YXRlU3RvcmFnZVJlYWR5O1xuICAgICAgICBjb25zdCBvcmlnaW4gPSBydW50aW1lU2VuZGVyT3JpZ2luKHNlbmRlcik7XG4gICAgICAgIGNvbnN0IHNhdmVkID0gKGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLmdldCgnbWVtY2hhdFByaXZhdGVfdjE6JyArIG9yaWdpbikpWydtZW1jaGF0UHJpdmF0ZV92MTonICsgb3JpZ2luXTtcbiAgICAgICAgaWYgKHNhdmVkICYmIChzYXZlZC52ZXJzaW9uICE9PSAxIHx8ICFzYXZlZC5pdGVtcyB8fCB0eXBlb2Ygc2F2ZWQuaXRlbXMgIT09ICdvYmplY3QnKSkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgc2NoZW1hJyk7XG4gICAgICAgIGNvbnN0IGtleXMgPSBbJ21lbWNoYXQ6Y2xlYXJUZXh0RW5hYmxlZCcsICdtZW1jaGF0OmNsZWFyVGV4dERlbGF5X3YxJ107XG4gICAgICAgIGNvbnN0IGl0ZW1zID0gT2JqZWN0LmZyb21FbnRyaWVzKGtleXMubWFwKGtleSA9PiBba2V5LCBzYXZlZD8uaXRlbXNba2V5XSB8fCB7IHZhbHVlOiBudWxsLCByZXZpc2lvbjogMCB9XSkpO1xuICAgICAgICBwcml2YXRlU3RvcmFnZVN1YnNjcmliZXJzLnNldChzZW5kZXIudGFiLmlkLCB7IG9yaWdpbiwgZG9jdW1lbnRJZDogc2VuZGVyLmRvY3VtZW50SWQsIHNlbmRlciB9KTtcbiAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIGl0ZW1zIH07XG4gICAgfSk7XG4gICAgcHJpdmF0ZVN0b3JhZ2VDaGFpbiA9IG9wZXJhdGlvbi5jYXRjaCgoKSA9PiB7fSk7XG4gICAgcmV0dXJuIG9wZXJhdGlvbjtcbn1cbmZ1bmN0aW9uIHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlQXBpKHNlbmRlcikge1xuICAgIGNvbnN0IG9wZXJhdGlvbiA9IHByaXZhdGVTdG9yYWdlQ2hhaW4udGhlbihhc3luYyAoKSA9PiB7XG4gICAgICAgIGlmICghdHJ1c3RlZENvbnRlbnRTZW5kZXIoc2VuZGVyKSkgdGhyb3cgRXJyb3IoJ1VudHJ1c3RlZCBzdWJzY3JpYmVyJyk7XG4gICAgICAgIGF3YWl0IHByaXZhdGVTdG9yYWdlUmVhZHk7XG4gICAgICAgIGNvbnN0IG9yaWdpbiA9IHJ1bnRpbWVTZW5kZXJPcmlnaW4oc2VuZGVyKTtcbiAgICAgICAgY29uc3Qgc2F2ZWQgPSAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KCdtZW1jaGF0UHJpdmF0ZV92MTonICsgb3JpZ2luKSlbJ21lbWNoYXRQcml2YXRlX3YxOicgKyBvcmlnaW5dO1xuICAgICAgICBpZiAoc2F2ZWQgJiYgKHNhdmVkLnZlcnNpb24gIT09IDEgfHwgIXNhdmVkLml0ZW1zIHx8IHR5cGVvZiBzYXZlZC5pdGVtcyAhPT0gJ29iamVjdCcpKSB0aHJvdyBFcnJvcignSW52YWxpZCBzY2hlbWEnKTtcbiAgICAgICAgY29uc3QgaXRlbXMgPSBPYmplY3QuZnJvbUVudHJpZXMoWy4uLkFQSV9XUklURV9LRVlTXS5tYXAoa2V5ID0+IFtrZXksIHNhdmVkPy5pdGVtc1trZXldIHx8IHsgdmFsdWU6IG51bGwsIHJldmlzaW9uOiAwIH1dKSk7XG4gICAgICAgIHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlcnMuc2V0KHNlbmRlci50YWIuaWQgKyAnOmFwaScsIHsgb3JpZ2luLCBkb2N1bWVudElkOiBzZW5kZXIuZG9jdW1lbnRJZCwgc2VuZGVyIH0pO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgaXRlbXMgfTtcbiAgICB9KTtcbiAgICBwcml2YXRlU3RvcmFnZUNoYWluID0gb3BlcmF0aW9uLmNhdGNoKCgpID0+IHt9KTtcbiAgICByZXR1cm4gb3BlcmF0aW9uO1xufVxuZnVuY3Rpb24gcHJpdmF0ZVN0b3JhZ2VNZXNzYWdlKG1lc3NhZ2UsIHNlbmRlcikge1xuICAgIGNvbnN0IG9wZXJhdGlvbiA9IHByaXZhdGVTdG9yYWdlQ2hhaW4udGhlbihhc3luYyAoKSA9PiB7XG4gICAgICAgIGF3YWl0IHByaXZhdGVTdG9yYWdlUmVhZHk7XG4gICAgICAgIGNvbnN0IG9yaWdpbiA9IHJ1bnRpbWVTZW5kZXJPcmlnaW4oc2VuZGVyKTtcbiAgICAgICAgY29uc3Qgc3RvcmFnZUtleSA9ICdtZW1jaGF0UHJpdmF0ZV92MTonICsgb3JpZ2luO1xuICAgICAgICBjb25zdCBzYXZlZCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoc3RvcmFnZUtleSkpW3N0b3JhZ2VLZXldO1xuICAgICAgICBjb25zdCBidWNrZXQgPSBzYXZlZCB8fCB7IHZlcnNpb246IDEsIGl0ZW1zOiB7fSwgbGVnYWN5QmFja3VwOiB7fSB9O1xuICAgICAgICBpZiAoYnVja2V0LnZlcnNpb24gIT09IDEgfHwgIWJ1Y2tldC5pdGVtcyB8fCB0eXBlb2YgYnVja2V0Lml0ZW1zICE9PSAnb2JqZWN0JykgdGhyb3cgRXJyb3IoJ0ludmFsaWQgc2NoZW1hJyk7XG4gICAgICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnN0b3JhZ2UtaW5pdCcpIHtcbiAgICAgICAgICAgIGNvbnN0IGxlZ2FjeSA9IG1lc3NhZ2UubGVnYWN5O1xuICAgICAgICAgICAgaWYgKHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikgJiYgT2JqZWN0LmtleXMobGVnYWN5IHx8IHt9KS5sZW5ndGgpIHRocm93IEVycm9yKCdOYXRpdmUgcnVudGltZSBjYW5ub3QgbWlncmF0ZSBwYWdlIGRhdGEnKTtcbiAgICAgICAgICAgIGlmICghbGVnYWN5IHx8IHR5cGVvZiBsZWdhY3kgIT09ICdvYmplY3QnIHx8IEFycmF5LmlzQXJyYXkobGVnYWN5KSkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgbGVnYWN5IHNuYXBzaG90Jyk7XG4gICAgICAgICAgICBjb25zdCBjbGVhbnVwID0gW107XG4gICAgICAgICAgICBmb3IgKGNvbnN0IFtrZXksIHJhd10gb2YgT2JqZWN0LmVudHJpZXMobGVnYWN5KSkge1xuICAgICAgICAgICAgICAgIGlmICh0eXBlb2YgcmF3ICE9PSAnc3RyaW5nJyB8fCByYXcubGVuZ3RoID4gNSAqIDEwMjQgKiAxMDI0KSB0aHJvdyBFcnJvcignSW52YWxpZCB2YWx1ZScpO1xuICAgICAgICAgICAgICAgIGlmIChrZXkgPT09ICdjbGVhclRleHRFbmFibGVkJyAmJiBbJ3RydWUnLCAnZmFsc2UnXS5pbmNsdWRlcyhyYXcpKSB7XG4gICAgICAgICAgICAgICAgICAgIGlmICghT2JqZWN0Lmhhc093bihidWNrZXQuaXRlbXMsICdtZW1jaGF0OmNsZWFyVGV4dEVuYWJsZWQnKSkge1xuICAgICAgICAgICAgICAgICAgICAgICAgY29uc3QgdmFsdWUgPSBbJ3RydWUnLCAnZmFsc2UnXS5pbmNsdWRlcyhsZWdhY3lbJ21lbWNoYXQ6Y2xlYXJUZXh0RW5hYmxlZCddKSA/IGxlZ2FjeVsnbWVtY2hhdDpjbGVhclRleHRFbmFibGVkJ10gOiByYXc7XG4gICAgICAgICAgICAgICAgICAgICAgICBidWNrZXQuaXRlbXNbJ21lbWNoYXQ6Y2xlYXJUZXh0RW5hYmxlZCddID0geyB2YWx1ZSwgcmV2aXNpb246IDEgfTtcbiAgICAgICAgICAgICAgICAgICAgfSBlbHNlIGlmIChidWNrZXQuaXRlbXNbJ21lbWNoYXQ6Y2xlYXJUZXh0RW5hYmxlZCddLnZhbHVlICE9PSByYXcpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGJ1Y2tldC5sZWdhY3lCYWNrdXAgfHw9IHt9O1xuICAgICAgICAgICAgICAgICAgICAgICAgYnVja2V0LmxlZ2FjeUJhY2t1cC5jbGVhclRleHRFbmFibGVkID0gcmF3O1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGlmIChNRU1DSEFUX1JFVElSRURfU1RPUkFHRV9LRVlTLmhhcyhrZXkpKSB7IGNsZWFudXAucHVzaChrZXkpOyBjb250aW51ZTsgfVxuICAgICAgICAgICAgICAgIGlmICghTUVNQ0hBVF9TVE9SQUdFX0tFWVMuaGFzKGtleSkpIGNvbnRpbnVlO1xuICAgICAgICAgICAgICAgIGNvbnN0IHZhbHVlID0gZXh0ZW5zaW9uU2FuaXRpemVTdG9yZWRWYWx1ZShrZXksIHJhdyk7XG4gICAgICAgICAgICAgICAgaWYgKCFzYXZlZCkgYnVja2V0Lml0ZW1zW2tleV0gPSB7IHZhbHVlLCByZXZpc2lvbjogMSB9O1xuICAgICAgICAgICAgICAgIGVsc2UgaWYgKGJ1Y2tldC5pdGVtc1trZXldPy52YWx1ZSAhPT0gdmFsdWUpIHtcbiAgICAgICAgICAgICAgICAgICAgLy8gQW4gb2xkZXIgdXNlcnNjcmlwdCBtYXkgcmVjcmVhdGUgb2xkIGtleXMuIFByZXNlcnZlIHRoYXQgY29weVxuICAgICAgICAgICAgICAgICAgICAvLyBwcml2YXRlbHksIGJ1dCBuZXZlciByb2xsIGJhY2sgdGhlIGNhbm9uaWNhbCBleHRlbnNpb24gc3RhdGUuXG4gICAgICAgICAgICAgICAgICAgIGJ1Y2tldC5sZWdhY3lCYWNrdXAgfHw9IHt9O1xuICAgICAgICAgICAgICAgICAgICBidWNrZXQubGVnYWN5QmFja3VwW2tleV0gPSB2YWx1ZTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY2xlYW51cC5wdXNoKGtleSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICAvLyBBY2tub3dsZWRnZSBvbmx5IGFmdGVyIENocm9tZSBjb21taXRzIGFuZCBhIHJlYWQtYmFjayB2ZXJpZmllcyBpdC5cbiAgICAgICAgICAgIGNvbnN0IGNvbW1pdHRlZCA9IGF3YWl0IHByaXZhdGVTdG9yYWdlQ29tbWl0KHN0b3JhZ2VLZXksIGJ1Y2tldCk7XG4gICAgICAgICAgICBwcml2YXRlU3RvcmFnZVN1YnNjcmliZXJzLnNldChzZW5kZXIudGFiPy5pZCA/PyAnbmF0aXZlOicgKyBzZW5kZXIudXJsLCB7IG9yaWdpbiwgZG9jdW1lbnRJZDogc2VuZGVyLmRvY3VtZW50SWQsIHNlbmRlciB9KTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBpdGVtczogY29tbWl0dGVkLml0ZW1zLCBjbGVhbnVwLCByZWNvdmVyaWVzOiBwcml2YXRlU3RvcmFnZVJlY292ZXJ5TGlzdChjb21taXR0ZWQpIH07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6c2V0dGluZ3Mtc2V0Jykge1xuICAgICAgICAgICAgLy8gT25seSBhIGNhcGFiaWxpdHktYm91bmQgc2lkZWJhciBydW50aW1lIG1heSBpc3N1ZSB0aGVzZSBjb21tYW5kcy5cbiAgICAgICAgICAgIC8vIFRoZSBwYWdlIGNvbnRlbnQgd29ybGQgaXMgYSBjb25zdW1lciwgbmV2ZXIgdGhlIHN0YXRlIG93bmVyLlxuICAgICAgICAgICAgaWYgKCF0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSB0aHJvdyBFcnJvcignVW50cnVzdGVkIHNldHRpbmdzIHdyaXRlcicpO1xuICAgICAgICAgICAgY29uc3QgeyBrZXksIHZhbHVlLCBzZXF1ZW5jZSB9ID0gbWVzc2FnZTtcbiAgICAgICAgICAgIGNvbnN0IHZhbGlkID0ga2V5ID09PSAnbWVtY2hhdDpjbGVhclRleHRFbmFibGVkJyA/IFsndHJ1ZScsICdmYWxzZSddLmluY2x1ZGVzKHZhbHVlKVxuICAgICAgICAgICAgICAgIDoga2V5ID09PSAnbWVtY2hhdDpjbGVhclRleHREZWxheV92MScgJiYgdHlwZW9mIHZhbHVlID09PSAnc3RyaW5nJ1xuICAgICAgICAgICAgICAgICAgICAmJiAvXig/OlsxLTldXFxkezAsMn18MVxcZHszfXwyMDAwKSQvLnRlc3QodmFsdWUpO1xuICAgICAgICAgICAgaWYgKCF2YWxpZCB8fCAhTnVtYmVyLmlzU2FmZUludGVnZXIoc2VxdWVuY2UpIHx8IHNlcXVlbmNlIDwgMSkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgc2V0dGluZ3MgY29tbWFuZCcpO1xuICAgICAgICAgICAgY29uc3Qgc2Vzc2lvbiA9IG5hdGl2ZVJ1bnRpbWVJZGVudGl0aWVzLmdldChzZW5kZXIpO1xuICAgICAgICAgICAgaWYgKCFzZXNzaW9uIHx8IHNlc3Npb24uY2xvc2VkIHx8IG1lc3NhZ2UuZXBvY2ggIT09IHNlc3Npb24uc2V0dGluZ3NFcG9jaCkgdGhyb3cgRXJyb3IoJ1N0YWxlIHNldHRpbmdzIHNlc3Npb24nKTtcbiAgICAgICAgICAgIGNvbnN0IGxhc3QgPSBzZXNzaW9uLnNldHRpbmdzTGFzdDtcbiAgICAgICAgICAgIGlmIChsYXN0ICYmIHNlcXVlbmNlIDw9IGxhc3Quc2VxdWVuY2UpIHtcbiAgICAgICAgICAgICAgICBpZiAoc2VxdWVuY2UgIT09IGxhc3Quc2VxdWVuY2UgfHwga2V5ICE9PSBsYXN0LmtleSB8fCB2YWx1ZSAhPT0gbGFzdC52YWx1ZSkgdGhyb3cgRXJyb3IoJ1N0YWxlIHNldHRpbmdzIGNvbW1hbmQnKTtcbiAgICAgICAgICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwga2V5LCBpdGVtOiBidWNrZXQuaXRlbXNba2V5XSB8fCB7IHZhbHVlOiBudWxsLCByZXZpc2lvbjogMCB9LCByZXBsYXk6IHRydWUgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IHByZXZpb3VzID0gYnVja2V0Lml0ZW1zW2tleV0gfHwgeyB2YWx1ZTogbnVsbCwgcmV2aXNpb246IDAgfTtcbiAgICAgICAgICAgIGlmICghTnVtYmVyLmlzU2FmZUludGVnZXIocHJldmlvdXMucmV2aXNpb24pIHx8IHByZXZpb3VzLnJldmlzaW9uID49IE51bWJlci5NQVhfU0FGRV9JTlRFR0VSKSB0aHJvdyBFcnJvcignSW52YWxpZCBzZXR0aW5ncyByZXZpc2lvbicpO1xuICAgICAgICAgICAgY29uc3QgaXRlbSA9IHByZXZpb3VzLnZhbHVlID09PSB2YWx1ZSA/IHByZXZpb3VzIDogeyB2YWx1ZSwgcmV2aXNpb246IHByZXZpb3VzLnJldmlzaW9uICsgMSB9O1xuICAgICAgICAgICAgYnVja2V0Lml0ZW1zW2tleV0gPSBpdGVtO1xuICAgICAgICAgICAgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VDb21taXQoc3RvcmFnZUtleSwgYnVja2V0KTtcbiAgICAgICAgICAgIC8vIEEgd29ya2VyIHdha2UgZGVzdHJveXMgdGhpcyBzZXNzaW9uIGNhcGFiaWxpdHkuIE9sZCBjb21tYW5kcyBjYW5ub3RcbiAgICAgICAgICAgIC8vIHJlcGxheSBpbnRvIHRoZSBuZXcgc2Vzc2lvbjogaXQgbXVzdCBoeWRyYXRlIGJlZm9yZSBpc3N1aW5nIGFub3RoZXIuXG4gICAgICAgICAgICBzZXNzaW9uLnNldHRpbmdzTGFzdCA9IHsgc2VxdWVuY2UsIGtleSwgdmFsdWUgfTtcbiAgICAgICAgICAgIGlmIChpdGVtICE9PSBwcmV2aW91cykgcHJpdmF0ZVN0b3JhZ2VOb3RpZnkob3JpZ2luLCBzZW5kZXIsIGtleSwgaXRlbSk7XG4gICAgICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwga2V5LCBpdGVtIH07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6c3RvcmFnZS1wcnVuZScpIHtcbiAgICAgICAgICAgIC8vIEV4cGxpY2l0IGlycmV2ZXJzaWJsZSBkZWxldGlvbiBvZiBPTkUgaW1tdXRhYmxlIElELCBuZXZlciBhIGJ1bGsgY2xlYXIuXG4gICAgICAgICAgICAvLyBLZWVwIGl0cyBkb2N1bWVudCBmZW5jZSBhZnRlciBkZWxldGlvbiwgYW5kIG5ldmVyIHJlY3ljbGUgSURzIChzdGFsZSBVSS9hY2sgcmV0cmllcykuXG4gICAgICAgICAgICBjb25zdCBzZXF1ZW5jZSA9IE1hdGgubWF4KGJ1Y2tldC5yZWNvdmVyeVNlcXVlbmNlIHx8IDAsIC4uLihidWNrZXQucmVjb3ZlcmllcyB8fCBbXSkubWFwKGVudHJ5ID0+IGVudHJ5LmlkKSk7XG4gICAgICAgICAgICBpZiAobWVzc2FnZS5jb25maXJtZWQgIT09IHRydWUgfHwgIU51bWJlci5pc1NhZmVJbnRlZ2VyKG1lc3NhZ2UuaWQpIHx8IG1lc3NhZ2UuaWQgPCAxIHx8IG1lc3NhZ2UuaWQgPiBzZXF1ZW5jZSkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgcHJ1bmUnKTtcbiAgICAgICAgICAgIGNvbnN0IGVudHJ5ID0gYnVja2V0LnJlY292ZXJpZXM/LmZpbmQoaXRlbSA9PiBpdGVtLmlkID09PSBtZXNzYWdlLmlkKTtcbiAgICAgICAgICAgIGJ1Y2tldC5yZWNvdmVyeVNlcXVlbmNlID0gc2VxdWVuY2U7XG4gICAgICAgICAgICBpZiAoZW50cnkpIHtcbiAgICAgICAgICAgICAgICBpZiAoZW50cnkuZG9jdW1lbnQpIHtcbiAgICAgICAgICAgICAgICAgICAgYnVja2V0LnJlY292ZXJ5RmVuY2VzIHx8PSBbXTtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFidWNrZXQucmVjb3ZlcnlGZW5jZXMuc29tZSgoW2tleSwgZG9jdW1lbnRdKSA9PiBrZXkgPT09IGVudHJ5LmtleSAmJiBkb2N1bWVudCA9PT0gZW50cnkuZG9jdW1lbnQpKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBidWNrZXQucmVjb3ZlcnlGZW5jZXMucHVzaChbZW50cnkua2V5LCBlbnRyeS5kb2N1bWVudF0pO1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGJ1Y2tldC5yZWNvdmVyaWVzID0gYnVja2V0LnJlY292ZXJpZXMuZmlsdGVyKGl0ZW0gPT4gaXRlbS5pZCAhPT0gbWVzc2FnZS5pZCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBjb21taXR0ZWQgPSBhd2FpdCBwcml2YXRlU3RvcmFnZUNvbW1pdChzdG9yYWdlS2V5LCBidWNrZXQpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIHJlY292ZXJpZXM6IHByaXZhdGVTdG9yYWdlUmVjb3ZlcnlMaXN0KGNvbW1pdHRlZCkgfTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoWydtZW1jaGF0OnN0b3JhZ2Utd3JpdGUnLCAnbWVtY2hhdDpzdG9yYWdlLXJlc3RvcmUnXS5pbmNsdWRlcyhtZXNzYWdlLnR5cGUpKSB7XG4gICAgICAgICAgICBjb25zdCByZXN0b3JpbmcgPSBtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnN0b3JhZ2UtcmVzdG9yZSc7XG4gICAgICAgICAgICBjb25zdCByZWNvdmVyeSA9IHJlc3RvcmluZyAmJiBOdW1iZXIuaXNTYWZlSW50ZWdlcihtZXNzYWdlLmlkKVxuICAgICAgICAgICAgICAgICYmIGJ1Y2tldC5yZWNvdmVyaWVzPy5maW5kKGVudHJ5ID0+IGVudHJ5LmlkID09PSBtZXNzYWdlLmlkKTtcbiAgICAgICAgICAgIGlmIChyZXN0b3JpbmcgJiYgIXJlY292ZXJ5KSB0aHJvdyBFcnJvcignSW52YWxpZCByZWNvdmVyeScpO1xuICAgICAgICAgICAgY29uc3Qga2V5ID0gcmVzdG9yaW5nID8gcmVjb3Zlcnkua2V5IDogbWVzc2FnZS5rZXksIHJldmlzaW9uID0gbWVzc2FnZS5yZXZpc2lvbjtcbiAgICAgICAgICAgIGlmIChbJ21lbWNoYXQ6Y2xlYXJUZXh0RW5hYmxlZCcsICdtZW1jaGF0OmNsZWFyVGV4dERlbGF5X3YxJ10uaW5jbHVkZXMoa2V5KVxuICAgICAgICAgICAgICAgICYmICghcmVzdG9yaW5nIHx8ICF0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSkgdGhyb3cgRXJyb3IoJ1dvcmtlci1vd25lZCBzZXR0aW5nIHJlcXVpcmVzIGEgc2lkZWJhciBjb21tYW5kJyk7XG4gICAgICAgICAgICBjb25zdCByYXcgPSByZXN0b3JpbmcgPyByZWNvdmVyeS52YWx1ZSA6IG1lc3NhZ2UudmFsdWU7XG4gICAgICAgICAgICBpZiAoIU1FTUNIQVRfU1RPUkFHRV9LRVlTLmhhcyhrZXkpIHx8ICFOdW1iZXIuaXNTYWZlSW50ZWdlcihyZXZpc2lvbikgfHwgcmV2aXNpb24gPCAwXG4gICAgICAgICAgICAgICAgfHwgcmV2aXNpb24gPj0gTnVtYmVyLk1BWF9TQUZFX0lOVEVHRVJcbiAgICAgICAgICAgICAgICB8fCAocmF3ICE9PSBudWxsICYmICh0eXBlb2YgcmF3ICE9PSAnc3RyaW5nJyB8fCByYXcubGVuZ3RoID4gNSAqIDEwMjQgKiAxMDI0KSkpIHRocm93IEVycm9yKCdJbnZhbGlkIHdyaXRlJyk7XG4gICAgICAgICAgICBjb25zdCBwcmV2aW91cyA9IGJ1Y2tldC5pdGVtc1trZXldIHx8IHsgdmFsdWU6IG51bGwsIHJldmlzaW9uOiAwIH07XG4gICAgICAgICAgICBjb25zdCB2YWx1ZSA9IHJhdyA9PT0gbnVsbCA/IG51bGwgOiBleHRlbnNpb25TYW5pdGl6ZVN0b3JlZFZhbHVlKGtleSwgcmF3KTtcbiAgICAgICAgICAgIGNvbnN0IGRvY3VtZW50ID0gc2VuZGVyLmRvY3VtZW50SWQgfHwgKHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikgPyAnbmF0aXZlOicgKyBzZW5kZXIudXJsIDogJ3RhYjonICsgc2VuZGVyLnRhYi5pZCk7XG4gICAgICAgICAgICAvLyBQZXJzaXN0IHRoZSBkb2N1bWVudCBmZW5jZSB3aXRoIHRoZSBmaXJzdCBjb25mbGljdC4gQWxyZWFkeSBzZW50XG4gICAgICAgICAgICAvLyBvcHRpbWlzdGljIHdyaXRlcyBjYW5ub3QgYWNjaWRlbnRhbGx5IG92ZXJ3cml0ZSB0aGUgd2lubmVyIGxhdGVyLFxuICAgICAgICAgICAgLy8gaW5jbHVkaW5nIGFmdGVyIHdvcmtlciBzdXNwZW5zaW9uLiBSZWxvYWQgY3JlYXRlcyBhIG5ldyBkb2N1bWVudC5cbiAgICAgICAgICAgIGNvbnN0IGJsb2NrZWQgPSAhcmVzdG9yaW5nICYmIChidWNrZXQucmVjb3Zlcmllcz8uc29tZShlbnRyeSA9PiBlbnRyeS5rZXkgPT09IGtleSAmJiBlbnRyeS5kb2N1bWVudCA9PT0gZG9jdW1lbnQpXG4gICAgICAgICAgICAgICAgfHwgYnVja2V0LnJlY292ZXJ5RmVuY2VzPy5zb21lKChbZmVuY2VkS2V5LCBmZW5jZWREb2N1bWVudF0pID0+IGZlbmNlZEtleSA9PT0ga2V5ICYmIGZlbmNlZERvY3VtZW50ID09PSBkb2N1bWVudCkpO1xuICAgICAgICAgICAgLy8gQSBjb25jdXJyZW50IHdyaXRlciBtYXkgaGF2ZSBjb21taXR0ZWQgdGhlIGlkZW50aWNhbCBkZXNpcmVkIHZhbHVlLlxuICAgICAgICAgICAgLy8gT25seSBhY2NlcHQgdGhlIGltbWVkaWF0ZWx5IHByZWNlZGluZyByZXZpc2lvbiBzbyBvcHRpbWlzdGljIHF1ZXVlZFxuICAgICAgICAgICAgLy8gd3JpdGVzIGNvbnRpbnVlIGZyb20gdGhlIHJldmlzaW9uIHRoZSBjb250ZW50IGFkYXB0ZXIgcHJlZGljdGVkLlxuICAgICAgICAgICAgaWYgKCFibG9ja2VkICYmICFyZXN0b3JpbmcgJiYgcHJldmlvdXMucmV2aXNpb24gPT09IHJldmlzaW9uICsgMSAmJiBwcmV2aW91cy52YWx1ZSA9PT0gdmFsdWUpIHJldHVybiB7IG9rOiB0cnVlLCBpdGVtOiBwcmV2aW91cyB9O1xuICAgICAgICAgICAgaWYgKGJsb2NrZWQgfHwgcHJldmlvdXMucmV2aXNpb24gIT09IHJldmlzaW9uIHx8IG1lc3NhZ2UucHJldmlvdXNWYWx1ZSAhPT0gcHJldmlvdXMudmFsdWUpIHtcbiAgICAgICAgICAgICAgICBpZiAoIXJlc3RvcmluZykge1xuICAgICAgICAgICAgICAgICAgICBwcml2YXRlU3RvcmFnZVJlY292ZXIoYnVja2V0LCBrZXksIHZhbHVlLCByZXZpc2lvbiwgZG9jdW1lbnQpO1xuICAgICAgICAgICAgICAgICAgICBhd2FpdCBwcml2YXRlU3RvcmFnZUNvbW1pdChzdG9yYWdlS2V5LCBidWNrZXQpO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzdG9yYWdlJywgZXZlbnQ6ICdjb25mbGljdCcsIGRldGFpbDogeyBrZXkgfSB9LCAnd29ya2VyJyk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBjb25mbGljdDogdHJ1ZSwgcmVjb3ZlcmVkOiB0cnVlLCBrZXksIGl0ZW06IHByZXZpb3VzLFxuICAgICAgICAgICAgICAgICAgICByZWNvdmVyaWVzOiBwcml2YXRlU3RvcmFnZVJlY292ZXJ5TGlzdChidWNrZXQpIH07XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAocmVzdG9yaW5nICYmIHByZXZpb3VzLnZhbHVlICE9PSB2YWx1ZSkgcHJpdmF0ZVN0b3JhZ2VSZWNvdmVyKGJ1Y2tldCwga2V5LCBwcmV2aW91cy52YWx1ZSwgcHJldmlvdXMucmV2aXNpb24sIG51bGwpO1xuICAgICAgICAgICAgY29uc3QgaXRlbSA9IHsgdmFsdWUsIHJldmlzaW9uOiByZXZpc2lvbiArIDEgfTtcbiAgICAgICAgICAgIGJ1Y2tldC5pdGVtc1trZXldID0gaXRlbTtcbiAgICAgICAgICAgIGF3YWl0IHByaXZhdGVTdG9yYWdlQ29tbWl0KHN0b3JhZ2VLZXksIGJ1Y2tldCk7XG4gICAgICAgICAgICBwcml2YXRlU3RvcmFnZU5vdGlmeShvcmlnaW4sIHNlbmRlciwga2V5LCBpdGVtKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBrZXksIGl0ZW0sIC4uLihyZXN0b3JpbmcgPyB7IHJlY292ZXJpZXM6IHByaXZhdGVTdG9yYWdlUmVjb3ZlcnlMaXN0KGJ1Y2tldCkgfSA6IHt9KSB9O1xuICAgICAgICB9XG4gICAgICAgIHRocm93IEVycm9yKCdJbnZhbGlkIG9wZXJhdGlvbicpO1xuICAgIH0pO1xuICAgIHByaXZhdGVTdG9yYWdlQ2hhaW4gPSBvcGVyYXRpb24uY2F0Y2goKCkgPT4ge30pO1xuICAgIC8vIEFueSByZWplY3RlZCB3cml0ZSBpcyByZWZ1c2VkIGJlZm9yZSBpdCBiZWNvbWVzIGR1cmFibGU7IGtlZXAgdGhlIGtleSBvbmx5LFxuICAgIC8vIG5ldmVyIHRoZSB2YWx1ZSBvciB0aGUgZXJyb3IgdGV4dC5cbiAgICBvcGVyYXRpb24uY2F0Y2goKCkgPT4ge1xuICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzdG9yYWdlJywgZXZlbnQ6ICdyZWplY3RlZCcsXG4gICAgICAgICAgICBkZXRhaWw6IHsga2V5OiB0eXBlb2YgbWVzc2FnZS5rZXkgPT09ICdzdHJpbmcnID8gbWVzc2FnZS5rZXkuc2xpY2UoMCwgMTI4KSA6IG51bGwgfSB9LCAnd29ya2VyJyk7XG4gICAgfSk7XG4gICAgcmV0dXJuIG9wZXJhdGlvbjtcbn1cbiIsIi8vIEV4dGVuc2lvbi13aWRlIHJpbmcgYnVmZmVyIHNoYXJlZCBieSB0aGUgd29ya2VyLCB0aGUgbmF0aXZlIHBhbmVsIGFuZCB0aGVcbi8vIGNvbnRlbnQgd29ybGQuIEl0IGxpdmVzIGluIGNocm9tZS5zdG9yYWdlLnNlc3Npb24gc28gd29ya2VyIHN1c3BlbnNpb24gZG9lc1xuLy8gbm90IGxvc2UgdGhlIHRyYWlsIHdoaWxlIHRoZSBicm93c2VyIHN0YXlzIG9wZW4uIE5ldmVyIHByZWZlciBsb2NhbCBzdG9yYWdlOlxuLy8gdGhlIGxvZyBpcyBkaWFnbm9zdGljIGRhdGEsIG5vdCBkdXJhYmxlIHN0YXRlLCBhbmQgbWF5IGJlIGV4cG9ydGVkIGJ5IGEgdXNlci5cbmNvbnN0IE1FTUNIQVRfREVCVUdfTE9HX0tFWSA9ICdtZW1jaGF0RGVidWdMb2dfdjEnO1xuY29uc3QgTUVNQ0hBVF9ERUJVR19GTEFHX0tFWSA9ICdtZW1jaGF0RGVidWdFbmFibGVkX3YxJztcbmNvbnN0IE1FTUNIQVRfREVCVUdfTE9HX0xJTUlUID0gNTAwO1xuY29uc3QgTUVNQ0hBVF9ERUJVR19MT0dfTUFYX0FHRV9NUyA9IDcgKiAyNCAqIDYwICogNjAgKiAxMDAwO1xuY29uc3QgTUVNQ0hBVF9ERUJVR19MRVZFTFMgPSBPYmplY3QuZnJlZXplKFsnZGVidWcnLCAnaW5mbycsICd3YXJuJywgJ2Vycm9yJ10pO1xuY29uc3QgTUVNQ0hBVF9ERUJVR19XT1JMRFMgPSBPYmplY3QuZnJlZXplKFsncGFuZWwnLCAnY29udGVudCcsICdydW50aW1lJywgJ3dvcmtlciddKTtcbmNvbnN0IE1FTUNIQVRfREVCVUdfU0VDUkVUX0tFWSA9IC90b2tlbnxwYXNzd29yZHxhdXRob3JpemF0aW9ufGNvb2tpZXxzZWNyZXR8Y3JlZGVudGlhbHxjc3JmfGFwaWtleXxhcGlfa2V5fHNlc3Npb258YmVhcmVyfHNpZ25hdHVyZXxwcml2YXRlL2k7XG4vLyBRdWVyeSBzdHJpbmdzIGNhcnJ5IGJlYXJlci1saWtlIHZhbHVlcyAoP3Rva2VuPSwgP2FjY2Vzc190b2tlbj0sIHNpZ25lZCBVUkxzKVxuLy8gYW5kIHRoZSBwYXRoIGNhbiBlbWJlZCBhIHNlc3Npb24gaWQ7IGtlZXAgb25seSBvcmlnaW4rcGF0aG5hbWUgZm9yIGRpYWdub3N0aWNzLlxuZnVuY3Rpb24gbWVtY2hhdERlYnVnU2FmZVVybChyYXcpIHtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCB1cmwgPSBuZXcgVVJMKFN0cmluZyhyYXcpKTtcbiAgICAgICAgaWYgKHVybC5wcm90b2NvbCAhPT0gJ2h0dHBzOicgJiYgdXJsLnByb3RvY29sICE9PSAnaHR0cDonKSByZXR1cm4gJ1tVUkxdJztcbiAgICAgICAgcmV0dXJuIHVybC5vcmlnaW4gKyB1cmwucGF0aG5hbWU7XG4gICAgfSBjYXRjaCB7IHJldHVybiAnW1VSTF0nOyB9XG59XG5cbmZ1bmN0aW9uIG1lbWNoYXREZWJ1Z1Nhbml0aXplKHZhbHVlLCBrZXkgPSAnJywgZGVwdGggPSAwKSB7XG4gICAgaWYgKE1FTUNIQVRfREVCVUdfU0VDUkVUX0tFWS50ZXN0KGtleSkpIHJldHVybiAnW1JFREFDVEVEXSc7XG4gICAgaWYgKHZhbHVlID09IG51bGwgfHwgdHlwZW9mIHZhbHVlID09PSAnYm9vbGVhbicgfHwgdHlwZW9mIHZhbHVlID09PSAnbnVtYmVyJykgcmV0dXJuIHZhbHVlO1xuICAgIGlmIChkZXB0aCA+PSA1KSByZXR1cm4gJ1tNQVhfREVQVEhdJztcbiAgICBpZiAodmFsdWUgaW5zdGFuY2VvZiBFcnJvcikgcmV0dXJuIHtcbiAgICAgICAgbmFtZTogdmFsdWUubmFtZSxcbiAgICAgICAgbWVzc2FnZTogbWVtY2hhdERlYnVnU2FuaXRpemUoU3RyaW5nKHZhbHVlLm1lc3NhZ2UgfHwgJycpLCAnbWVzc2FnZScsIGRlcHRoICsgMSksXG4gICAgICAgIHN0YWNrOiBtZW1jaGF0RGVidWdTYW5pdGl6ZShTdHJpbmcodmFsdWUuc3RhY2sgfHwgJycpLCAnc3RhY2snLCBkZXB0aCArIDEpXG4gICAgfTtcbiAgICBpZiAodHlwZW9mIHZhbHVlID09PSAnc3RyaW5nJykge1xuICAgICAgICByZXR1cm4gdmFsdWVcbiAgICAgICAgICAgIC5yZXBsYWNlKC9CZWFyZXJcXHMrW15cXHNcIiddKy9naSwgJ0JlYXJlciBbUkVEQUNURURdJylcbiAgICAgICAgICAgIC5yZXBsYWNlKC9cXGIoPzpleUpbXFx3LV17MTAsfVxcLltcXHctXXsxMCx9XFwuW1xcdy1dezUsfSlcXGIvZywgJ1tKV1RdJylcbiAgICAgICAgICAgIC5yZXBsYWNlKC9cXGJbMC05YS1mXXszMix9XFxiL2dpLCAnW0hFWF0nKVxuICAgICAgICAgICAgLnJlcGxhY2UoLyg/PCFbXFxkK10pKD86XFwrPzd8OClbXFxzKCkuLV0qXFxkezN9W1xccygpLi1dKlxcZHszfVtcXHMoKS4tXSpcXGR7Mn1bXFxzKCkuLV0qXFxkezJ9XFxiL2csICdbUEhPTkVdJylcbiAgICAgICAgICAgIC5zbGljZSgwLCAzMDAwKTtcbiAgICB9XG4gICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUpKSByZXR1cm4gdmFsdWUuc2xpY2UoMCwgNDApLm1hcChpdGVtID0+IG1lbWNoYXREZWJ1Z1Nhbml0aXplKGl0ZW0sIGtleSwgZGVwdGggKyAxKSk7XG4gICAgaWYgKHR5cGVvZiB2YWx1ZSA9PT0gJ29iamVjdCcpIHtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0ge307XG4gICAgICAgIE9iamVjdC5rZXlzKHZhbHVlKS5zbGljZSgwLCA1MCkuZm9yRWFjaChjaGlsZEtleSA9PiB7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIHJlc3VsdFtjaGlsZEtleV0gPSAvXih1cmx8aHJlZnxvcmlnaW58cmVmZXJyZXIpJC9pLnRlc3QoY2hpbGRLZXkpICYmIHR5cGVvZiB2YWx1ZVtjaGlsZEtleV0gPT09ICdzdHJpbmcnXG4gICAgICAgICAgICAgICAgICAgID8gbWVtY2hhdERlYnVnU2FmZVVybCh2YWx1ZVtjaGlsZEtleV0pXG4gICAgICAgICAgICAgICAgICAgIDogbWVtY2hhdERlYnVnU2FuaXRpemUodmFsdWVbY2hpbGRLZXldLCBjaGlsZEtleSwgZGVwdGggKyAxKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNhdGNoIHsgcmVzdWx0W2NoaWxkS2V5XSA9ICdbVU5SRUFEQUJMRV0nOyB9XG4gICAgICAgIH0pO1xuICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgIH1cbiAgICByZXR1cm4gU3RyaW5nKHZhbHVlKS5zbGljZSgwLCAzMDAwKTtcbn1cblxuLy8gSW4tbWVtb3J5IG1pcnJvciBvZiB0aGUgc2Vzc2lvbiBidWZmZXIuIEFsbCBtdXRhdGlvbnMgc2hhcmUgb25lIHByb21pc2UgY2hhaW5cbi8vIHNvIGEgYnVyc3Qgb2YgcmVjb3JkcyBjYW5ub3QgaW50ZXJsZWF2ZSBhIHJlYWQtbW9kaWZ5LXdyaXRlIGFuZCBsb3NlIGVudHJpZXMuXG5sZXQgbWVtY2hhdERlYnVnRW50cmllcyA9IFtdO1xubGV0IG1lbWNoYXREZWJ1Z0xvYWRlZCA9IGZhbHNlO1xubGV0IG1lbWNoYXREZWJ1Z0NoYWluID0gUHJvbWlzZS5yZXNvbHZlKCk7XG5sZXQgbWVtY2hhdERlYnVnU2VxdWVuY2UgPSAwO1xuXG5mdW5jdGlvbiBtZW1jaGF0RGVidWdGcmVzaChlbnRyaWVzKSB7XG4gICAgY29uc3QgY3V0b2ZmID0gRGF0ZS5ub3coKSAtIE1FTUNIQVRfREVCVUdfTE9HX01BWF9BR0VfTVM7XG4gICAgcmV0dXJuIChBcnJheS5pc0FycmF5KGVudHJpZXMpID8gZW50cmllcyA6IFtdKVxuICAgICAgICAuZmlsdGVyKGVudHJ5ID0+IGVudHJ5ICYmIHR5cGVvZiBlbnRyeS5hdCA9PT0gJ251bWJlcicgJiYgZW50cnkuYXQgPj0gY3V0b2ZmKVxuICAgICAgICAuc2xpY2UoLU1FTUNIQVRfREVCVUdfTE9HX0xJTUlUKTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gbWVtY2hhdERlYnVnSHlkcmF0ZSgpIHtcbiAgICBpZiAobWVtY2hhdERlYnVnTG9hZGVkKSByZXR1cm4gbWVtY2hhdERlYnVnRW50cmllcztcbiAgICB0cnkge1xuICAgICAgICBjb25zdCBzYXZlZCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLmdldChNRU1DSEFUX0RFQlVHX0xPR19LRVkpKVtNRU1DSEFUX0RFQlVHX0xPR19LRVldO1xuICAgICAgICBtZW1jaGF0RGVidWdFbnRyaWVzID0gbWVtY2hhdERlYnVnRnJlc2goc2F2ZWQpO1xuICAgIH0gY2F0Y2ggeyBtZW1jaGF0RGVidWdFbnRyaWVzID0gW107IH1cbiAgICBtZW1jaGF0RGVidWdMb2FkZWQgPSB0cnVlO1xuICAgIHJldHVybiBtZW1jaGF0RGVidWdFbnRyaWVzO1xufVxuXG5hc3luYyBmdW5jdGlvbiBtZW1jaGF0RGVidWdFbmFibGVkKCkge1xuICAgIHRyeSB7IHJldHVybiAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KE1FTUNIQVRfREVCVUdfRkxBR19LRVkpKVtNRU1DSEFUX0RFQlVHX0ZMQUdfS0VZXSA9PT0gJ3RydWUnOyB9XG4gICAgY2F0Y2ggeyByZXR1cm4gZmFsc2U7IH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gbWVtY2hhdERlYnVnU2V0RW5hYmxlZChlbmFibGVkKSB7XG4gICAgY29uc3QgdmFsdWUgPSBTdHJpbmcoZW5hYmxlZCA9PT0gdHJ1ZSk7XG4gICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuc2V0KHsgW01FTUNIQVRfREVCVUdfRkxBR19LRVldOiB2YWx1ZSB9KTtcbiAgICAgICAgcmV0dXJuIChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoTUVNQ0hBVF9ERUJVR19GTEFHX0tFWSkpW01FTUNIQVRfREVCVUdfRkxBR19LRVldID09PSB2YWx1ZTtcbiAgICB9IGNhdGNoIHsgcmV0dXJuIGZhbHNlOyB9XG59XG5cbmZ1bmN0aW9uIG1lbWNoYXREZWJ1Z1JlY29yZChlbnRyeSwgd29ybGQgPSAnd29ya2VyJykge1xuICAgIGNvbnN0IHdvcmsgPSBtZW1jaGF0RGVidWdDaGFpbi50aGVuKGFzeW5jICgpID0+IHtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IGxldmVsID0gTUVNQ0hBVF9ERUJVR19MRVZFTFMuaW5jbHVkZXMoZW50cnk/LmxldmVsKSA/IGVudHJ5LmxldmVsIDogJ2luZm8nO1xuICAgICAgICAgICAgLy8gRXJyb3JzIGFyZSBhbHdheXMga2VwdDogdGhleSBhcmUgd2hhdCBhIHVzZXIgcmVwb3J0cy4gRXZlcnl0aGluZ1xuICAgICAgICAgICAgLy8gZWxzZSBpcyBvcHQtaW4gYmVjYXVzZSB0aGUgYnVmZmVyIGlzIHNoYXJlZCBhbmQgbWF5IGJlIGV4cG9ydGVkLlxuICAgICAgICAgICAgaWYgKGxldmVsICE9PSAnZXJyb3InICYmICFhd2FpdCBtZW1jaGF0RGVidWdFbmFibGVkKCkpIHJldHVybjtcbiAgICAgICAgICAgIGNvbnN0IGVudHJpZXMgPSBhd2FpdCBtZW1jaGF0RGVidWdIeWRyYXRlKCk7XG4gICAgICAgICAgICBjb25zdCBub3cgPSBEYXRlLm5vdygpO1xuICAgICAgICAgICAgZW50cmllcy5wdXNoKHtcbiAgICAgICAgICAgICAgICBpZDogJ2RsLScgKyBub3cgKyAnLScgKyAoKyttZW1jaGF0RGVidWdTZXF1ZW5jZSksXG4gICAgICAgICAgICAgICAgYXQ6IG5vdyxcbiAgICAgICAgICAgICAgICB3b3JsZDogTUVNQ0hBVF9ERUJVR19XT1JMRFMuaW5jbHVkZXMod29ybGQpID8gd29ybGQgOiAnd29ya2VyJyxcbiAgICAgICAgICAgICAgICBsZXZlbCxcbiAgICAgICAgICAgICAgICBzY29wZTogdHlwZW9mIGVudHJ5Py5zY29wZSA9PT0gJ3N0cmluZycgPyBlbnRyeS5zY29wZS5zbGljZSgwLCA2NCkgOiAnYXBwJyxcbiAgICAgICAgICAgICAgICBldmVudDogdHlwZW9mIGVudHJ5Py5ldmVudCA9PT0gJ3N0cmluZycgPyBlbnRyeS5ldmVudC5zbGljZSgwLCAyMDApIDogJycsXG4gICAgICAgICAgICAgICAgZGV0YWlsOiBtZW1jaGF0RGVidWdTYW5pdGl6ZShlbnRyeT8uZGV0YWlsKVxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICBtZW1jaGF0RGVidWdFbnRyaWVzID0gbWVtY2hhdERlYnVnRnJlc2goZW50cmllcyk7XG4gICAgICAgICAgICB0cnkgeyBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IFtNRU1DSEFUX0RFQlVHX0xPR19LRVldOiBtZW1jaGF0RGVidWdFbnRyaWVzIH0pOyB9XG4gICAgICAgICAgICBjYXRjaCB7IC8qIERpYWdub3N0aWNzIG11c3QgbmV2ZXIgZGlzdHVyYiB0aGUgb3BlcmF0aW9uIGJlaW5nIHRyYWNlZC4gKi8gfVxuICAgICAgICB9IGNhdGNoIHsgLyogU2FtZTogYSBicm9rZW4gYnVmZmVyIGNhbm5vdCBicmVhayBidXNpbmVzcyBsb2dpYy4gKi8gfVxuICAgIH0pO1xuICAgIG1lbWNoYXREZWJ1Z0NoYWluID0gd29yay5jYXRjaCgoKSA9PiB7fSk7XG4gICAgcmV0dXJuIHdvcms7XG59XG5cbi8vIEVudHJpZXMgYXJlIHJldHVybmVkIG5ld2VzdCBmaXJzdCBzbyBhIHBhc3RlZCBleGNlcnB0IHN0YXJ0cyBhdCB0aGUgbGF0ZXN0XG4vLyBmYWlsdXJlLiBgbGltaXRgIGlzIGNsYW1wZWQgdG8gdGhlIHJpbmcgc2l6ZS5cbmZ1bmN0aW9uIG1lbWNoYXREZWJ1Z1JlYWQob3B0aW9ucyA9IHt9KSB7XG4gICAgY29uc3Qgd29yayA9IG1lbWNoYXREZWJ1Z0NoYWluLnRoZW4oYXN5bmMgKCkgPT4ge1xuICAgICAgICBjb25zdCBlbmFibGVkID0gYXdhaXQgbWVtY2hhdERlYnVnRW5hYmxlZCgpO1xuICAgICAgICBsZXQgZW50cmllcztcbiAgICAgICAgdHJ5IHsgZW50cmllcyA9IG1lbWNoYXREZWJ1Z0ZyZXNoKGF3YWl0IG1lbWNoYXREZWJ1Z0h5ZHJhdGUoKSk7IG1lbWNoYXREZWJ1Z0VudHJpZXMgPSBlbnRyaWVzOyB9XG4gICAgICAgIGNhdGNoIHsgZW50cmllcyA9IFtdOyB9XG4gICAgICAgIGNvbnN0IGxpbWl0ID0gTnVtYmVyLmlzSW50ZWdlcihvcHRpb25zPy5saW1pdClcbiAgICAgICAgICAgID8gTWF0aC5taW4oTWF0aC5tYXgob3B0aW9ucy5saW1pdCwgMSksIE1FTUNIQVRfREVCVUdfTE9HX0xJTUlUKSA6IE1FTUNIQVRfREVCVUdfTE9HX0xJTUlUO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgZW5hYmxlZCwgZW50cmllczogZW50cmllcy5zbGljZSgtbGltaXQpLnJldmVyc2UoKSB9O1xuICAgIH0pO1xuICAgIG1lbWNoYXREZWJ1Z0NoYWluID0gd29yay5jYXRjaCgoKSA9PiB7fSk7XG4gICAgcmV0dXJuIHdvcmsuY2F0Y2goKCkgPT4gKHsgb2s6IHRydWUsIGVuYWJsZWQ6IGZhbHNlLCBlbnRyaWVzOiBbXSB9KSk7XG59XG5cbmZ1bmN0aW9uIG1lbWNoYXREZWJ1Z0NsZWFyKCkge1xuICAgIGNvbnN0IHdvcmsgPSBtZW1jaGF0RGVidWdDaGFpbi50aGVuKGFzeW5jICgpID0+IHtcbiAgICAgICAgbWVtY2hhdERlYnVnRW50cmllcyA9IFtdO1xuICAgICAgICBtZW1jaGF0RGVidWdMb2FkZWQgPSB0cnVlO1xuICAgICAgICB0cnkgeyBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IFtNRU1DSEFUX0RFQlVHX0xPR19LRVldOiBbXSB9KTsgfVxuICAgICAgICBjYXRjaCB7IC8qIENsZWFyaW5nIGlzIGJlc3QgZWZmb3J0LiAqLyB9XG4gICAgICAgIHJldHVybiB7IG9rOiB0cnVlIH07XG4gICAgfSk7XG4gICAgbWVtY2hhdERlYnVnQ2hhaW4gPSB3b3JrLmNhdGNoKCgpID0+IHt9KTtcbiAgICByZXR1cm4gd29yay5jYXRjaCgoKSA9PiAoeyBvazogdHJ1ZSB9KSk7XG59XG4iLCIndXNlIHN0cmljdCc7XG5cbmNvbnN0IHBlbmRpbmdSZXF1ZXN0cyA9IG5ldyBNYXAoKTtcbmNvbnN0IHJ1bGVzUmVhZHkgPSBjaHJvbWUuZGVjbGFyYXRpdmVOZXRSZXF1ZXN0LnVwZGF0ZVNlc3Npb25SdWxlcyh7XG4gICAgcmVtb3ZlUnVsZUlkczogWzEsIDJdLFxuICAgIGFkZFJ1bGVzOiBbXG4gICAgICAgIHsgaWQ6IDEsIHByaW9yaXR5OiAxLCBhY3Rpb246IHsgdHlwZTogJ21vZGlmeUhlYWRlcnMnLCByZXF1ZXN0SGVhZGVyczogW1xuICAgICAgICAgICAgeyBoZWFkZXI6ICdPcmlnaW4nLCBvcGVyYXRpb246ICdzZXQnLCB2YWx1ZTogJ2h0dHBzOi8vcGFuZWwuaGF0aWtvLnJ1JyB9LFxuICAgICAgICAgICAgeyBoZWFkZXI6ICdSZWZlcmVyJywgb3BlcmF0aW9uOiAnc2V0JywgdmFsdWU6ICdodHRwczovL3BhbmVsLmhhdGlrby5ydS9wcm9kdWN0cycgfVxuICAgICAgICBdIH0sIGNvbmRpdGlvbjogeyBpbml0aWF0b3JEb21haW5zOiBbY2hyb21lLnJ1bnRpbWUuaWRdLCB1cmxGaWx0ZXI6ICd8aHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUvJywgcmVzb3VyY2VUeXBlczogWyd4bWxodHRwcmVxdWVzdCddIH0gfSxcbiAgICAgICAgeyBpZDogMiwgcHJpb3JpdHk6IDIsIGFjdGlvbjogeyB0eXBlOiAnYmxvY2snIH0sIGNvbmRpdGlvbjoge1xuICAgICAgICAgICAgaW5pdGlhdG9yRG9tYWluczogW2Nocm9tZS5ydW50aW1lLmlkXSxcbiAgICAgICAgICAgIGV4Y2x1ZGVkUmVxdWVzdERvbWFpbnM6IFsuLi5uZXcgU2V0KE1FTUNIQVRfRVhURU5TSU9OX0NPTkZJRy5uZXR3b3JrSG9zdHMubWFwKGhvc3QgPT4gaG9zdC5yZXBsYWNlKC9eXFwqXFwuLywgJycpKSldLFxuICAgICAgICAgICAgcmVzb3VyY2VUeXBlczogWyd4bWxodHRwcmVxdWVzdCddXG4gICAgICAgIH0gfVxuICAgIF1cbn0pO1xuLy8gRmFpbCBjbG9zZWQ6IGEgZmFpbGVkIEROUiBzZXR1cCBpcyBjYXVnaHQgaGVyZSBhbmQgYmxvY2tzIHN1YnNlcXVlbnQgcmVxdWVzdHMuXG5sZXQgcnVsZUZhaWx1cmUgPSBmYWxzZTtcbnJ1bGVzUmVhZHkuY2F0Y2goKCkgPT4geyBydWxlRmFpbHVyZSA9IHRydWU7IH0pO1xuXG5mdW5jdGlvbiBtYXRjaGVzSG9zdChob3N0bmFtZSwgcGF0dGVybikge1xuICAgIHJldHVybiBwYXR0ZXJuLnN0YXJ0c1dpdGgoJyouJylcbiAgICAgICAgPyBob3N0bmFtZSA9PT0gcGF0dGVybi5zbGljZSgyKSB8fCBob3N0bmFtZS5lbmRzV2l0aCgnLicgKyBwYXR0ZXJuLnNsaWNlKDIpKVxuICAgICAgICA6IGhvc3RuYW1lID09PSBwYXR0ZXJuO1xufVxuXG5mdW5jdGlvbiBhbGxvd2VkVXJsKHJhdykge1xuICAgIGNvbnN0IHVybCA9IG5ldyBVUkwocmF3KTtcbiAgICBpZiAodXJsLnByb3RvY29sICE9PSAnaHR0cHM6JyB8fCB1cmwudXNlcm5hbWUgfHwgdXJsLnBhc3N3b3JkIHx8IHVybC5wb3J0XG4gICAgICAgIHx8ICFNRU1DSEFUX0VYVEVOU0lPTl9DT05GSUcubmV0d29ya0hvc3RzLnNvbWUoaG9zdCA9PiBtYXRjaGVzSG9zdCh1cmwuaG9zdG5hbWUsIGhvc3QpKSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ1VSTCBub3QgcGVybWl0dGVkJyk7XG4gICAgfVxuICAgIHJldHVybiB1cmw7XG59XG5cbmZ1bmN0aW9uIHRydXN0ZWRDb250ZW50U2VuZGVyKHNlbmRlcikge1xuICAgIGlmIChzZW5kZXIuaWQgIT09IGNocm9tZS5ydW50aW1lLmlkIHx8ICFOdW1iZXIuaXNJbnRlZ2VyKHNlbmRlci50YWI/LmlkKSB8fCBzZW5kZXIuZnJhbWVJZCAhPT0gMCkgcmV0dXJuIGZhbHNlO1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHVybCA9IG5ldyBVUkwoc2VuZGVyLnVybCk7XG4gICAgICAgIHJldHVybiB1cmwucHJvdG9jb2wgPT09ICdodHRwczonICYmICF1cmwucG9ydCAmJiBNRU1DSEFUX0VYVEVOU0lPTl9DT05GSUcucGFnZU1hdGNoZXMuc29tZShwYXR0ZXJuID0+XG4gICAgICAgICAgICBtYXRjaGVzSG9zdCh1cmwuaG9zdG5hbWUsIG5ldyBVUkwocGF0dGVybi5yZXBsYWNlKCcqLicsICd3aWxkY2FyZC4nKSkuaG9zdG5hbWUucmVwbGFjZSgnd2lsZGNhcmQuJywgJyouJykpKTtcbiAgICB9IGNhdGNoIHsgcmV0dXJuIGZhbHNlOyB9XG59XG5cbmZ1bmN0aW9uIHJlcXVlc3RLZXkoc2VuZGVyLCBpZCkge1xuICAgIHJldHVybiB0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpID8gYG5hdGl2ZToke3NlbmRlci51cmx9OiR7aWR9YCA6IGAke3NlbmRlci50YWIuaWR9OiR7c2VuZGVyLmZyYW1lSWR9OiR7aWR9YDtcbn1cblxuLy8gRGlzcGF0Y2ggTVMgcmVxdWVzdHMgZGlyZWN0bHkuIE9ubHkgYSBmYWlsZWQgcmVhZCB3YWl0cyBmb3IgaXRzIG93biByZXRyeTtcbi8vIG5vIHByb2ZpbGUtd2lkZSBxdW90YSBzdGF0ZSwgcmVzZXJ2YXRpb25zLCBjb25jdXJyZW5jeSBjYXAgb3IgcGFjaW5nLlxuZnVuY3Rpb24gaXNNc0pzb25BcGkodXJsKSB7XG4gICAgcmV0dXJuIHVybC5ob3N0bmFtZSA9PT0gJ2FwaS5tb3lza2xhZC5ydScgJiYgL15cXC9hcGlcXC9yZW1hcFxcLzFcXC4yKD86XFwvfCQpLy50ZXN0KHVybC5wYXRobmFtZSk7XG59XG5mdW5jdGlvbiBtc1JldHJ5RGVsYXkocmVzcG9uc2UsIHRleHQgPSAnJykge1xuICAgIGlmIChyZXNwb25zZSkge1xuICAgICAgICBsZXQgcXVvdGFFcnJvciA9IGZhbHNlO1xuICAgICAgICB0cnkgeyBxdW90YUVycm9yID0gSlNPTi5wYXJzZSh0ZXh0KT8uZXJyb3JzPy5zb21lKGVycm9yID0+IE51bWJlcihlcnJvci5jb2RlKSA9PT0gMTA3MykgPT09IHRydWU7IH0gY2F0Y2ggeyAvKiBOb3QgSlNPTi4gKi8gfVxuICAgICAgICBpZiAoIVs0MDgsIDQyOV0uaW5jbHVkZXMocmVzcG9uc2Uuc3RhdHVzKSAmJiByZXNwb25zZS5zdGF0dXMgPCA1MDAgJiYgIXF1b3RhRXJyb3IpIHJldHVybiBudWxsO1xuICAgIH1cbiAgICBjb25zdCBsb2duZXggPSBOdW1iZXIocmVzcG9uc2U/LmhlYWRlcnMuZ2V0KCdYLUxvZ25leC1SZXRyeS1BZnRlcicpIHx8IDApO1xuICAgIGNvbnN0IHJldHJ5QWZ0ZXIgPSByZXNwb25zZT8uaGVhZGVycy5nZXQoJ1JldHJ5LUFmdGVyJyk7XG4gICAgY29uc3Qgc2Vjb25kcyA9IHJldHJ5QWZ0ZXI/LnRyaW0oKSA/IE51bWJlcihyZXRyeUFmdGVyKSA6IDA7XG4gICAgY29uc3Qgc3RhbmRhcmQgPSBOdW1iZXIuaXNGaW5pdGUoc2Vjb25kcykgPyBzZWNvbmRzICogMTAwMCA6IERhdGUucGFyc2UocmV0cnlBZnRlcikgLSBEYXRlLm5vdygpO1xuICAgIGNvbnN0IGRlbGF5ID0gTWF0aC5tYXgoNTAwLCBOdW1iZXIuaXNGaW5pdGUobG9nbmV4KSA/IGxvZ25leCA6IDAsIE51bWJlci5pc0Zpbml0ZShzdGFuZGFyZCkgPyBzdGFuZGFyZCA6IDApO1xuICAgIHJldHVybiBkZWxheTtcbn1cbmZ1bmN0aW9uIG1zV2FpdEZvclJldHJ5KHNpZ25hbCwgZGVsYXkpIHtcbiAgICByZXR1cm4gbmV3IFByb21pc2UocmVzb2x2ZSA9PiB7XG4gICAgICAgIGxldCByZW1haW5pbmcgPSBkZWxheTtcbiAgICAgICAgbGV0IHRpbWVyO1xuICAgICAgICBjb25zdCBkb25lID0gKCkgPT4geyBjbGVhclRpbWVvdXQodGltZXIpOyBzaWduYWwucmVtb3ZlRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBkb25lKTsgcmVzb2x2ZSgpOyB9O1xuICAgICAgICBjb25zdCBzY2hlZHVsZSA9ICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGNodW5rID0gTWF0aC5taW4ocmVtYWluaW5nLCAyMTQ3NDgzNjQ3KTtcbiAgICAgICAgICAgIHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICAgICAgICAgICAgcmVtYWluaW5nIC09IGNodW5rO1xuICAgICAgICAgICAgICAgIGlmIChyZW1haW5pbmcgPiAwKSBzY2hlZHVsZSgpO1xuICAgICAgICAgICAgICAgIGVsc2UgZG9uZSgpO1xuICAgICAgICAgICAgfSwgY2h1bmspO1xuICAgICAgICB9O1xuICAgICAgICBzaWduYWwuYWRkRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBkb25lLCB7IG9uY2U6IHRydWUgfSk7XG4gICAgICAgIGlmIChzaWduYWwuYWJvcnRlZCkgZG9uZSgpO1xuICAgICAgICBlbHNlIHNjaGVkdWxlKCk7XG4gICAgfSk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBlcmZvcm1SZXF1ZXN0KG1lc3NhZ2UsIHNlbmRlciwgYmFja2dyb3VuZFNpZ25hbCwgYmFja2dyb3VuZENyZWRlbnRpYWxDdXJyZW50KSB7XG4gICAgY29uc3QgcmVxdWVzdCA9IG1lc3NhZ2UucmVxdWVzdDtcbiAgICBjb25zdCB1cmwgPSBhbGxvd2VkVXJsKHJlcXVlc3Q/LnVybCk7XG4gICAgY29uc3QgbWV0aG9kID0gU3RyaW5nKHJlcXVlc3QubWV0aG9kIHx8ICdHRVQnKS50b1VwcGVyQ2FzZSgpO1xuICAgIGlmICghWydHRVQnLCAnSEVBRCcsICdQT1NUJywgJ1BVVCcsICdQQVRDSCcsICdERUxFVEUnXS5pbmNsdWRlcyhtZXRob2QpKSB0aHJvdyBuZXcgRXJyb3IoJ01ldGhvZCBub3QgcGVybWl0dGVkJyk7XG4gICAgaWYgKHJlcXVlc3QuZGF0YSAhPSBudWxsICYmIHR5cGVvZiByZXF1ZXN0LmRhdGEgIT09ICdzdHJpbmcnKSB0aHJvdyBuZXcgRXJyb3IoJ0JvZHkgbXVzdCBiZSB0ZXh0Jyk7XG4gICAgaWYgKHJlcXVlc3QuZGF0YSAhPSBudWxsICYmIFsnR0VUJywgJ0hFQUQnXS5pbmNsdWRlcyhtZXRob2QpKSB0aHJvdyBuZXcgRXJyb3IoJ1VuZXhwZWN0ZWQgYm9keScpO1xuICAgIGlmIChyZXF1ZXN0LnJlc3BvbnNlVHlwZSAmJiAhWyd0ZXh0JywgJ2pzb24nXS5pbmNsdWRlcyhyZXF1ZXN0LnJlc3BvbnNlVHlwZSkpIHRocm93IG5ldyBFcnJvcignVW5zdXBwb3J0ZWQgcmVzcG9uc2UgdHlwZScpO1xuICAgIGNvbnN0IGhlYWRlcnMgPSBuZXcgSGVhZGVycygpO1xuICAgIGZvciAoY29uc3QgW25hbWUsIHZhbHVlXSBvZiBPYmplY3QuZW50cmllcyhyZXF1ZXN0LmhlYWRlcnMgfHwge30pKSB7XG4gICAgICAgIGlmICh0eXBlb2YgdmFsdWUgIT09ICdzdHJpbmcnKSB0aHJvdyBuZXcgRXJyb3IoJ0ludmFsaWQgaGVhZGVyJyk7XG4gICAgICAgIGlmICgvXmF1dGhvcml6YXRpb24kL2kudGVzdChuYW1lKSAmJiB1cmwuaG9zdG5hbWUgIT09ICdhcGkubW95c2tsYWQucnUnKSB0aHJvdyBuZXcgRXJyb3IoJ0F1dGhvcml6YXRpb24gaG9zdCBub3QgcGVybWl0dGVkJyk7XG4gICAgICAgIGlmICgvXihvcmlnaW58cmVmZXJlcnx1c2VyLWFnZW50fGNvb2tpZXxob3N0fGNvbnRlbnQtbGVuZ3RofGNvbm5lY3Rpb258YWNjZXB0LWVuY29kaW5nfHByb3h5LS4qfHNlYy0uKikkL2kudGVzdChuYW1lKSkgY29udGludWU7XG4gICAgICAgIGhlYWRlcnMuc2V0KG5hbWUsIHZhbHVlKTtcbiAgICB9XG4gICAgaWYgKHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikgJiYgaXNNc0pzb25BcGkodXJsKSAmJiByZXF1ZXN0LmNyZWRlbnRpYWxHdWFyZCAhPT0gdHJ1ZSkgdGhyb3cgRXJyb3IoJ05hdGl2ZSBjcmVkZW50aWFscyBtdXN0IGJlIGd1YXJkZWQnKTtcbiAgICBjb25zdCBrZXkgPSByZXF1ZXN0S2V5KHNlbmRlciwgbWVzc2FnZS5pZCk7XG4gICAgaWYgKHBlbmRpbmdSZXF1ZXN0cy5oYXMoa2V5KSkgdGhyb3cgbmV3IEVycm9yKCdEdXBsaWNhdGUgcmVxdWVzdCcpO1xuICAgIGNvbnN0IGVudHJ5ID0geyBjb250cm9sbGVyOiBuZXcgQWJvcnRDb250cm9sbGVyKCksIGV2ZW50OiAnJyB9O1xuICAgIHBlbmRpbmdSZXF1ZXN0cy5zZXQoa2V5LCBlbnRyeSk7XG4gICAgY29uc3QgY2FuY2VsQmFja2dyb3VuZCA9ICgpID0+IHsgZW50cnkuZXZlbnQgPSAnYWJvcnQnOyBlbnRyeS5jb250cm9sbGVyLmFib3J0KCk7IH07XG4gICAgYmFja2dyb3VuZFNpZ25hbD8uYWRkRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBjYW5jZWxCYWNrZ3JvdW5kLCB7IG9uY2U6IHRydWUgfSk7XG4gICAgaWYgKGJhY2tncm91bmRTaWduYWw/LmFib3J0ZWQpIGNhbmNlbEJhY2tncm91bmQoKTtcbiAgICBjb25zdCB0aW1lb3V0ID0gTWF0aC5taW4oMzAwMDAsIE1hdGgubWF4KDEsIE51bWJlcihyZXF1ZXN0LnRpbWVvdXQpIHx8IDMwMDAwKSk7XG4gICAgbGV0IHRpbWVyO1xuICAgIGNvbnN0IGNoZWNrQ3VycmVudCA9IGJhY2tncm91bmRDcmVkZW50aWFsQ3VycmVudCA/IGFzeW5jICgpID0+IHtcbiAgICAgICAgdHJ5IHsgaWYgKGF3YWl0IGJhY2tncm91bmRDcmVkZW50aWFsQ3VycmVudCgpKSByZXR1cm47IH0gY2F0Y2ggeyAvKiBGYWlsIGNsb3NlZC4gKi8gfVxuICAgICAgICBlbnRyeS5ldmVudCA9ICdhYm9ydCc7XG4gICAgICAgIGVudHJ5LmNvbnRyb2xsZXIuYWJvcnQoKTtcbiAgICB9IDogcmVxdWVzdC5jcmVkZW50aWFsR3VhcmQgPT09IHRydWUgPyBhc3luYyAoKSA9PiB7XG4gICAgICAgIGxldCBjaGVja1RpbWVyO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgUHJvbWlzZS5yYWNlKFtcbiAgICAgICAgICAgICAgICB0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpXG4gICAgICAgICAgICAgICAgICAgID8gbmF0aXZlUnVudGltZVJlcXVlc3QobmF0aXZlUnVudGltZUlkZW50aXRpZXMuZ2V0KHNlbmRlciksIHsgdHlwZTogJ21lbWNoYXQ6cmVxdWVzdC1jdXJyZW50JywgaWQ6IG1lc3NhZ2UuaWQgfSlcbiAgICAgICAgICAgICAgICAgICAgOiBjaHJvbWUudGFicy5zZW5kTWVzc2FnZShzZW5kZXIudGFiLmlkLCB7IHR5cGU6ICdtZW1jaGF0OnJlcXVlc3QtY3VycmVudCcsIGlkOiBtZXNzYWdlLmlkIH0sIHNlbmRlci5kb2N1bWVudElkID8geyBkb2N1bWVudElkOiBzZW5kZXIuZG9jdW1lbnRJZCB9IDogeyBmcmFtZUlkOiBzZW5kZXIuZnJhbWVJZCB9KSxcbiAgICAgICAgICAgICAgICBuZXcgUHJvbWlzZShyZXNvbHZlID0+IHsgY2hlY2tUaW1lciA9IHNldFRpbWVvdXQoKCkgPT4gcmVzb2x2ZShudWxsKSwgMTAwMCk7IH0pXG4gICAgICAgICAgICBdKTtcbiAgICAgICAgICAgIGlmIChyZXN1bHQ/LmN1cnJlbnQgPT09IHRydWUgJiYgKCFpc01zSnNvbkFwaSh1cmwpIHx8IHR5cGVvZiBwcml2YXRlU3RvcmFnZUNyZWRlbnRpYWxDdXJyZW50ICE9PSAnZnVuY3Rpb24nXG4gICAgICAgICAgICAgICAgfHwgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VDcmVkZW50aWFsQ3VycmVudChzZW5kZXIsIGhlYWRlcnMuZ2V0KCdhdXRob3JpemF0aW9uJykpKSkgcmV0dXJuO1xuICAgICAgICB9IGNhdGNoIHsgLyogTWlzc2luZy9pbnZhbGlkYXRlZCBjb250ZW50IHdvcmxkIGZhaWxzIGNsb3NlZC4gKi8gfVxuICAgICAgICBmaW5hbGx5IHsgY2xlYXJUaW1lb3V0KGNoZWNrVGltZXIpOyB9XG4gICAgICAgIGVudHJ5LmV2ZW50ID0gJ2Fib3J0JztcbiAgICAgICAgZW50cnkuY29udHJvbGxlci5hYm9ydCgpO1xuICAgIH0gOiBudWxsO1xuICAgIHRyeSB7XG4gICAgICAgIGF3YWl0IHJ1bGVzUmVhZHk7XG4gICAgICAgIGlmIChydWxlRmFpbHVyZSkgdGhyb3cgbmV3IEVycm9yKCdOZXR3b3JrIHJ1bGVzIHVuYXZhaWxhYmxlJyk7XG4gICAgICAgIGlmICh1cmwub3JpZ2luID09PSAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUnICYmIHBhbmVsU2Vzc2lvbj8udGFiKSB7XG4gICAgICAgICAgICBpZiAoY2hlY2tDdXJyZW50KSBhd2FpdCBjaGVja0N1cnJlbnQoKTtcbiAgICAgICAgICAgIHJldHVybiBhd2FpdCBwYW5lbFJlcXVlc3RWaWFUYWIoeyAuLi5yZXF1ZXN0LCBtZXRob2QgfSwgZW50cnkuY29udHJvbGxlci5zaWduYWwpO1xuICAgICAgICB9XG4gICAgICAgIGZvciAobGV0IGF0dGVtcHQgPSAwOyA7IGF0dGVtcHQrKykge1xuICAgICAgICAgICAgaWYgKGVudHJ5LmV2ZW50KSByZXR1cm4geyBldmVudDogZW50cnkuZXZlbnQgfTtcbiAgICAgICAgICAgIGlmIChjaGVja0N1cnJlbnQpIGF3YWl0IGNoZWNrQ3VycmVudCgpO1xuICAgICAgICAgICAgaWYgKGVudHJ5LmV2ZW50KSByZXR1cm4geyBldmVudDogZW50cnkuZXZlbnQgfTtcbiAgICAgICAgICAgIGNvbnN0IGNhblJldHJ5ID0gaXNNc0pzb25BcGkodXJsKSAmJiBbJ0dFVCcsICdIRUFEJ10uaW5jbHVkZXMobWV0aG9kKSAmJiBhdHRlbXB0ID09PSAwO1xuICAgICAgICAgICAgbGV0IHJldHJ5RGVsYXk7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGNvbnRyb2xsZXIgPSBlbnRyeS5jb250cm9sbGVyO1xuICAgICAgICAgICAgICAgIHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7IGVudHJ5LmV2ZW50ID0gJ3RpbWVvdXQnOyBjb250cm9sbGVyLmFib3J0KCk7IH0sIHRpbWVvdXQpO1xuICAgICAgICAgICAgICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgZmV0Y2godXJsLmhyZWYsIHtcbiAgICAgICAgICAgICAgICAgICAgbWV0aG9kLCBoZWFkZXJzLCBib2R5OiByZXF1ZXN0LmRhdGEgPz8gdW5kZWZpbmVkLFxuICAgICAgICAgICAgICAgICAgICBjcmVkZW50aWFsczogcmVxdWVzdC5hbm9ueW1vdXMgPT09IHRydWUgPyAnb21pdCcgOiAnaW5jbHVkZScsXG4gICAgICAgICAgICAgICAgICAgIHNpZ25hbDogY29udHJvbGxlci5zaWduYWwsIHJlZGlyZWN0OiBpc01zSnNvbkFwaSh1cmwpID8gJ2Vycm9yJyA6ICdmb2xsb3cnXG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgLy8gRE5SIGJsb2NrcyByZWRpcmVjdHMgdG8gdW5ncmFudGVkIGhvc3RzIGJlZm9yZSBzZW5kaW5nIGJ5dGVzLlxuICAgICAgICAgICAgICAgIGFsbG93ZWRVcmwocmVzcG9uc2UudXJsIHx8IHVybC5ocmVmKTtcbiAgICAgICAgICAgICAgICBjb25zdCByZXNwb25zZVRleHQgPSBhd2FpdCByZXNwb25zZS50ZXh0KCk7XG4gICAgICAgICAgICAgICAgaWYgKHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikgJiYgY2hlY2tDdXJyZW50KSBhd2FpdCBjaGVja0N1cnJlbnQoKTtcbiAgICAgICAgICAgICAgICBpZiAoZW50cnkuZXZlbnQpIHRocm93IG5ldyBFcnJvcignQ2FuY2VsbGVkJyk7XG4gICAgICAgICAgICAgICAgcmV0cnlEZWxheSA9IGNhblJldHJ5ID8gbXNSZXRyeURlbGF5KHJlc3BvbnNlLCByZXNwb25zZVRleHQpIDogbnVsbDtcbiAgICAgICAgICAgICAgICAvLyBQYXRoIG9ubHk6IHF1ZXJ5IHN0cmluZ3MgY2FuIGNhcnJ5IHNlYXJjaCB0ZXJtcyBvciBpZGVudGlmaWVycy5cbiAgICAgICAgICAgICAgICBpZiAocmVzcG9uc2Uuc3RhdHVzID49IDQwMCkgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdlcnJvcicsIHNjb3BlOiAnbmV0d29yaycsIGV2ZW50OiAnaHR0cC1lcnJvcicsXG4gICAgICAgICAgICAgICAgICAgIGRldGFpbDogeyB1cmw6IHVybC5vcmlnaW4gKyB1cmwucGF0aG5hbWUsIHN0YXR1czogcmVzcG9uc2Uuc3RhdHVzLCByZXRyeURlbGF5LCBhdHRlbXB0IH0gfSwgJ3dvcmtlcicpO1xuICAgICAgICAgICAgICAgIGlmIChyZXRyeURlbGF5ID09PSBudWxsKSB7XG4gICAgICAgICAgICAgICAgICAgIGxldCBwYXJzZWQgPSByZXNwb25zZVRleHQ7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyZXF1ZXN0LnJlc3BvbnNlVHlwZSA9PT0gJ2pzb24nKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICB0cnkgeyBwYXJzZWQgPSBKU09OLnBhcnNlKHJlc3BvbnNlVGV4dCk7IH0gY2F0Y2ggeyBwYXJzZWQgPSBudWxsOyB9XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIHsgZXZlbnQ6ICdsb2FkJywgcmVzcG9uc2U6IHtcbiAgICAgICAgICAgICAgICAgICAgICAgIHN0YXR1czogcmVzcG9uc2Uuc3RhdHVzLCBzdGF0dXNUZXh0OiByZXNwb25zZS5zdGF0dXNUZXh0LCByZXNwb25zZVRleHQsXG4gICAgICAgICAgICAgICAgICAgICAgICByZXNwb25zZTogcGFyc2VkLCByZXNwb25zZUhlYWRlcnM6IFsuLi5yZXNwb25zZS5oZWFkZXJzXS5tYXAoKFtuYW1lLCB2YWx1ZV0pID0+IGAke25hbWV9OiAke3ZhbHVlfWApLmpvaW4oU3RyaW5nLmZyb21DaGFyQ29kZSgxMywgMTApKSxcbiAgICAgICAgICAgICAgICAgICAgICAgIGZpbmFsVXJsOiByZXNwb25zZS51cmwgfHwgdXJsLmhyZWYsIHJlYWR5U3RhdGU6IDRcbiAgICAgICAgICAgICAgICAgICAgfSB9O1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgIGlmIChlbnRyeS5ldmVudCAhPT0gJ2Fib3J0JykgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdlcnJvcicsIHNjb3BlOiAnbmV0d29yaycsIGV2ZW50OiAnbmV0d29yay1lcnJvcicsXG4gICAgICAgICAgICAgICAgICAgIGRldGFpbDogeyB1cmw6IHVybC5vcmlnaW4gKyB1cmwucGF0aG5hbWUsIHN0YXR1czogbnVsbCwgcmV0cnlEZWxheTogY2FuUmV0cnkgPyA1MDAgOiBudWxsLCBhdHRlbXB0IH0gfSwgJ3dvcmtlcicpO1xuICAgICAgICAgICAgICAgIGlmICghY2FuUmV0cnkgfHwgZW50cnkuZXZlbnQgPT09ICdhYm9ydCcpIHJldHVybiB7IGV2ZW50OiBlbnRyeS5ldmVudCB8fCAnZXJyb3InLCBlcnJvcjogJ9Ce0YjQuNCx0LrQsCDRgdC10YLQuCDRgNCw0YHRiNC40YDQtdC90LjRjyBNZW1jaGF0JyB9O1xuICAgICAgICAgICAgICAgIHJldHJ5RGVsYXkgPSA1MDA7XG4gICAgICAgICAgICB9IGZpbmFsbHkgeyBjbGVhclRpbWVvdXQodGltZXIpOyB9XG4gICAgICAgICAgICAvLyBBIHRpbWVvdXQgYWJvcnRzIGl0cyBhdHRlbXB0LCBub3QgdGhlIG5leHQgb25lLiBFeHBsaWNpdCBhYm9ydHMgYW5kXG4gICAgICAgICAgICAvLyBjcmVkZW50aWFsIGNoYW5nZXMgc3RpbGwgY2FuY2VsIHRoaXMgd2FpdCBhbmQgc3VwcHJlc3MgdGhlIHJldHJ5LlxuICAgICAgICAgICAgZW50cnkuZXZlbnQgPSAnJztcbiAgICAgICAgICAgIGVudHJ5LmNvbnRyb2xsZXIgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gICAgICAgICAgICBhd2FpdCBtc1dhaXRGb3JSZXRyeShlbnRyeS5jb250cm9sbGVyLnNpZ25hbCwgcmV0cnlEZWxheSk7XG4gICAgICAgIH1cbiAgICB9IGNhdGNoIHtcbiAgICAgICAgcmV0dXJuIHsgZXZlbnQ6IGVudHJ5LmV2ZW50IHx8ICdlcnJvcicsIGVycm9yOiAn0J7RiNC40LHQutCwINGB0LXRgtC4INGA0LDRgdGI0LjRgNC10L3QuNGPIE1lbWNoYXQnIH07XG4gICAgfSBmaW5hbGx5IHtcbiAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgYmFja2dyb3VuZFNpZ25hbD8ucmVtb3ZlRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBjYW5jZWxCYWNrZ3JvdW5kKTtcbiAgICAgICAgcGVuZGluZ1JlcXVlc3RzLmRlbGV0ZShrZXkpO1xuICAgIH1cbn1cbiIsIi8vIEEgc2luZ2xlIHdvcmtlciBvd25zIHRoZSBQYW5lbCB0b2tlbi4gTmV2ZXIgcGVyc2lzdCBpdCBpbnRvIHBhZ2Ugc3RvcmFnZS5cbmNvbnN0IFBBTkVMX1NFU1NJT05fVFRMID0gMTIgKiA2MCAqIDEwMDA7XG5jb25zdCBQQU5FTF9TRVNTSU9OX1RJTUVPVVQgPSAxNTAwMDtcbmxldCBwYW5lbFNlc3Npb24gPSBudWxsO1xubGV0IG5vcm1hbFBhbmVsU2Vzc2lvbkZsaWdodCA9IG51bGw7XG5sZXQgZm9yY2VkUGFuZWxTZXNzaW9uRmxpZ2h0ID0gbnVsbDtcbmxldCBxdWV1ZWRQYW5lbFNlc3Npb25GbGlnaHQgPSBudWxsO1xuXG5mdW5jdGlvbiBleHRyYWN0UGFuZWxTZXNzaW9uVG9rZW4oaHRtbCkge1xuICAgIGNvbnN0IGNsZWFuID0gaHRtbC5yZXBsYWNlKC88IS0tW1xcc1xcU10qPy0tPnw8c2NyaXB0XFxiW14+XSo+W1xcc1xcU10qPzxcXC9zY3JpcHRcXHMqPi9naSwgJycpO1xuICAgIGlmICgvPGlucHV0XFxiW14+XSpcXGJ0eXBlXFxzKj1cXHMqW1wiJ10/cGFzc3dvcmRcXGIvaS50ZXN0KGNsZWFuKSkgcmV0dXJuICcnO1xuICAgIGZvciAoY29uc3QgdGFnIG9mIGNsZWFuLm1hdGNoKC88bWV0YVxcYltePl0qPi9naSkgfHwgW10pIHtcbiAgICAgICAgY29uc3QgYXR0cnMgPSB7fTtcbiAgICAgICAgZm9yIChjb25zdCBtYXRjaCBvZiB0YWcubWF0Y2hBbGwoLyhbXFx3LV0rKVxccyo9XFxzKig/OlwiKFteXCJdKilcInwnKFteJ10qKScpL2cpKSB7XG4gICAgICAgICAgICBhdHRyc1ttYXRjaFsxXS50b0xvd2VyQ2FzZSgpXSA9IG1hdGNoWzJdID8/IG1hdGNoWzNdO1xuICAgICAgICB9XG4gICAgICAgIGlmIChhdHRycy5uYW1lPy50b0xvd2VyQ2FzZSgpID09PSAnY3NyZi10b2tlbicgJiYgL15bQS1aYS16MC05Xy1dezE2LDUxMn0kLy50ZXN0KGF0dHJzLmNvbnRlbnQgfHwgJycpKSByZXR1cm4gYXR0cnMuY29udGVudDtcbiAgICB9XG4gICAgcmV0dXJuICcnO1xufVxuXG5sZXQgcGFuZWxUYWJTZXF1ZW5jZSA9IDA7XG5mdW5jdGlvbiBwYW5lbFRhYlVybChyYXcpIHtcbiAgICB0cnkgeyBjb25zdCB1cmwgPSBuZXcgVVJMKHJhdyk7IHJldHVybiB1cmwub3JpZ2luID09PSAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUnICYmICF1cmwudXNlcm5hbWUgJiYgIXVybC5wYXNzd29yZCAmJiAhL15cXC9sb2dpblxcLz8kLy50ZXN0KHVybC5wYXRobmFtZSk7IH1cbiAgICBjYXRjaCB7IHJldHVybiBmYWxzZTsgfVxufVxuZnVuY3Rpb24gcGFuZWxUYWJSZXF1ZXN0QWxsb3dlZChyZXF1ZXN0KSB7XG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3QgdXJsID0gbmV3IFVSTChyZXF1ZXN0Py51cmwpLCBtZXRob2QgPSBTdHJpbmcocmVxdWVzdC5tZXRob2QgfHwgJ0dFVCcpLnRvVXBwZXJDYXNlKCk7XG4gICAgICAgIHJldHVybiBwYW5lbFRhYlVybCh1cmwuaHJlZikgJiYgIXVybC5oYXNoICYmICF1cmwuc2VhcmNoICYmICgobWV0aG9kID09PSAnR0VUJ1xuICAgICAgICAgICAgJiYgKHVybC5wYXRobmFtZSA9PT0gJy9hcGkvZmlsdGVyL2NvbnRleHQnIHx8IC9eXFwvYXBpXFwvYm9udXNlc1xcL2NoZWNrXFwvXFxkezEsMjB9JC8udGVzdCh1cmwucGF0aG5hbWUpKSlcbiAgICAgICAgICAgIHx8IChtZXRob2QgPT09ICdQT1NUJyAmJiAodXJsLnBhdGhuYW1lID09PSAnL2FwaS9maWx0ZXIvcHJvZHVjdHMnIHx8IHVybC5wYXRobmFtZSA9PT0gJy9hcGkvc2VhcmNoL2RldGFpbHMnKVxuICAgICAgICAgICAgICAgICYmIHR5cGVvZiByZXF1ZXN0LmRhdGEgPT09ICdzdHJpbmcnICYmIHJlcXVlc3QuZGF0YS5sZW5ndGggPD0gMzI3NjgpKTtcbiAgICB9IGNhdGNoIHsgcmV0dXJuIGZhbHNlOyB9XG59XG5hc3luYyBmdW5jdGlvbiBwYW5lbFRhYk1lc3NhZ2UodGFiSWQsIHBheWxvYWQsIHNpZ25hbCkge1xuICAgIGNvbnN0IGlkID0gJ3BhbmVsLScgKyBEYXRlLm5vdygpICsgJy0nICsgKCsrcGFuZWxUYWJTZXF1ZW5jZSk7XG4gICAgbGV0IHRpbWVyLCBhYm9ydDtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCB0aW1lb3V0ID0gbmV3IFByb21pc2UocmVzb2x2ZSA9PiB7XG4gICAgICAgICAgICBhYm9ydCA9ICgpID0+IHtcbiAgICAgICAgICAgICAgICBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgeyB0eXBlOiAnbWVtY2hhdDpwYW5lbC10YWInLCBpZCwgb3BlcmF0aW9uOiAnY2FuY2VsJyB9LCB7IGZyYW1lSWQ6IDAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgICAgICAgIHJlc29sdmUobnVsbCk7XG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgdGltZXIgPSBzZXRUaW1lb3V0KGFib3J0LCBQQU5FTF9TRVNTSU9OX1RJTUVPVVQpO1xuICAgICAgICAgICAgc2lnbmFsPy5hZGRFdmVudExpc3RlbmVyKCdhYm9ydCcsIGFib3J0LCB7IG9uY2U6IHRydWUgfSk7XG4gICAgICAgIH0pO1xuICAgICAgICBpZiAoc2lnbmFsPy5hYm9ydGVkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgcmV0dXJuIGF3YWl0IFByb21pc2UucmFjZShbY2hyb21lLnRhYnMuc2VuZE1lc3NhZ2UodGFiSWQsIHsgdHlwZTogJ21lbWNoYXQ6cGFuZWwtdGFiJywgaWQsIC4uLnBheWxvYWQgfSwgeyBmcmFtZUlkOiAwIH0pLCB0aW1lb3V0XSk7XG4gICAgfSBjYXRjaCB7IHJldHVybiBudWxsOyB9XG4gICAgZmluYWxseSB7IGNsZWFyVGltZW91dCh0aW1lcik7IHNpZ25hbD8ucmVtb3ZlRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBhYm9ydCk7IH1cbn1cbmFzeW5jIGZ1bmN0aW9uIHJlY292ZXJQYW5lbEZyb21UYWIoc2lnbmFsKSB7XG4gICAgaWYgKCFjaHJvbWUudGFicz8ucXVlcnkgfHwgIWNocm9tZS50YWJzPy5nZXQgfHwgc2lnbmFsLmFib3J0ZWQpIHJldHVybiBudWxsO1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHRhYnMgPSAoYXdhaXQgY2hyb21lLnRhYnMucXVlcnkoeyB1cmw6ICdodHRwczovL3BhbmVsLmhhdGlrby5ydS8qJyB9KSkuZmlsdGVyKHRhYiA9PiBOdW1iZXIuaXNJbnRlZ2VyKHRhYi5pZCkgJiYgcGFuZWxUYWJVcmwodGFiLnVybCkpO1xuICAgICAgICB0YWJzLnNvcnQoKGEsIGIpID0+IE51bWJlcighIWIuYWN0aXZlKSAtIE51bWJlcighIWEuYWN0aXZlKSB8fCAoYi5sYXN0QWNjZXNzZWQgfHwgMCkgLSAoYS5sYXN0QWNjZXNzZWQgfHwgMCkgfHwgYS5pZCAtIGIuaWQpO1xuICAgICAgICBmb3IgKGNvbnN0IHRhYiBvZiB0YWJzLnNsaWNlKDAsIDMpKSB7XG4gICAgICAgICAgICBpZiAoc2lnbmFsLmFib3J0ZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgICAgY29uc3QgcmVwbHkgPSBhd2FpdCBwYW5lbFRhYk1lc3NhZ2UodGFiLmlkLCB7IG9wZXJhdGlvbjogJ3Nlc3Npb24nIH0sIHNpZ25hbCk7XG4gICAgICAgICAgICBjb25zdCBjdXJyZW50ID0gYXdhaXQgY2hyb21lLnRhYnMuZ2V0KHRhYi5pZCkuY2F0Y2goKCkgPT4gbnVsbCk7XG4gICAgICAgICAgICBpZiAoc2lnbmFsLmFib3J0ZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgICAgaWYgKHJlcGx5Py5vayAmJiAvXltBLVphLXowLTlfLV17MTYsNTEyfSQvLnRlc3QocmVwbHkudG9rZW4gfHwgJycpICYmIHR5cGVvZiByZXBseS5pbnN0YW5jZSA9PT0gJ3N0cmluZydcbiAgICAgICAgICAgICAgICAmJiByZXBseS5pbnN0YW5jZS5sZW5ndGggPD0gMTAwICYmIHBhbmVsVGFiVXJsKGN1cnJlbnQ/LnVybCkpIHtcbiAgICAgICAgICAgICAgICBwYW5lbFNlc3Npb24gPSB7IHRva2VuOiByZXBseS50b2tlbiwgc2F2ZWRBdDogRGF0ZS5ub3coKSwgdGFiOiB7IGlkOiB0YWIuaWQsIGluc3RhbmNlOiByZXBseS5pbnN0YW5jZSB9IH07XG4gICAgICAgICAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIHRva2VuOiByZXBseS50b2tlbiB9O1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgfSBjYXRjaCB7IC8qIENsb3NlZC9uYXZpZ2F0ZWQgdGFicyBhcmUgbm90IGFuIGF1dGhlbnRpY2F0ZWQgc2Vzc2lvbi4gKi8gfVxuICAgIHJldHVybiBudWxsO1xufVxuYXN5bmMgZnVuY3Rpb24gcGFuZWxSZXF1ZXN0VmlhVGFiKHJlcXVlc3QsIHNpZ25hbCkge1xuICAgIGNvbnN0IHJvdXRlID0gcGFuZWxTZXNzaW9uPy50YWI7XG4gICAgaWYgKCFyb3V0ZSB8fCAhcGFuZWxUYWJSZXF1ZXN0QWxsb3dlZChyZXF1ZXN0KSkgcmV0dXJuIHsgZXZlbnQ6ICdlcnJvcicsIGVycm9yOiAnUGFuZWw6INC30LDQv9GA0L7RgSDQvtGC0LrQu9C+0L3RkdC9JyB9O1xuICAgIGNvbnN0IGN1cnJlbnQgPSBhd2FpdCBjaHJvbWUudGFicy5nZXQocm91dGUuaWQpLmNhdGNoKCgpID0+IG51bGwpO1xuICAgIGlmICghcGFuZWxUYWJVcmwoY3VycmVudD8udXJsKSB8fCBzaWduYWwuYWJvcnRlZCkgcmV0dXJuIHsgZXZlbnQ6IHNpZ25hbC5hYm9ydGVkID8gJ2Fib3J0JyA6ICdlcnJvcicsIGVycm9yOiAnUGFuZWw6INCy0LrQu9Cw0LTQutCwINC30LDQutGA0YvRgtCwINC40LvQuCDQuNC30LzQtdC90LXQvdCwLiDQn9C+0LLRgtC+0YDQuNGC0LUg0L/RgNC+0LLQtdGA0LrRgyBwYW5lbC4nIH07XG4gICAgY29uc3QgcmVwbHkgPSBhd2FpdCBwYW5lbFRhYk1lc3NhZ2Uocm91dGUuaWQsIHsgb3BlcmF0aW9uOiAncmVxdWVzdCcsIGluc3RhbmNlOiByb3V0ZS5pbnN0YW5jZSwgcmVxdWVzdCB9LCBzaWduYWwpO1xuICAgIGlmIChzaWduYWwuYWJvcnRlZCkgcmV0dXJuIHsgZXZlbnQ6ICdhYm9ydCcgfTtcbiAgICBjb25zdCBhZnRlciA9IGF3YWl0IGNocm9tZS50YWJzLmdldChyb3V0ZS5pZCkuY2F0Y2goKCkgPT4gbnVsbCk7XG4gICAgaWYgKCFyZXBseT8ub2sgfHwgcmVwbHkuaW5zdGFuY2UgIT09IHJvdXRlLmluc3RhbmNlIHx8ICFwYW5lbFRhYlVybChhZnRlcj8udXJsKSB8fCByZXBseS5yZXN1bHQ/LmV2ZW50ICE9PSAnbG9hZCdcbiAgICAgICAgfHwgIU51bWJlci5pc0ludGVnZXIocmVwbHkucmVzdWx0LnJlc3BvbnNlPy5zdGF0dXMpIHx8IHJlcGx5LnJlc3VsdC5yZXNwb25zZT8uZmluYWxVcmwgIT09IHJlcXVlc3QudXJsKSB7XG4gICAgICAgIGlmIChwYW5lbFNlc3Npb24/LnRhYiA9PT0gcm91dGUpIHBhbmVsU2Vzc2lvbiA9IG51bGw7XG4gICAgICAgIG1lbWNoYXREZWJ1Z1JlY29yZCh7IGxldmVsOiAnZXJyb3InLCBzY29wZTogJ3BhbmVsJywgZXZlbnQ6ICdzZXNzaW9uLWxvc3QnLCBkZXRhaWw6IHsgcmVhc29uOiAnY29udGV4dCcgfSB9LCAnd29ya2VyJyk7XG4gICAgICAgIHJldHVybiB7IGV2ZW50OiAnZXJyb3InLCBlcnJvcjogJ1BhbmVsOiDQutC+0L3RgtC10LrRgdGCINCy0LrQu9Cw0LTQutC4INC40LfQvNC10L3QuNC70YHRjy4g0J3QsNC20LzQuNGC0LUgcGFuZWwg0LTQu9GPINC/0L7QstGC0L7RgNC90L7QuSDQv9GA0L7QstC10YDQutC4LicgfTtcbiAgICB9XG4gICAgcmV0dXJuIHJlcGx5LnJlc3VsdDtcbn1cblxuZnVuY3Rpb24gc3RhcnRQYW5lbFNlc3Npb25GbGlnaHQoZm9yY2UpIHtcbiAgICAvLyBBIHF1ZXVlZCBub3JtYWwgZmxpZ2h0IG1heSBoYXZlIHBvcHVsYXRlZCB0aGUgY2FjaGUgc2luY2UgZm9yY2Ugd2FzIHJlcXVlc3RlZC5cbiAgICBpZiAoZm9yY2UpIHBhbmVsU2Vzc2lvbiA9IG51bGw7XG4gICAgY29uc3QgZmxpZ2h0ID0geyBwcm9taXNlOiBudWxsIH07XG4gICAgZmxpZ2h0LnByb21pc2UgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgICBjb25zdCBjb250cm9sbGVyID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICAgICAgICBjb25zdCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4gY29udHJvbGxlci5hYm9ydCgpLCBQQU5FTF9TRVNTSU9OX1RJTUVPVVQpO1xuICAgICAgICBjb25zdCBmYWlsdXJlID0gYXN5bmMgKHJlYXNvbiwgZXJyb3IpID0+IHtcbiAgICAgICAgICAgIG1lbWNoYXREZWJ1Z1JlY29yZCh7IGxldmVsOiAnZXJyb3InLCBzY29wZTogJ3BhbmVsJywgZXZlbnQ6ICdzZXNzaW9uLWZhaWxlZCcsIGRldGFpbDogeyByZWFzb24gfSB9LCAnd29ya2VyJyk7XG4gICAgICAgICAgICByZXR1cm4gKGF3YWl0IHJlY292ZXJQYW5lbEZyb21UYWIoY29udHJvbGxlci5zaWduYWwpKSB8fCB7IG9rOiBmYWxzZSwgcmVhc29uLCBlcnJvciB9O1xuICAgICAgICB9O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXdhaXQgcnVsZXNSZWFkeTtcbiAgICAgICAgICAgIGlmIChydWxlRmFpbHVyZSB8fCBjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkKSB0aHJvdyBuZXcgRXJyb3IoJ1BhbmVsIHVuYXZhaWxhYmxlJyk7XG4gICAgICAgICAgICBjb25zdCByZXNwb25zZSA9IGF3YWl0IGZldGNoKCdodHRwczovL3BhbmVsLmhhdGlrby5ydS9wcm9kdWN0cycsIHtcbiAgICAgICAgICAgICAgICBtZXRob2Q6ICdHRVQnLCBoZWFkZXJzOiB7IEFjY2VwdDogJ3RleHQvaHRtbCcgfSwgY3JlZGVudGlhbHM6ICdpbmNsdWRlJyxcbiAgICAgICAgICAgICAgICBjYWNoZTogJ25vLXN0b3JlJywgcmVkaXJlY3Q6ICdmb2xsb3cnLCBzaWduYWw6IGNvbnRyb2xsZXIuc2lnbmFsXG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIGNvbnN0IGZpbmFsVXJsID0gbmV3IFVSTChyZXNwb25zZS51cmwgfHwgJ2h0dHBzOi8vcGFuZWwuaGF0aWtvLnJ1L3Byb2R1Y3RzJyk7XG4gICAgICAgICAgICBpZiAoZmluYWxVcmwub3JpZ2luICE9PSAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUnIHx8ICEvXlxcL3Byb2R1Y3RzXFwvPyQvLnRlc3QoZmluYWxVcmwucGF0aG5hbWUpXG4gICAgICAgICAgICAgICAgfHwgcmVzcG9uc2Uuc3RhdHVzIDwgMjAwIHx8IHJlc3BvbnNlLnN0YXR1cyA+PSAzMDApIHtcbiAgICAgICAgICAgICAgICByZXR1cm4gYXdhaXQgZmFpbHVyZSgnYXV0aCcsICdQYW5lbDog0YTQvtC90L7QstGL0Lkg0LLRhdC+0LQg0L3QtdC00L7RgdGC0YPQv9C10L0uINCe0YLQutGA0L7QudGC0LUg0LDQstGC0L7RgNC40LfQvtCy0LDQvdC90YPRjiBwYW5lbC5oYXRpa28ucnUg0LIg0Y3RgtC+0Lwg0L/RgNC+0YTQuNC70LUg0Lgg0L3QsNC20LzQuNGC0LUgcGFuZWwuJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCB0b2tlbiA9IGV4dHJhY3RQYW5lbFNlc3Npb25Ub2tlbihhd2FpdCByZXNwb25zZS50ZXh0KCkpO1xuICAgICAgICAgICAgaWYgKCF0b2tlbiB8fCBjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkKSByZXR1cm4gYXdhaXQgZmFpbHVyZSgnYXV0aCcsICdQYW5lbDog0L3QtSDRg9C00LDQu9C+0YHRjCDQv9C+0LTRgtCy0LXRgNC00LjRgtGMINCy0YXQvtC0LiDQntGC0LrRgNC+0LnRgtC1IHBhbmVsLmhhdGlrby5ydSDQuCDQvdCw0LbQvNC40YLQtSBwYW5lbC4nKTtcbiAgICAgICAgICAgIC8vIExhcmF2ZWwgaXNzdWVzIENTUkYgZXZlbiBmb3IgYW5vbnltb3VzIGxvZ2luIHBhZ2VzLiBDb25maXJtIGFjY2Vzc1xuICAgICAgICAgICAgLy8gdG8gYW4gYWN0dWFsIHByb3RlY3RlZCByZWFkLW9ubHkgQVBJIHdpdGggdGhlIHNhbWUgYnJvd3NlciBjb29raWVzLlxuICAgICAgICAgICAgY29uc3QgYXV0aCA9IGF3YWl0IGZldGNoKCdodHRwczovL3BhbmVsLmhhdGlrby5ydS9hcGkvZmlsdGVyL2NvbnRleHQnLCB7XG4gICAgICAgICAgICAgICAgbWV0aG9kOiAnR0VUJywgaGVhZGVyczogeyBBY2NlcHQ6ICdhcHBsaWNhdGlvbi9qc29uJywgJ1gtUmVxdWVzdGVkLVdpdGgnOiAnWE1MSHR0cFJlcXVlc3QnIH0sXG4gICAgICAgICAgICAgICAgY3JlZGVudGlhbHM6ICdpbmNsdWRlJywgY2FjaGU6ICduby1zdG9yZScsIHJlZGlyZWN0OiAnZm9sbG93Jywgc2lnbmFsOiBjb250cm9sbGVyLnNpZ25hbFxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICBjb25zdCBhdXRoVXJsID0gbmV3IFVSTChhdXRoLnVybCB8fCAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUvYXBpL2ZpbHRlci9jb250ZXh0Jyk7XG4gICAgICAgICAgICBpZiAoYXV0aC5zdGF0dXMgPCAyMDAgfHwgYXV0aC5zdGF0dXMgPj0gMzAwIHx8IGF1dGhVcmwub3JpZ2luICE9PSAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUnXG4gICAgICAgICAgICAgICAgfHwgYXV0aFVybC5wYXRobmFtZSAhPT0gJy9hcGkvZmlsdGVyL2NvbnRleHQnIHx8ICEvYXBwbGljYXRpb25cXC9qc29uL2kudGVzdChhdXRoLmhlYWRlcnMuZ2V0KCdjb250ZW50LXR5cGUnKSB8fCAnJykpIHtcbiAgICAgICAgICAgICAgICBwYW5lbFNlc3Npb24gPSBudWxsO1xuICAgICAgICAgICAgICAgIHJldHVybiBhd2FpdCBmYWlsdXJlKGF1dGguc3RhdHVzID49IDUwMCA/ICduZXR3b3JrJyA6ICdhdXRoJywgJ1BhbmVsOiDQvdC10YIg0LTQvtGB0YLRg9C/0LAg0LogQVBJLiDQntGC0LrRgNC+0LnRgtC1INCw0LLRgtC+0YDQuNC30L7QstCw0L3QvdGD0Y4gcGFuZWwuaGF0aWtvLnJ1INC4INC90LDQttC80LjRgtC1IHBhbmVsLicpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgcHJvb2YgPSBhd2FpdCBhdXRoLmpzb24oKTtcbiAgICAgICAgICAgIGlmICghcHJvb2YgfHwgdHlwZW9mIHByb29mICE9PSAnb2JqZWN0JyB8fCBjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkKSB0aHJvdyBFcnJvcignSW52YWxpZCBQYW5lbCBhdXRoIHByb29mJyk7XG4gICAgICAgICAgICBwYW5lbFNlc3Npb24gPSB7IHRva2VuLCBzYXZlZEF0OiBEYXRlLm5vdygpIH07XG4gICAgICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgdG9rZW4gfTtcbiAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgICByZXR1cm4gYXdhaXQgZmFpbHVyZSgnbmV0d29yaycsICdQYW5lbDog0L3QtSDRg9C00LDQu9C+0YHRjCDQv9GA0L7QstC10YDQuNGC0Ywg0LLRhdC+0LQuINCf0YDQvtCy0LXRgNGM0YLQtSDRgdC+0LXQtNC40L3QtdC90LjQtSDQuCDQvtGC0LrRgNGL0YLRg9GOINCy0LrQu9Cw0LTQutGDIHBhbmVsLmhhdGlrby5ydS4nKTtcbiAgICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgICAgIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgICBpZiAoZm9yY2UpIHtcbiAgICAgICAgICAgICAgICBpZiAoZm9yY2VkUGFuZWxTZXNzaW9uRmxpZ2h0ID09PSBmbGlnaHQpIGZvcmNlZFBhbmVsU2Vzc2lvbkZsaWdodCA9IG51bGw7XG4gICAgICAgICAgICB9IGVsc2UgaWYgKG5vcm1hbFBhbmVsU2Vzc2lvbkZsaWdodCA9PT0gZmxpZ2h0KSBub3JtYWxQYW5lbFNlc3Npb25GbGlnaHQgPSBudWxsO1xuICAgICAgICB9XG4gICAgfSkoKTtcbiAgICBpZiAoZm9yY2UpIGZvcmNlZFBhbmVsU2Vzc2lvbkZsaWdodCA9IGZsaWdodDtcbiAgICBlbHNlIG5vcm1hbFBhbmVsU2Vzc2lvbkZsaWdodCA9IGZsaWdodDtcbiAgICByZXR1cm4gZmxpZ2h0LnByb21pc2U7XG59XG5cbmZ1bmN0aW9uIGdldFBhbmVsU2Vzc2lvbihmb3JjZSkge1xuICAgIGlmIChmb3JjZSkgcGFuZWxTZXNzaW9uID0gbnVsbDtcbiAgICBpZiAoZm9yY2VkUGFuZWxTZXNzaW9uRmxpZ2h0KSByZXR1cm4gZm9yY2VkUGFuZWxTZXNzaW9uRmxpZ2h0LnByb21pc2U7XG4gICAgaWYgKHF1ZXVlZFBhbmVsU2Vzc2lvbkZsaWdodCkgcmV0dXJuIHF1ZXVlZFBhbmVsU2Vzc2lvbkZsaWdodC5wcm9taXNlO1xuICAgIGlmIChmb3JjZSAmJiBub3JtYWxQYW5lbFNlc3Npb25GbGlnaHQpIHtcbiAgICAgICAgY29uc3QgcXVldWVkID0geyBwcm9taXNlOiBudWxsIH07XG4gICAgICAgIHF1ZXVlZC5wcm9taXNlID0gKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIHRyeSB7IGF3YWl0IG5vcm1hbFBhbmVsU2Vzc2lvbkZsaWdodC5wcm9taXNlOyB9XG4gICAgICAgICAgICBmaW5hbGx5IHtcbiAgICAgICAgICAgICAgICBpZiAocXVldWVkUGFuZWxTZXNzaW9uRmxpZ2h0ID09PSBxdWV1ZWQpIHF1ZXVlZFBhbmVsU2Vzc2lvbkZsaWdodCA9IG51bGw7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByZXR1cm4gc3RhcnRQYW5lbFNlc3Npb25GbGlnaHQodHJ1ZSk7XG4gICAgICAgIH0pKCk7XG4gICAgICAgIHF1ZXVlZFBhbmVsU2Vzc2lvbkZsaWdodCA9IHF1ZXVlZDtcbiAgICAgICAgcmV0dXJuIHF1ZXVlZC5wcm9taXNlO1xuICAgIH1cbiAgICBpZiAoIWZvcmNlICYmIHBhbmVsU2Vzc2lvbiAmJiBEYXRlLm5vdygpIC0gcGFuZWxTZXNzaW9uLnNhdmVkQXQgPCBQQU5FTF9TRVNTSU9OX1RUTCkgcmV0dXJuIFByb21pc2UucmVzb2x2ZSh7IG9rOiB0cnVlLCB0b2tlbjogcGFuZWxTZXNzaW9uLnRva2VuIH0pO1xuICAgIGlmICghZm9yY2UgJiYgbm9ybWFsUGFuZWxTZXNzaW9uRmxpZ2h0KSByZXR1cm4gbm9ybWFsUGFuZWxTZXNzaW9uRmxpZ2h0LnByb21pc2U7XG4gICAgcmV0dXJuIHN0YXJ0UGFuZWxTZXNzaW9uRmxpZ2h0KGZvcmNlKTtcbn1cbiIsIi8vIEV4dGVuc2lvbi1vd25lZCBwcmVzZW50YXRpb24uIE5vIHNpdGUgRE9NLCB0b2tlbnMsIG9yIGNvbnRlbnQtdGFiIGF1ZGlvLlxuY29uc3QgT1JERVJfTk9USUZJQ0FUSU9OX0lEID0gJ21lbWNoYXQtb3JkZXJzJztcbmNvbnN0IE9SREVSX05PVElGSUNBVElPTl9FWFBJUlkgPSAnbWVtY2hhdC1vcmRlci1ub3RpZmljYXRpb24tZXhwaXJlJztcbmZ1bmN0aW9uIG9yZGVyQmVhckljb24oc2l6ZSkge1xuICAgIGNvbnN0IGNhbnZhcyA9IG5ldyBPZmZzY3JlZW5DYW52YXMoc2l6ZSwgc2l6ZSksIGN0eCA9IGNhbnZhcy5nZXRDb250ZXh0KCcyZCcpLCBzID0gc2l6ZSAvIDMyO1xuICAgIGNvbnN0IG92YWwgPSAoeCwgeSwgcngsIHJ5LCBjb2xvcikgPT4geyBjdHguZmlsbFN0eWxlID0gY29sb3I7IGN0eC5iZWdpblBhdGgoKTsgY3R4LmVsbGlwc2UoeCAqIHMsIHkgKiBzLCByeCAqIHMsIHJ5ICogcywgMCwgMCwgTWF0aC5QSSAqIDIpOyBjdHguZmlsbCgpOyB9O1xuICAgIG92YWwoNywgNywgNiwgNiwgJyM3MTNmMmEnKTsgb3ZhbCgyNSwgNywgNiwgNiwgJyM3MTNmMmEnKTtcbiAgICBvdmFsKDcsIDcsIDMsIDMsICcjZDhhYTc4Jyk7IG92YWwoMjUsIDcsIDMsIDMsICcjZDhhYTc4Jyk7XG4gICAgb3ZhbCgxNiwgMTgsIDE0LCAxMywgJyM5ODYyM2InKTtcbiAgICBvdmFsKDE2LCAyNCwgOCwgNiwgJyNlZGM5OWInKTtcbiAgICBvdmFsKDEwLCAxNywgMiwgMi41LCAnIzIzMTUwZScpOyBvdmFsKDIyLCAxNywgMiwgMi41LCAnIzIzMTUwZScpO1xuICAgIG92YWwoMTYsIDIyLCAzLCAyLCAnIzIzMTUwZScpOyBvdmFsKDE2LCAyNiwgMiwgMSwgJyM3MTNmMmEnKTtcbiAgICByZXR1cm4gY3R4LmdldEltYWdlRGF0YSgwLCAwLCBzaXplLCBzaXplKTtcbn1cbmFzeW5jIGZ1bmN0aW9uIG9yZGVyVXBkYXRlSWNvbigpIHtcbiAgICBpZiAoIWNocm9tZS5hY3Rpb24/LnNldEljb24pIHJldHVybjtcbiAgICBjb25zdCBlbmFibGVkID0gb3JkZXJDb25maWc/LnNldHRpbmdzLmVuYWJsZWQgPT09IHRydWU7XG4gICAgYXdhaXQgY2hyb21lLmFjdGlvbi5zZXRJY29uKGVuYWJsZWQgPyB7IGltYWdlRGF0YTogeyAxNjogb3JkZXJCZWFySWNvbigxNiksIDMyOiBvcmRlckJlYXJJY29uKDMyKSB9IH0gOiB7IHBhdGg6ICdpY29uLnBuZycgfSk7XG4gICAgYXdhaXQgY2hyb21lLmFjdGlvbi5zZXRUaXRsZSh7IHRpdGxlOiBlbmFibGVkID8gJ/CfkLsg0J7Qv9C+0LLQtdGJ0LDRgtC10LvRjCDQstC60LvRjtGH0ZHQvSDCtyDQntGC0LrRgNGL0YLRjCDQsdC+0LrQvtCy0YPRjiDQv9Cw0L3QtdC70YwgTWVtY2hhdCcgOiAn0J7RgtC60YDRi9GC0Ywg0JzQtdC80YfQsNGCINCyINCx0L7QutC+0LLQvtC5INC/0LDQvdC10LvQuCcgfSk7XG59XG5sZXQgb3JkZXJBdWRpb0NyZWF0aW5nID0gbnVsbDtcbmxldCBvcmRlckF1ZGlvR2VuZXJhdGlvbiA9IDA7XG5hc3luYyBmdW5jdGlvbiBvcmRlclN0b3BBdWRpbygpIHtcbiAgICBvcmRlckF1ZGlvR2VuZXJhdGlvbisrO1xuICAgIGlmICghY2hyb21lLnJ1bnRpbWUuZ2V0Q29udGV4dHMpIHJldHVybjtcbiAgICBjb25zdCBjb250ZXh0cyA9IGF3YWl0IGNocm9tZS5ydW50aW1lLmdldENvbnRleHRzKHsgY29udGV4dFR5cGVzOiBbJ09GRlNDUkVFTl9ET0NVTUVOVCddLCBkb2N1bWVudFVybHM6IFtjaHJvbWUucnVudGltZS5nZXRVUkwoJ29mZnNjcmVlbi5odG1sJyldIH0pO1xuICAgIGlmIChjb250ZXh0cy5sZW5ndGgpIGF3YWl0IGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHsgdGFyZ2V0OiAnbWVtY2hhdC1vZmZzY3JlZW4nLCB0eXBlOiAnbWVtY2hhdDphdWRpby1zdG9wJyB9KTtcbn1cbmFzeW5jIGZ1bmN0aW9uIG9yZGVyRW5zdXJlQXVkaW8oKSB7XG4gICAgaWYgKG9yZGVyQXVkaW9DcmVhdGluZykgcmV0dXJuIG9yZGVyQXVkaW9DcmVhdGluZztcbiAgICBvcmRlckF1ZGlvQ3JlYXRpbmcgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgICBjb25zdCBjb250ZXh0cyA9IGF3YWl0IGNocm9tZS5ydW50aW1lLmdldENvbnRleHRzKHsgY29udGV4dFR5cGVzOiBbJ09GRlNDUkVFTl9ET0NVTUVOVCddLCBkb2N1bWVudFVybHM6IFtjaHJvbWUucnVudGltZS5nZXRVUkwoJ29mZnNjcmVlbi5odG1sJyldIH0pO1xuICAgICAgICBpZiAoIWNvbnRleHRzLmxlbmd0aCkgYXdhaXQgY2hyb21lLm9mZnNjcmVlbi5jcmVhdGVEb2N1bWVudCh7IHVybDogJ29mZnNjcmVlbi5odG1sJywgcmVhc29uczogWydBVURJT19QTEFZQkFDSyddLCBqdXN0aWZpY2F0aW9uOiAnT25lIHNoYXJlZCBNZW1jaGF0IG9yZGVyIGFsYXJtLCBpbmRlcGVuZGVudCBvZiBvcGVuIE1veVNrbGFkIHRhYnMuJyB9KTtcbiAgICB9KSgpLmZpbmFsbHkoKCkgPT4geyBvcmRlckF1ZGlvQ3JlYXRpbmcgPSBudWxsOyB9KTtcbiAgICByZXR1cm4gb3JkZXJBdWRpb0NyZWF0aW5nO1xufVxuYXN5bmMgZnVuY3Rpb24gb3JkZXJQbGF5QXVkaW8oaXNDdXJyZW50ID0gKCkgPT4gdHJ1ZSkge1xuICAgIGNvbnN0IGdlbmVyYXRpb24gPSBvcmRlckF1ZGlvR2VuZXJhdGlvbjtcbiAgICBhd2FpdCBvcmRlckVuc3VyZUF1ZGlvKCk7XG4gICAgaWYgKCFpc0N1cnJlbnQoKSB8fCBnZW5lcmF0aW9uICE9PSBvcmRlckF1ZGlvR2VuZXJhdGlvbikgcmV0dXJuO1xuICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0YXJnZXQ6ICdtZW1jaGF0LW9mZnNjcmVlbicsIHR5cGU6ICdtZW1jaGF0OmF1ZGlvLXBsYXknIH0pO1xuICAgIGlmICghcmVzcG9uc2U/Lm9rKSB0aHJvdyBFcnJvcign0JfQstGD0Log0YDQsNGB0YjQuNGA0LXQvdC40Y8g0L3QtdC00L7RgdGC0YPQv9C10L0nKTtcbn1cbmFzeW5jIGZ1bmN0aW9uIG9yZGVyUHJlc2VudFJlc3VsdChyZXN1bHQsIGNvbmZpZywgY29udHJvbGxlcikge1xuICAgIGNvbnN0IGN1cnJlbnQgPSAoKSA9PiBjb25maWcgPT09IG9yZGVyQ29uZmlnICYmIGNvbmZpZy5zZXR0aW5ncy5lbmFibGVkICYmICFjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkO1xuICAgIGlmICghcmVzdWx0Lm9yZGVycy5sZW5ndGggfHwgIWN1cnJlbnQoKSkgcmV0dXJuIFtdO1xuICAgIGNvbnN0IG5vdGlmeSA9IGFzeW5jICgpID0+IHtcbiAgICAgICAgY29uc3QgcGVybWlzc2lvbiA9IGF3YWl0IGNocm9tZS5ub3RpZmljYXRpb25zLmdldFBlcm1pc3Npb25MZXZlbCgpO1xuICAgICAgICBpZiAoIWN1cnJlbnQoKSkgcmV0dXJuO1xuICAgICAgICBpZiAocGVybWlzc2lvbiAhPT0gJ2dyYW50ZWQnKSB0aHJvdyBFcnJvcign0KPQstC10LTQvtC80LvQtdC90LjRjyDQvtGC0LrQu9GO0YfQtdC90Ysg0LIg0LHRgNCw0YPQt9C10YDQtScpO1xuICAgICAgICBjb25zdCBvcmRlcnMgPSByZXN1bHQub3JkZXJzO1xuICAgICAgICBhd2FpdCBjaHJvbWUubm90aWZpY2F0aW9ucy5jcmVhdGUoT1JERVJfTk9USUZJQ0FUSU9OX0lELCB7IHR5cGU6ICdiYXNpYycsIGljb25Vcmw6ICdpY29uLnBuZycsXG4gICAgICAgICAgICB0aXRsZTogJ/CfkLsgTWVtY2hhdCDCtyDQl9Cw0LrQsNC30Ys6ICcgKyBvcmRlcnMubGVuZ3RoLFxuICAgICAgICAgICAgbWVzc2FnZTogb3JkZXJzLnNsaWNlKDAsIDMpLm1hcChpdGVtID0+IFN0cmluZyhpdGVtLm5hbWUpLnNsaWNlKDAsIDgwKSArICcgwrcgJyArIFN0cmluZyhpdGVtLm9yZ2FuaXphdGlvbk5hbWUpLnNsaWNlKDAsIDgwKSkuam9pbignXFxuJykgKyAocmVzdWx0LnBhcnRpYWwgPyAnXFxu4pqgINCe0L/RgNC+0YEg0L3QtdC/0L7Qu9C90YvQuScgOiAnJyksXG4gICAgICAgICAgICBwcmlvcml0eTogMCwgc2lsZW50OiB0cnVlLCByZXF1aXJlSW50ZXJhY3Rpb246IGNvbmZpZy5zZXR0aW5ncy50b2FzdER1cmF0aW9uTWludXRlcyA9PT0gMCB9KTtcbiAgICAgICAgaWYgKCFjdXJyZW50KCkpIHsgYXdhaXQgY2hyb21lLm5vdGlmaWNhdGlvbnMuY2xlYXIoT1JERVJfTk9USUZJQ0FUSU9OX0lEKTsgcmV0dXJuOyB9XG4gICAgICAgIGlmIChjb25maWcuc2V0dGluZ3MudG9hc3REdXJhdGlvbk1pbnV0ZXMgPiAwKSBhd2FpdCBjaHJvbWUuYWxhcm1zLmNyZWF0ZShPUkRFUl9OT1RJRklDQVRJT05fRVhQSVJZLCB7IHdoZW46IERhdGUubm93KCkgKyBjb25maWcuc2V0dGluZ3MudG9hc3REdXJhdGlvbk1pbnV0ZXMgKiA2MDAwMCB9KTtcbiAgICAgICAgZWxzZSBhd2FpdCBjaHJvbWUuYWxhcm1zLmNsZWFyKE9SREVSX05PVElGSUNBVElPTl9FWFBJUlkpO1xuICAgIH07XG4gICAgY29uc3QgdGFza3MgPSBbbm90aWZ5KCldO1xuICAgIGlmIChjb25maWcuc2V0dGluZ3Muc291bmRFbmFibGVkKSB0YXNrcy5wdXNoKG9yZGVyUGxheUF1ZGlvKGN1cnJlbnQpKTtcbiAgICBjb25zdCBvdXRjb21lcyA9IGF3YWl0IFByb21pc2UuYWxsU2V0dGxlZCh0YXNrcyk7XG4gICAgcmV0dXJuIG91dGNvbWVzLmZsYXRNYXAoKGl0ZW0sIGluZGV4KSA9PiBpdGVtLnN0YXR1cyA9PT0gJ3JlamVjdGVkJyA/IFtpbmRleCA9PT0gMCA/ICfQodC40YHRgtC10LzQvdGL0LUg0YPQstC10LTQvtC80LvQtdC90LjRjyDQvdC10LTQvtGB0YLRg9C/0L3RiycgOiAn0JfQstGD0Log0YDQsNGB0YjQuNGA0LXQvdC40Y8g0L3QtdC00L7RgdGC0YPQv9C10L0nXSA6IFtdKTtcbn1cbmlmIChjaHJvbWUubm90aWZpY2F0aW9ucz8ub25DbGlja2VkKSBjaHJvbWUubm90aWZpY2F0aW9ucy5vbkNsaWNrZWQuYWRkTGlzdGVuZXIoaWQgPT4ge1xuICAgIGlmIChpZCAhPT0gT1JERVJfTk9USUZJQ0FUSU9OX0lEKSByZXR1cm47XG4gICAgY2hyb21lLnRhYnMuY3JlYXRlKHsgdXJsOiAnaHR0cHM6Ly9vbmxpbmUubW95c2tsYWQucnUvYXBwLyNjdXN0b21lcm9yZGVyJywgYWN0aXZlOiB0cnVlIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICBjaHJvbWUubm90aWZpY2F0aW9ucy5jbGVhcihpZCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIGNocm9tZS5hbGFybXMuY2xlYXIoT1JERVJfTk9USUZJQ0FUSU9OX0VYUElSWSkuY2F0Y2goKCkgPT4ge30pO1xufSk7XG4iLCIvLyBTaGFyZWQgb3JkZXIgcG9sbGluZyBpcyBpbmRlcGVuZGVudCBvZiB0aGUgbGlmZXRpbWUvbnVtYmVyIG9mIGNvbnRlbnQgdGFicy5cbi8vIFNlc3Npb24gc3RvcmFnZSBpcyBleHRlbnNpb24tcHJpdmF0ZTsgYmVhcmVyIG5ldmVyIGVudGVycyBhIGJyb2FkY2FzdCBvciBsb2dzLlxuY29uc3QgT1JERVJfU0VTU0lPTl9LRVkgPSAnbWVtY2hhdE9yZGVyU2VydmljZV92MSc7XG5sZXQgb3JkZXJDb25maWcgPSBudWxsO1xubGV0IG9yZGVyU3Vic2NyaWJlcnMgPSBuZXcgU2V0KCk7XG5sZXQgb3JkZXJSZXZpc2lvbiA9IDA7XG5sZXQgb3JkZXJGbGlnaHQgPSBudWxsO1xubGV0IG9yZGVyQ29udHJvbGxlciA9IG51bGw7XG5sZXQgb3JkZXJMYXN0UmVzdWx0ID0gbnVsbDtcbmxldCBvcmRlckNvbmZpZ0NoYWluID0gUHJvbWlzZS5yZXNvbHZlKCk7XG5mdW5jdGlvbiBvcmRlck11dGF0ZShjYWxsYmFjaykge1xuICAgIGNvbnN0IG5leHQgPSBvcmRlckNvbmZpZ0NoYWluLnRoZW4oY2FsbGJhY2spO1xuICAgIG9yZGVyQ29uZmlnQ2hhaW4gPSBuZXh0LmNhdGNoKCgpID0+IHt9KTtcbiAgICByZXR1cm4gbmV4dDtcbn1cbmNvbnN0IG9yZGVyUmVhZHkgPSAoYXN5bmMgKCkgPT4ge1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHNhdmVkID0gKGF3YWl0IGNocm9tZS5zdG9yYWdlLnNlc3Npb24uZ2V0KE9SREVSX1NFU1NJT05fS0VZKSlbT1JERVJfU0VTU0lPTl9LRVldO1xuICAgICAgICBpZiAoc2F2ZWQpIHsgb3JkZXJDb25maWcgPSBzYXZlZC5jb25maWc7IG9yZGVyUmV2aXNpb24gPSBzYXZlZC5yZXZpc2lvbiB8fCAwOyBvcmRlclN1YnNjcmliZXJzID0gbmV3IFNldChzYXZlZC5zdWJzY3JpYmVycyB8fCBbXSk7IH1cbiAgICAgICAgYXdhaXQgb3JkZXJVcGRhdGVJY29uKCk7XG4gICAgfSBjYXRjaCB7IC8qIENvbmZpZ3VyZSBtdXN0IHN1Y2Nlc3NmdWxseSBwZXJzaXN0IGJlZm9yZSBlbmFibGluZyBwb2xsaW5nLiAqLyB9XG59KSgpO1xuZnVuY3Rpb24gb3JkZXJQdWJsaWNDb25maWcoKSB7XG4gICAgcmV0dXJuIHsgb2s6IHRydWUsIHNldHRpbmdzOiBvcmRlckNvbmZpZz8uc2V0dGluZ3MsIHJldmlzaW9uOiBvcmRlclJldmlzaW9uIH07XG59XG5mdW5jdGlvbiBvcmRlclJlZmVyZW5jZSh2YWx1ZSwga2luZCkge1xuICAgIHJldHVybiB0eXBlb2YgdmFsdWUgPT09ICdzdHJpbmcnICYmIG5ldyBSZWdFeHAoJ15odHRwczovL2FwaVxcXFwubW95c2tsYWRcXFxcLnJ1L2FwaS9yZW1hcC8xXFxcXC4yL2VudGl0eS8nICsga2luZCArICcvW0EtWmEtejAtOS1dKyQnKS50ZXN0KHZhbHVlKTtcbn1cbmZ1bmN0aW9uIG9yZGVyU2V0dGluZ3MocmF3KSB7XG4gICAgY29uc3QgcmVmcyA9ICh2YWx1ZXMsIGtpbmQpID0+IHtcbiAgICAgICAgaWYgKCFBcnJheS5pc0FycmF5KHZhbHVlcykgfHwgIXZhbHVlcy5ldmVyeSh2YWx1ZSA9PiBvcmRlclJlZmVyZW5jZSh2YWx1ZSwga2luZCkpKSB0aHJvdyBFcnJvcignSW52YWxpZCByZWZlcmVuY2VzJyk7XG4gICAgICAgIHJldHVybiBbLi4ubmV3IFNldCh2YWx1ZXMpXTtcbiAgICB9O1xuICAgIHJldHVybiB7IGVuYWJsZWQ6IHJhdz8uZW5hYmxlZCAhPT0gZmFsc2UsIHNvdW5kRW5hYmxlZDogcmF3Py5zb3VuZEVuYWJsZWQgIT09IGZhbHNlLFxuICAgICAgICBpbnRlcnZhbE1pbnV0ZXM6IE1hdGgubWluKDE0NDAsIE1hdGgubWF4KDEsIE1hdGgucm91bmQoTnVtYmVyKHJhdz8uaW50ZXJ2YWxNaW51dGVzKSB8fCAxKSkpLFxuICAgICAgICB0b2FzdER1cmF0aW9uTWludXRlczogTWF0aC5taW4oMTQ0MCwgTWF0aC5tYXgoMCwgTWF0aC5yb3VuZChOdW1iZXIocmF3Py50b2FzdER1cmF0aW9uTWludXRlcykgfHwgMCkpKSxcbiAgICAgICAgb3JnYW5pemF0aW9uSHJlZnM6IHJlZnMocmF3Py5vcmdhbml6YXRpb25IcmVmcywgJ29yZ2FuaXphdGlvbicpLFxuICAgICAgICBzdGF0dXNIcmVmczogcmVmcyhyYXc/LnN0YXR1c0hyZWZzLCAnY3VzdG9tZXJvcmRlci9tZXRhZGF0YS9zdGF0ZXMnKSB9O1xufVxuYXN5bmMgZnVuY3Rpb24gb3JkZXJTZXRBbGFybSgpIHtcbiAgICBpZiAoIW9yZGVyQ29uZmlnPy5zZXR0aW5ncy5lbmFibGVkIHx8ICFvcmRlckNvbmZpZy5zZXR0aW5ncy5zb3VuZEVuYWJsZWQpIGF3YWl0IG9yZGVyU3RvcEF1ZGlvKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIGlmICghb3JkZXJDb25maWc/LnNldHRpbmdzLmVuYWJsZWQgJiYgY2hyb21lLm5vdGlmaWNhdGlvbnM/LmNsZWFyKSBhd2FpdCBjaHJvbWUubm90aWZpY2F0aW9ucy5jbGVhcihPUkRFUl9OT1RJRklDQVRJT05fSUQpLmNhdGNoKCgpID0+IHt9KTtcbiAgICAvLyBUb29sYmFyIHByZXNlbnRhdGlvbiBtdXN0IG5ldmVyIHByZXZlbnQgc2NoZWR1bGluZyBvciBwYXVzaW5nIHRoZSBzZXJ2aWNlLlxuICAgIGF3YWl0IG9yZGVyVXBkYXRlSWNvbigpLmNhdGNoKCgpID0+IHt9KTtcbiAgICBpZiAoIWNocm9tZS5hbGFybXMpIHJldHVybjtcbiAgICBpZiAoIW9yZGVyQ29uZmlnPy5zZXR0aW5ncy5lbmFibGVkKSBhd2FpdCBjaHJvbWUuYWxhcm1zLmNsZWFyKE9SREVSX05PVElGSUNBVElPTl9FWFBJUlkpO1xuICAgIGlmIChvcmRlckNvbmZpZz8uc2V0dGluZ3MuZW5hYmxlZCAmJiBvcmRlckNvbmZpZy5zZXR0aW5ncy5vcmdhbml6YXRpb25IcmVmcy5sZW5ndGggJiYgb3JkZXJDb25maWcuc2V0dGluZ3Muc3RhdHVzSHJlZnMubGVuZ3RoKSB7XG4gICAgICAgIGF3YWl0IGNocm9tZS5hbGFybXMuY3JlYXRlKCdtZW1jaGF0LW9yZGVycycsIHsgcGVyaW9kSW5NaW51dGVzOiBvcmRlckNvbmZpZy5zZXR0aW5ncy5pbnRlcnZhbE1pbnV0ZXMgfSk7XG4gICAgfSBlbHNlIGF3YWl0IGNocm9tZS5hbGFybXMuY2xlYXIoJ21lbWNoYXQtb3JkZXJzJyk7XG59XG5hc3luYyBmdW5jdGlvbiBjb25maWd1cmVPcmRlcnMobWVzc2FnZSwgc2VuZGVyKSB7XG4gICAgYXdhaXQgb3JkZXJSZWFkeTtcbiAgICBpZiAodHlwZW9mIG1lc3NhZ2UudG9rZW4gIT09ICdzdHJpbmcnIHx8ICFtZXNzYWdlLnRva2VuLnRyaW0oKSB8fCBtZXNzYWdlLnRva2VuLmxlbmd0aCA+IDQwOTYpIHRocm93IEVycm9yKCdJbnZhbGlkIHRva2VuJyk7XG4gICAgY29uc3Qgc2V0dGluZ3MgPSBvcmRlclNldHRpbmdzKG1lc3NhZ2Uuc2V0dGluZ3MpO1xuICAgIGNvbnN0IHVuY2hhbmdlZCA9IG9yZGVyQ29uZmlnPy50b2tlbiA9PT0gbWVzc2FnZS50b2tlbiAmJiBKU09OLnN0cmluZ2lmeShvcmRlckNvbmZpZy5zZXR0aW5ncykgPT09IEpTT04uc3RyaW5naWZ5KHNldHRpbmdzKTtcbiAgICBpZiAob3JkZXJDb25maWcgJiYgKG1lc3NhZ2UudXBkYXRlICE9PSB0cnVlIHx8IHVuY2hhbmdlZCkpIHtcbiAgICAgICAgaWYgKG9yZGVyQ29uZmlnLnRva2VuICE9PSBtZXNzYWdlLnRva2VuKSByZXR1cm4geyBvazogZmFsc2UsIHJldmlzaW9uOiBvcmRlclJldmlzaW9uLCBlcnJvcjogJ9CU0YDRg9Cz0L7QuSBCZWFyZXIg0LIg0YTQvtC90LUuINCh0L7RhdGA0LDQvdC40YLQtSDQvdCw0YHRgtGA0L7QudC60Lgg0Y/QstC90L4g0LTQu9GPINGB0LzQtdC90Ysg0LDQutC60LDRg9C90YLQsC4nIH07XG4gICAgICAgIGlmIChzZW5kZXIudGFiKSBvcmRlclN1YnNjcmliZXJzLmFkZChzZW5kZXIudGFiLmlkKTtcbiAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5zZXQoeyBbT1JERVJfU0VTU0lPTl9LRVldOiB7IGNvbmZpZzogb3JkZXJDb25maWcsIHJldmlzaW9uOiBvcmRlclJldmlzaW9uLCBzdWJzY3JpYmVyczogWy4uLm9yZGVyU3Vic2NyaWJlcnNdIH0gfSk7XG4gICAgICAgIGlmIChjaHJvbWUuYWxhcm1zPy5nZXQgJiYgIShhd2FpdCBjaHJvbWUuYWxhcm1zLmdldCgnbWVtY2hhdC1vcmRlcnMnKSkpIGF3YWl0IG9yZGVyU2V0QWxhcm0oKTtcbiAgICAgICAgcmV0dXJuIHsgLi4ub3JkZXJQdWJsaWNDb25maWcoKSwgcG9sbFJlcXVpcmVkOiBmYWxzZSB9O1xuICAgIH1cbiAgICBpZiAob3JkZXJDb25maWcgJiYgbWVzc2FnZS5yZXZpc2lvbiAhPT0gb3JkZXJSZXZpc2lvbikgcmV0dXJuIHsgLi4ub3JkZXJQdWJsaWNDb25maWcoKSwgb2s6IGZhbHNlLCBjb25mbGljdDogdHJ1ZSwgZXJyb3I6ICfQndCw0YHRgtGA0L7QudC60Lgg0LjQt9C80LXQvdC10L3RiyDQsiDQtNGA0YPQs9C+0Lkg0LLQutC70LDQtNC60LUuINCf0L7QstGC0L7RgNC40YLQtSDQuNC30LzQtdC90LXQvdC40LUuJyB9O1xuICAgIGNvbnN0IHN1YnNjcmliZXJzID0gb3JkZXJDb25maWc/LnRva2VuID09PSBtZXNzYWdlLnRva2VuID8gbmV3IFNldChvcmRlclN1YnNjcmliZXJzKSA6IG5ldyBTZXQoKTtcbiAgICBpZiAoc2VuZGVyLnRhYikgc3Vic2NyaWJlcnMuYWRkKHNlbmRlci50YWIuaWQpO1xuICAgIGNvbnN0IGNvbmZpZyA9IHsgdG9rZW46IG1lc3NhZ2UudG9rZW4sIHNldHRpbmdzLCBvcmdhbml6YXRpb25zOiAoQXJyYXkuaXNBcnJheShtZXNzYWdlLm9yZ2FuaXphdGlvbnMpID8gbWVzc2FnZS5vcmdhbml6YXRpb25zIDogW10pXG4gICAgICAgIC5maWx0ZXIoaXRlbSA9PiBzZXR0aW5ncy5vcmdhbml6YXRpb25IcmVmcy5pbmNsdWRlcyhpdGVtPy5ocmVmKSkubWFwKGl0ZW0gPT4gKHsgaHJlZjogaXRlbS5ocmVmLCBuYW1lOiBTdHJpbmcoaXRlbS5uYW1lIHx8ICcnKS5zbGljZSgwLCAzMDApIH0pKSB9O1xuICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLnNlc3Npb24uc2V0KHsgW09SREVSX1NFU1NJT05fS0VZXTogeyBjb25maWcsIHJldmlzaW9uOiBvcmRlclJldmlzaW9uICsgMSwgc3Vic2NyaWJlcnM6IFsuLi5zdWJzY3JpYmVyc10gfSB9KTtcbiAgICBvcmRlckNvbnRyb2xsZXI/LmFib3J0KCk7XG4gICAgb3JkZXJDb25maWcgPSBjb25maWc7IG9yZGVyU3Vic2NyaWJlcnMgPSBzdWJzY3JpYmVyczsgb3JkZXJSZXZpc2lvbisrOyBvcmRlckxhc3RSZXN1bHQgPSBudWxsO1xuICAgIGF3YWl0IG9yZGVyU2V0QWxhcm0oKTtcbiAgICByZXR1cm4geyAuLi5vcmRlclB1YmxpY0NvbmZpZygpLCBwb2xsUmVxdWlyZWQ6IHRydWUgfTtcbn1cbmFzeW5jIGZ1bmN0aW9uIG9yZGVyR2V0KHBhdGgsIGNvbmZpZywgY29udHJvbGxlcikge1xuICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgcGVyZm9ybVJlcXVlc3QoeyBpZDogJ2JhY2tncm91bmQtb3JkZXJzJywgcmVxdWVzdDoge1xuICAgICAgICB1cmw6ICdodHRwczovL2FwaS5tb3lza2xhZC5ydS9hcGkvcmVtYXAvMS4yJyArIHBhdGgsIG1ldGhvZDogJ0dFVCcsXG4gICAgICAgIGhlYWRlcnM6IHsgQXV0aG9yaXphdGlvbjogJ0JlYXJlciAnICsgY29uZmlnLnRva2VuLCBBY2NlcHQ6ICdhcHBsaWNhdGlvbi9qc29uO2NoYXJzZXQ9dXRmLTgnIH0sXG4gICAgICAgIGFub255bW91czogdHJ1ZSwgYmFja2dyb3VuZE9yZGVyOiB0cnVlXG4gICAgfSB9LCB7IHRhYjogeyBpZDogLTEgfSwgZnJhbWVJZDogMCB9LCBjb250cm9sbGVyLnNpZ25hbCk7XG4gICAgaWYgKGNvbnRyb2xsZXIuc2lnbmFsLmFib3J0ZWQgfHwgY29uZmlnICE9PSBvcmRlckNvbmZpZykgdGhyb3cgRXJyb3IoJ0NhbmNlbGxlZCcpO1xuICAgIGlmIChyZXNwb25zZS5ldmVudCAhPT0gJ2xvYWQnKSB0aHJvdyBFcnJvcign0J7RiNC40LHQutCwINGB0L7QtdC00LjQvdC10L3QuNGPINGBINCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICBjb25zdCBzdGF0dXMgPSByZXNwb25zZS5yZXNwb25zZS5zdGF0dXM7XG4gICAgaWYgKHN0YXR1cyA8IDIwMCB8fCBzdGF0dXMgPj0gMzAwKSB7IGNvbnN0IGVycm9yID0gRXJyb3IoJ9Cc0L7QudCh0LrQu9Cw0LQ6IEhUVFAgJyArIHN0YXR1cyk7IGVycm9yLnN0YXR1cyA9IHN0YXR1czsgdGhyb3cgZXJyb3I7IH1cbiAgICBsZXQgZGF0YTtcbiAgICB0cnkgeyBkYXRhID0gSlNPTi5wYXJzZShyZXNwb25zZS5yZXNwb25zZS5yZXNwb25zZVRleHQpOyB9IGNhdGNoIHsgdGhyb3cgRXJyb3IoJ9Cd0LXQutC+0YDRgNC10LrRgtC90YvQuSDQvtGC0LLQtdGCINCc0L7QudCh0LrQu9Cw0LQnKTsgfVxuICAgIGlmICghQXJyYXkuaXNBcnJheShkYXRhPy5yb3dzKSkgdGhyb3cgRXJyb3IoJ9Cd0LXQv9C+0LvQvdGL0Lkg0L7RgtCy0LXRgiDRgdC/0LjRgdC60LAg0LfQsNC60LDQt9C+0LInKTtcbiAgICByZXR1cm4gZGF0YTtcbn1cbmFzeW5jIGZ1bmN0aW9uIGRlbGl2ZXJPcmRlclJlc3VsdChyZXN1bHQsIGNvbmZpZywgY29udHJvbGxlciwgcmV2aXNpb24pIHtcbiAgICBpZiAoIWNocm9tZS50YWJzPy5xdWVyeSkgcmV0dXJuO1xuICAgIGNvbnN0IHRhYnMgPSBhd2FpdCBjaHJvbWUudGFicy5xdWVyeSh7fSk7XG4gICAgaWYgKGNvbmZpZyAhPT0gb3JkZXJDb25maWcgfHwgY29udHJvbGxlci5zaWduYWwuYWJvcnRlZCkgcmV0dXJuO1xuICAgIGNvbnN0IGNhbmRpZGF0ZXMgPSB0YWJzLmZpbHRlcih0YWIgPT4gb3JkZXJTdWJzY3JpYmVycy5oYXModGFiLmlkKSAmJiB0cnVzdGVkQ29udGVudFNlbmRlcih7IGlkOiBjaHJvbWUucnVudGltZS5pZCwgdGFiLCBmcmFtZUlkOiAwLCB1cmw6IHRhYi51cmwgfSkpO1xuICAgIGNhbmRpZGF0ZXMuc29ydCgoYSwgYikgPT4gTnVtYmVyKCEhYi5hY3RpdmUpIC0gTnVtYmVyKCEhYS5hY3RpdmUpKTtcbiAgICBmb3IgKGNvbnN0IHRhYiBvZiBjYW5kaWRhdGVzKSB7XG4gICAgICAgICAgICBpZiAoY29uZmlnICE9PSBvcmRlckNvbmZpZyB8fCBjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkKSByZXR1cm47XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgYWNrID0gYXdhaXQgY2hyb21lLnRhYnMuc2VuZE1lc3NhZ2UodGFiLmlkLCB7IHR5cGU6ICdtZW1jaGF0Om9yZGVycy1yZXN1bHQnLCByZXN1bHQsIHJldmlzaW9uLCBzZXR0aW5nczogY29uZmlnLnNldHRpbmdzIH0sIHsgZnJhbWVJZDogMCB9KTtcbiAgICAgICAgICAgIGlmIChhY2s/Lm9rKSByZXR1cm47XG4gICAgICAgIH0gY2F0Y2ggeyAvKiBUcnkgYW5vdGhlciBsaXZlIGNvbnRlbnQgd29ybGQsIG5vdCBldmVyeSB0YWIuICovIH1cbiAgICB9XG4gICAgZm9yIChjb25zdCBuYXRpdmUgb2YgbmF0aXZlUnVudGltZVNlc3Npb25zLnZhbHVlcygpKSB7XG4gICAgICAgIGlmIChuYXRpdmUub3JkZXJUb2tlbiAhPT0gY29uZmlnLnRva2VuIHx8IG5hdGl2ZS5vcmRlclJldmlzaW9uICE9PSByZXZpc2lvbiB8fCBjb25maWcgIT09IG9yZGVyQ29uZmlnIHx8IGNvbnRyb2xsZXIuc2lnbmFsLmFib3J0ZWQpIGNvbnRpbnVlO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgaWYgKCFhd2FpdCBwcml2YXRlU3RvcmFnZUNyZWRlbnRpYWxDdXJyZW50KG5hdGl2ZS5zZW5kZXIsICdCZWFyZXIgJyArIGNvbmZpZy50b2tlbikpIGNvbnRpbnVlO1xuICAgICAgICAgICAgY29uc3QgYWNrID0gYXdhaXQgbmF0aXZlUnVudGltZVJlcXVlc3QobmF0aXZlLCB7IHR5cGU6ICdtZW1jaGF0Om9yZGVycy1yZXN1bHQnLCByZXN1bHQsIHJldmlzaW9uLCBzZXR0aW5nczogY29uZmlnLnNldHRpbmdzIH0pO1xuICAgICAgICAgICAgaWYgKGFjaz8ub2spIHJldHVybjtcbiAgICAgICAgfSBjYXRjaCB7IC8qIEEgY2xvc2VkIG5hdGl2ZSBkb2N1bWVudCBpcyBub3QgYW5vdGhlciBzdWJzY3JpYmVyLiAqLyB9XG4gICAgfVxufVxuYXN5bmMgZnVuY3Rpb24gcG9sbE9yZGVycygpIHtcbiAgICBhd2FpdCBvcmRlclJlYWR5O1xuICAgIGF3YWl0IG9yZGVyQ29uZmlnQ2hhaW47XG4gICAgaWYgKG9yZGVyRmxpZ2h0KSByZXR1cm4gb3JkZXJGbGlnaHQ7XG4gICAgY29uc3QgY29uZmlnID0gb3JkZXJDb25maWc7XG4gICAgaWYgKCFjb25maWc/LnNldHRpbmdzLmVuYWJsZWQgfHwgIWNvbmZpZy5zZXR0aW5ncy5vcmdhbml6YXRpb25IcmVmcy5sZW5ndGggfHwgIWNvbmZpZy5zZXR0aW5ncy5zdGF0dXNIcmVmcy5sZW5ndGgpIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICfQntC/0L7QstC10YnQsNGC0LXQu9GMINCy0YvQutC70Y7Rh9C10L0g0LjQu9C4INC90LUg0L3QsNGB0YLRgNC+0LXQvScgfTtcbiAgICBjb25zdCBjb250cm9sbGVyID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICAgICAgICBjb25zdCByZXZpc2lvbiA9IG9yZGVyUmV2aXNpb247XG4gICAgICAgIG9yZGVyQ29udHJvbGxlciA9IGNvbnRyb2xsZXI7XG4gICAgb3JkZXJGbGlnaHQgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgICBjb25zdCBmb3VuZCA9IG5ldyBNYXAoKSwgZmFpbGVkID0gW107XG4gICAgICAgIGxldCBhdXRoRmFpbGVkID0gZmFsc2U7XG4gICAgICAgIGZvciAoY29uc3QgaHJlZiBvZiBjb25maWcuc2V0dGluZ3Mub3JnYW5pemF0aW9uSHJlZnMpIHtcbiAgICAgICAgICAgIGNvbnN0IGxhYmVsID0gY29uZmlnLm9yZ2FuaXphdGlvbnMuZmluZChpdGVtID0+IGl0ZW0uaHJlZiA9PT0gaHJlZik/Lm5hbWUgfHwgJ9Ce0YDQs9Cw0L3QuNC30LDRhtC40Y8g0L3QtdC00L7RgdGC0YPQv9C90LAnO1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjb25zdCByb3dzID0gbmV3IE1hcCgpO1xuICAgICAgICAgICAgICAgIGxldCBvZmZzZXQgPSAwO1xuICAgICAgICAgICAgICAgIGZvciAoOzspIHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgZmlsdGVyID0gWydvcmdhbml6YXRpb249JyArIGhyZWYsIC4uLmNvbmZpZy5zZXR0aW5ncy5zdGF0dXNIcmVmcy5tYXAoc3RhdGUgPT4gJ3N0YXRlPScgKyBzdGF0ZSldLmpvaW4oJzsnKTtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IG9yZGVyR2V0KCcvZW50aXR5L2N1c3RvbWVyb3JkZXI/ZmlsdGVyPScgKyBlbmNvZGVVUklDb21wb25lbnQoZmlsdGVyKVxuICAgICAgICAgICAgICAgICAgICAgICAgKyAnJmV4cGFuZD1zdGF0ZSxvcmdhbml6YXRpb24mb3JkZXI9bW9tZW50LGRlc2MmbGltaXQ9MTAwJm9mZnNldD0nICsgb2Zmc2V0LCBjb25maWcsIGNvbnRyb2xsZXIpO1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBwcmV2aW91cyA9IHJvd3Muc2l6ZTtcbiAgICAgICAgICAgICAgICAgICAgZm9yIChjb25zdCByb3cgb2YgZGF0YS5yb3dzKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBpZiAoIXJvdz8uaWQpIHRocm93IEVycm9yKCfQl9Cw0LrQsNC3INCx0LXQtyDQuNC00LXQvdGC0LjRhNC40LrQsNGC0L7RgNCwJyk7XG4gICAgICAgICAgICAgICAgICAgICAgICByb3dzLnNldChyb3cuaWQsIHJvdyk7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgb2Zmc2V0ICs9IGRhdGEucm93cy5sZW5ndGg7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IG1vcmUgPSAhIWRhdGEubWV0YT8ubmV4dEhyZWYgfHwgKE51bWJlci5pc0Zpbml0ZShkYXRhLm1ldGE/LnNpemUpID8gb2Zmc2V0IDwgZGF0YS5tZXRhLnNpemUgOiBkYXRhLnJvd3MubGVuZ3RoID49IDEwMCk7XG4gICAgICAgICAgICAgICAgICAgIGlmICghbW9yZSkgYnJlYWs7XG4gICAgICAgICAgICAgICAgICAgIGlmICghZGF0YS5yb3dzLmxlbmd0aCB8fCByb3dzLnNpemUgPT09IHByZXZpb3VzKSB0aHJvdyBFcnJvcign0J/QsNCz0LjQvdCw0YbQuNGPINC30LDQutCw0LfQvtCyINC90LUg0L/RgNC+0LTQstC40LPQsNC10YLRgdGPJyk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGZvciAoY29uc3Qgcm93IG9mIHJvd3MudmFsdWVzKCkpIGlmIChjb25maWcuc2V0dGluZ3Muc3RhdHVzSHJlZnMuaW5jbHVkZXMocm93LnN0YXRlPy5tZXRhPy5ocmVmKSkge1xuICAgICAgICAgICAgICAgICAgICBmb3VuZC5zZXQocm93LmlkLCB7IGlkOiByb3cuaWQsIG5hbWU6IHJvdy5uYW1lIHx8IHJvdy5pZCwgc3RhdGVOYW1lOiByb3cuc3RhdGU/Lm5hbWUgfHwgJ9Cd0L7QstGL0LknLCBvcmdhbml6YXRpb25OYW1lOiBsYWJlbCwgb3JnYW5pemF0aW9uSHJlZjogaHJlZiB9KTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgICAgIGlmIChjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkIHx8IGNvbmZpZyAhPT0gb3JkZXJDb25maWcpIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICfQntC/0YDQvtGBINC+0YLQvNC10L3RkdC9OiDQvdCw0YHRgtGA0L7QudC60Lgg0LjQt9C80LXQvdC10L3RiycgfTtcbiAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChsYWJlbCArICcg4oCUICcgKyAoZXJyb3IubWVzc2FnZSB8fCAn0J7RiNC40LHQutCwINC30LDQv9GA0L7RgdCwJykpO1xuICAgICAgICAgICAgICAgIGlmIChbNDAxLCA0MDNdLmluY2x1ZGVzKGVycm9yLnN0YXR1cykpIHsgYXV0aEZhaWxlZCA9IHRydWU7IGJyZWFrOyB9XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGNvbnRyb2xsZXIuc2lnbmFsLmFib3J0ZWQgfHwgY29uZmlnICE9PSBvcmRlckNvbmZpZykgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ9Ce0L/RgNC+0YEg0L7RgtC80LXQvdGR0L0nIH07XG4gICAgICAgIGlmIChhdXRoRmFpbGVkKSB7XG4gICAgICAgICAgICBhd2FpdCBvcmRlck11dGF0ZShhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICAgICAgaWYgKGNvbmZpZyAhPT0gb3JkZXJDb25maWcgfHwgY29udHJvbGxlci5zaWduYWwuYWJvcnRlZCkgcmV0dXJuO1xuICAgICAgICAgICAgICAgIGNvbmZpZy5zZXR0aW5ncy5lbmFibGVkID0gZmFsc2U7XG4gICAgICAgICAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5zZXQoeyBbT1JERVJfU0VTU0lPTl9LRVldOiB7IGNvbmZpZywgcmV2aXNpb246ICsrb3JkZXJSZXZpc2lvbiwgc3Vic2NyaWJlcnM6IFsuLi5vcmRlclN1YnNjcmliZXJzXSB9IH0pO1xuICAgICAgICAgICAgICAgIGF3YWl0IG9yZGVyU2V0QWxhcm0oKTtcbiAgICAgICAgICAgIH0pO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjb25maWcgIT09IG9yZGVyQ29uZmlnIHx8IGNvbnRyb2xsZXIuc2lnbmFsLmFib3J0ZWQpIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICfQntC/0YDQvtGBINC+0YLQvNC10L3RkdC9JyB9O1xuICAgICAgICBjb25zdCByZXN1bHQgPSB7IGlkOiBTdHJpbmcoRGF0ZS5ub3coKSkgKyAnLScgKyBvcmRlclJldmlzaW9uLCBvcmRlcnM6IFsuLi5mb3VuZC52YWx1ZXMoKV0sIGZhaWxlZCwgcGFydGlhbDogZmFpbGVkLmxlbmd0aCA+IDAsXG4gICAgICAgICAgICBiZWFyZXI6IGF1dGhGYWlsZWQgPyAnZXJyb3InIDogZmFpbGVkLmxlbmd0aCA9PT0gY29uZmlnLnNldHRpbmdzLm9yZ2FuaXphdGlvbkhyZWZzLmxlbmd0aCA/ICd1bmtub3duJyA6ICdvaycsIGF0OiBEYXRlLm5vdygpIH07XG4gICAgICAgIHJlc3VsdC5vcmRlcnMuZm9yRWFjaChvcmRlciA9PiB7IG9yZGVyLnBhcnRpYWwgPSByZXN1bHQucGFydGlhbDsgfSk7XG4gICAgICAgIG9yZGVyTGFzdFJlc3VsdCA9IHJlc3VsdDtcbiAgICAgICAgcmVzdWx0LmFsZXJ0V2FybmluZ3MgPSBhd2FpdCBvcmRlclByZXNlbnRSZXN1bHQocmVzdWx0LCBjb25maWcsIGNvbnRyb2xsZXIpO1xuICAgICAgICBpZiAoY29uZmlnICE9PSBvcmRlckNvbmZpZyB8fCBjb250cm9sbGVyLnNpZ25hbC5hYm9ydGVkKSByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn0J7Qv9GA0L7RgSDQvtGC0LzQtdC90ZHQvTog0L3QsNGB0YLRgNC+0LnQutC4INC40LfQvNC10L3QtdC90YsnIH07XG4gICAgICAgIGF3YWl0IGRlbGl2ZXJPcmRlclJlc3VsdChyZXN1bHQsIGNvbmZpZywgY29udHJvbGxlciwgcmV2aXNpb24pO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgcmVzdWx0IH07XG4gICAgfSkoKS5maW5hbGx5KCgpID0+IHsgb3JkZXJGbGlnaHQgPSBudWxsOyBpZiAob3JkZXJDb250cm9sbGVyID09PSBjb250cm9sbGVyKSBvcmRlckNvbnRyb2xsZXIgPSBudWxsOyB9KTtcbiAgICByZXR1cm4gb3JkZXJGbGlnaHQ7XG59XG5pZiAoY2hyb21lLmFsYXJtcykgY2hyb21lLmFsYXJtcy5vbkFsYXJtLmFkZExpc3RlbmVyKGFsYXJtID0+IHtcbiAgICBpZiAoYWxhcm0ubmFtZSA9PT0gT1JERVJfTk9USUZJQ0FUSU9OX0VYUElSWSkgcmV0dXJuIGNocm9tZS5ub3RpZmljYXRpb25zLmNsZWFyKE9SREVSX05PVElGSUNBVElPTl9JRCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIGlmIChhbGFybS5uYW1lID09PSAnbWVtY2hhdC1vcmRlcnMnKSByZXR1cm4gcG9sbE9yZGVycygpLmNhdGNoKCgpID0+IHt9KTtcbn0pO1xuIiwiLy8gTmF0aXZlIHJ1bnRpbWUgaWRlbnRpdGllcyBhcmUgcmVhbCBDaHJvbWUgTWVzc2FnZVNlbmRlcnMsIG5ldmVyIHN5bnRoZXRpYyB0YWJzLlxuLy8gQSBvbmUtdXNlIGNhcGFiaWxpdHksIGRlbGl2ZXJlZCBvbmx5IHRvIGEgdmVyaWZpZWQgU0lERV9QQU5FTCBkb2N1bWVudCwgYmluZHNcbi8vIGl0cyBjaGlsZCBwb3J0IHRvIG9uZSB3aW5kb3cvb3JpZ2luIGZvciBpdHMgZW50aXJlIGxpZmV0aW1lLlxuY29uc3QgbmF0aXZlUnVudGltZUlkZW50aXRpZXMgPSBuZXcgV2Vha01hcCgpO1xuY29uc3QgbmF0aXZlUnVudGltZVNlc3Npb25zID0gbmV3IE1hcCgpO1xuY29uc3QgbmF0aXZlUnVudGltZVRpY2tldHMgPSBuZXcgTWFwKCk7XG5sZXQgbmF0aXZlRHJhZnRDaGFpbiA9IFByb21pc2UucmVzb2x2ZSgpO1xuY29uc3QgTkFUSVZFX0xBU1RfT1JJR0lOX0tFWSA9ICdtZW1jaGF0TmF0aXZlTGFzdE9yaWdpbl92MSc7XG5sZXQgbmF0aXZlU2VsZWN0aW9uQ2hhaW4gPSBQcm9taXNlLnJlc29sdmUoKTtcbmZ1bmN0aW9uIG5hdGl2ZVN1cHBvcnRlZE9yaWdpbihvcmlnaW4pIHtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCB1cmwgPSBuZXcgVVJMKG9yaWdpbik7XG4gICAgICAgIHJldHVybiB1cmwub3JpZ2luID09PSBvcmlnaW4gJiYgdXJsLnByb3RvY29sID09PSAnaHR0cHM6JyAmJiAhdXJsLnBvcnQgJiYgIXVybC51c2VybmFtZSAmJiAhdXJsLnBhc3N3b3JkXG4gICAgICAgICAgICAmJiBNRU1DSEFUX0VYVEVOU0lPTl9DT05GSUcucGFnZU1hdGNoZXMuc29tZShwYXR0ZXJuID0+IHtcbiAgICAgICAgICAgICAgICBjb25zdCBob3N0ID0gbmV3IFVSTChwYXR0ZXJuLnJlcGxhY2UoJyouJywgJ3dpbGRjYXJkLicpKS5ob3N0bmFtZS5yZXBsYWNlKCd3aWxkY2FyZC4nLCAnKi4nKTtcbiAgICAgICAgICAgICAgICByZXR1cm4gaG9zdC5zdGFydHNXaXRoKCcqLicpID8gdXJsLmhvc3RuYW1lID09PSBob3N0LnNsaWNlKDIpIHx8IHVybC5ob3N0bmFtZS5lbmRzV2l0aCgnLicgKyBob3N0LnNsaWNlKDIpKSA6IHVybC5ob3N0bmFtZSA9PT0gaG9zdDtcbiAgICAgICAgICAgIH0pO1xuICAgIH0gY2F0Y2ggeyByZXR1cm4gZmFsc2U7IH1cbn1cbmZ1bmN0aW9uIG5hdGl2ZURvY3VtZW50VXJsKHJhdywgcXVlcnksIGhhc2gpIHtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCB1cmwgPSBuZXcgVVJMKHJhdyk7XG4gICAgICAgIHJldHVybiB1cmwub3JpZ2luID09PSBuZXcgVVJMKGNocm9tZS5ydW50aW1lLmdldFVSTCgnb2Zmc2NyZWVuLmh0bWwnKSkub3JpZ2luICYmIHVybC5wYXRobmFtZSA9PT0gJy9vZmZzY3JlZW4uaHRtbCdcbiAgICAgICAgICAgICYmIHVybC5oYXNoID09PSAnIycgKyBoYXNoICYmIG5ldyBSZWdFeHAoJ15cXFxcPycgKyBxdWVyeSArICc9W2EtZjAtOS1dezM2fSQnKS50ZXN0KHVybC5zZWFyY2gpO1xuICAgIH0gY2F0Y2ggeyByZXR1cm4gZmFsc2U7IH1cbn1cbmNvbnN0IG5hdGl2ZVBhbmVsV2luZG93cyA9IG5ldyBNYXAoKTtcbmFzeW5jIGZ1bmN0aW9uIG5hdGl2ZVBhbmVsSWRlbnRpdHkoc2VuZGVyLCB3aW5kb3dJZCkge1xuICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcih3aW5kb3dJZCkgfHwgd2luZG93SWQgPCAwIHx8IHNlbmRlcj8uaWQgIT09IGNocm9tZS5ydW50aW1lLmlkIHx8IHNlbmRlci50YWIgfHwgc2VuZGVyLmZyYW1lSWQgIT09IHVuZGVmaW5lZCAmJiBzZW5kZXIuZnJhbWVJZCAhPT0gMFxuICAgICAgICB8fCAhbmF0aXZlRG9jdW1lbnRVcmwoc2VuZGVyLnVybCwgJ3BhbmVsJywgJ3NpZGViYXInKSkgcmV0dXJuIGZhbHNlO1xuICAgIGNvbnN0IGNvbnRleHRzID0gYXdhaXQgY2hyb21lLnJ1bnRpbWUuZ2V0Q29udGV4dHMoeyBjb250ZXh0VHlwZXM6IFsnU0lERV9QQU5FTCddLCBkb2N1bWVudFVybHM6IFtzZW5kZXIudXJsXSB9KTtcbiAgICBjb25zdCBjb250ZXh0ID0gY29udGV4dHMuZmluZChjb250ZXh0ID0+IGNvbnRleHQuY29udGV4dFR5cGUgPT09ICdTSURFX1BBTkVMJyAmJiBjb250ZXh0LmRvY3VtZW50VXJsID09PSBzZW5kZXIudXJsXG4gICAgICAgICYmICghc2VuZGVyLmRvY3VtZW50SWQgfHwgY29udGV4dC5kb2N1bWVudElkID09PSBzZW5kZXIuZG9jdW1lbnRJZCkpO1xuICAgIGlmICghY29udGV4dCkgeyBuYXRpdmVQYW5lbFdpbmRvd3MuZGVsZXRlKHNlbmRlci51cmwpOyByZXR1cm4gZmFsc2U7IH1cbiAgICAvLyBDaHJvbWUgcmVwb3J0cyB3aW5kb3dJZD0tMSBmb3IgYSBnbG9iYWwgU0lERV9QQU5FTCAob2JzZXJ2ZWQgaW4gQ2hyb21pdW0pLlxuICAgIC8vIE9ubHkgb3VyIHZlcmlmaWVkIG5hdGl2ZSBVSSBjYW4gZXN0YWJsaXNoIHRoaXMgZmlyc3QgYmluZGluZzsgaXQgb2J0YWluc1xuICAgIC8vIGl0cyB3aW5kb3cgdmlhIHdpbmRvd3MuZ2V0Q3VycmVudCgpLiBOZXZlciBsZXQgYSBkb2N1bWVudCByZXRhcmdldCBsYXRlci5cbiAgICBpZiAoY29udGV4dC53aW5kb3dJZCAhPT0gLTEgJiYgY29udGV4dC53aW5kb3dJZCAhPT0gd2luZG93SWQpIHJldHVybiBmYWxzZTtcbiAgICBpZiAoIW5hdGl2ZVBhbmVsV2luZG93cy5oYXMoc2VuZGVyLnVybCkpIG5hdGl2ZVBhbmVsV2luZG93cy5zZXQoc2VuZGVyLnVybCwgd2luZG93SWQpO1xuICAgIHJldHVybiBuYXRpdmVQYW5lbFdpbmRvd3MuZ2V0KHNlbmRlci51cmwpID09PSB3aW5kb3dJZDtcbn1cbmFzeW5jIGZ1bmN0aW9uIG5hdGl2ZUxhc3RPcmlnaW4oKSB7XG4gICAgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VSZWFkeTtcbiAgICBhd2FpdCBuYXRpdmVTZWxlY3Rpb25DaGFpbjtcbiAgICBjb25zdCBzYXZlZCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoTkFUSVZFX0xBU1RfT1JJR0lOX0tFWSkpW05BVElWRV9MQVNUX09SSUdJTl9LRVldO1xuICAgIHJldHVybiBuYXRpdmVTdXBwb3J0ZWRPcmlnaW4oc2F2ZWQpID8gc2F2ZWQgOiAnaHR0cHM6Ly9vbmxpbmUubW95c2tsYWQucnUnO1xufVxuZnVuY3Rpb24gbmF0aXZlUmVtZW1iZXJPcmlnaW4ob3JpZ2luKSB7XG4gICAgY29uc3Qgd29yayA9IG5hdGl2ZVNlbGVjdGlvbkNoYWluLnRoZW4oYXN5bmMgKCkgPT4ge1xuICAgICAgICBpZiAoIW5hdGl2ZVN1cHBvcnRlZE9yaWdpbihvcmlnaW4pKSB0aHJvdyBFcnJvcignSW52YWxpZCBvcmlnaW4nKTtcbiAgICAgICAgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VSZWFkeTtcbiAgICAgICAgaWYgKChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoTkFUSVZFX0xBU1RfT1JJR0lOX0tFWSkpW05BVElWRV9MQVNUX09SSUdJTl9LRVldID09PSBvcmlnaW4pIHJldHVybjtcbiAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuc2V0KHsgW05BVElWRV9MQVNUX09SSUdJTl9LRVldOiBvcmlnaW4gfSk7XG4gICAgICAgIGlmICgoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KE5BVElWRV9MQVNUX09SSUdJTl9LRVkpKVtOQVRJVkVfTEFTVF9PUklHSU5fS0VZXSAhPT0gb3JpZ2luKSB0aHJvdyBFcnJvcignU2VsZWN0aW9uIG5vdCBkdXJhYmxlJyk7XG4gICAgfSk7XG4gICAgbmF0aXZlU2VsZWN0aW9uQ2hhaW4gPSB3b3JrLmNhdGNoKCgpID0+IHt9KTtcbiAgICByZXR1cm4gd29yaztcbn1cbmFzeW5jIGZ1bmN0aW9uIG5hdGl2ZVJ1bnRpbWVUaWNrZXQoc2VuZGVyLCB3aW5kb3dJZCwgb3JpZ2luKSB7XG4gICAgaWYgKCFuYXRpdmVTdXBwb3J0ZWRPcmlnaW4ob3JpZ2luKSB8fCAhYXdhaXQgbmF0aXZlUGFuZWxJZGVudGl0eShzZW5kZXIsIHdpbmRvd0lkKSkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgbmF0aXZlIGlkZW50aXR5Jyk7XG4gICAgZm9yIChjb25zdCBbdGlja2V0LCBiaW5kaW5nXSBvZiBuYXRpdmVSdW50aW1lVGlja2V0cykgaWYgKGJpbmRpbmcuZXhwaXJlcyA8IERhdGUubm93KCkgfHwgYmluZGluZy5wYXJlbnQudXJsID09PSBzZW5kZXIudXJsICYmIGJpbmRpbmcub3JpZ2luID09PSBvcmlnaW4pIG5hdGl2ZVJ1bnRpbWVUaWNrZXRzLmRlbGV0ZSh0aWNrZXQpO1xuICAgIGNvbnN0IHRpY2tldCA9IGNyeXB0by5yYW5kb21VVUlEKCk7XG4gICAgbmF0aXZlUnVudGltZVRpY2tldHMuc2V0KHRpY2tldCwgeyBwYXJlbnQ6IHNlbmRlciwgd2luZG93SWQsIG9yaWdpbiwgZXhwaXJlczogRGF0ZS5ub3coKSArIDE1MDAwIH0pO1xuICAgIHJldHVybiB0aWNrZXQ7XG59XG5mdW5jdGlvbiB0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpIHsgcmV0dXJuIG5hdGl2ZVJ1bnRpbWVJZGVudGl0aWVzLmhhcyhzZW5kZXIpOyB9XG5mdW5jdGlvbiBydW50aW1lU2VuZGVyT3JpZ2luKHNlbmRlcikge1xuICAgIGNvbnN0IG5hdGl2ZSA9IG5hdGl2ZVJ1bnRpbWVJZGVudGl0aWVzLmdldChzZW5kZXIpO1xuICAgIGlmIChuYXRpdmUpIHJldHVybiBuYXRpdmUub3JpZ2luO1xuICAgIGlmICh0eXBlb2YgdHJ1c3RlZENvbnRlbnRTZW5kZXIgPT09ICdmdW5jdGlvbicgJiYgdHJ1c3RlZENvbnRlbnRTZW5kZXIoc2VuZGVyKSkgcmV0dXJuIG5ldyBVUkwoc2VuZGVyLnVybCkub3JpZ2luO1xuICAgIHRocm93IEVycm9yKCdVbmJvdW5kIHJ1bnRpbWUgaWRlbnRpdHknKTtcbn1cbi8vIFRyYWNrIGFjdHVhbCBmb2N1c2VkLXNpdGUgdXNlLCBub3QgcGVyaW9kaWMgc25hcHNob3RzIGZyb20gYSBiYWNrZ3JvdW5kIHdpbmRvdy5cbmxldCBuYXRpdmVGb2N1c0dlbmVyYXRpb24gPSAwO1xuYXN5bmMgZnVuY3Rpb24gbmF0aXZlVHJhY2tBY3RpdmVXaW5kb3cod2luZG93SWQpIHtcbiAgICBjb25zdCBnZW5lcmF0aW9uID0gKytuYXRpdmVGb2N1c0dlbmVyYXRpb247XG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3Qgd2luZG93ID0gYXdhaXQgY2hyb21lLndpbmRvd3MuZ2V0KHdpbmRvd0lkKTtcbiAgICAgICAgaWYgKCF3aW5kb3cuZm9jdXNlZCkgcmV0dXJuO1xuICAgICAgICBjb25zdCBbdGFiXSA9IGF3YWl0IGNocm9tZS50YWJzLnF1ZXJ5KHsgYWN0aXZlOiB0cnVlLCB3aW5kb3dJZCB9KTtcbiAgICAgICAgaWYgKGdlbmVyYXRpb24gPT09IG5hdGl2ZUZvY3VzR2VuZXJhdGlvbiAmJiBzdXBwb3J0ZWRBY3Rpb25UYWIodGFiKSkgYXdhaXQgbmF0aXZlUmVtZW1iZXJPcmlnaW4obmV3IFVSTCh0YWIudXJsKS5vcmlnaW4pO1xuICAgIH0gY2F0Y2ggeyAvKiBDbG9zZWQvdW5hdmFpbGFibGUgd2luZG93IG11c3Qgbm90IGNoYW5nZSB0aGUgc2F2ZWQgc2VsZWN0aW9uLiAqLyB9XG59XG5jaHJvbWUudGFicz8ub25BY3RpdmF0ZWQ/LmFkZExpc3RlbmVyKGluZm8gPT4geyB2b2lkIG5hdGl2ZVRyYWNrQWN0aXZlV2luZG93KGluZm8ud2luZG93SWQpOyB9KTtcbmNocm9tZS50YWJzPy5vblVwZGF0ZWQ/LmFkZExpc3RlbmVyKChpZCwgY2hhbmdlLCB0YWIpID0+IHsgaWYgKHRhYi5hY3RpdmUgJiYgY2hhbmdlLnVybCkgdm9pZCBuYXRpdmVUcmFja0FjdGl2ZVdpbmRvdyh0YWIud2luZG93SWQpOyB9KTtcbmNocm9tZS53aW5kb3dzPy5vbkZvY3VzQ2hhbmdlZD8uYWRkTGlzdGVuZXIod2luZG93SWQgPT4geyBpZiAod2luZG93SWQgPj0gMCkgdm9pZCBuYXRpdmVUcmFja0FjdGl2ZVdpbmRvdyh3aW5kb3dJZCk7IGVsc2UgbmF0aXZlRm9jdXNHZW5lcmF0aW9uKys7IH0pO1xuaWYgKGNocm9tZS53aW5kb3dzPy5nZXRMYXN0Rm9jdXNlZCkgY2hyb21lLndpbmRvd3MuZ2V0TGFzdEZvY3VzZWQoKS50aGVuKHdpbmRvdyA9PiBuYXRpdmVUcmFja0FjdGl2ZVdpbmRvdyh3aW5kb3cuaWQpLCAoKSA9PiB7fSk7XG5mdW5jdGlvbiBuYXRpdmVEcmFmdE1lc3NhZ2UobWVzc2FnZSwgc2VuZGVyKSB7XG4gICAgY29uc3Qgc2Vzc2lvbiA9IG5hdGl2ZVJ1bnRpbWVJZGVudGl0aWVzLmdldChzZW5kZXIpO1xuICAgIGlmICghc2Vzc2lvbiB8fCBzZXNzaW9uLmNsb3NlZCkgcmV0dXJuIFByb21pc2UucmVqZWN0KEVycm9yKCdVbmJvdW5kIHJ1bnRpbWUnKSk7XG4gICAgY29uc3Qga2V5ID0gJ21lbWNoYXROYXRpdmVEcmFmdF92MTonICsgc2Vzc2lvbi53aW5kb3dJZCArICc6JyArIHNlc3Npb24ub3JpZ2luO1xuICAgIGNvbnN0IHdvcmsgPSBuYXRpdmVEcmFmdENoYWluLnRoZW4oYXN5bmMgKCkgPT4ge1xuICAgICAgICBpZiAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpuYXRpdmUtZHJhZnQtd3JpdGUnKSB7XG4gICAgICAgICAgICBpZiAodHlwZW9mIG1lc3NhZ2UudmFsdWUgIT09ICdzdHJpbmcnIHx8IG1lc3NhZ2UudmFsdWUubGVuZ3RoID4gMTAyNCAqIDEwMjQpIHRocm93IEVycm9yKCdJbnZhbGlkIGRyYWZ0Jyk7XG4gICAgICAgICAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IFtrZXldOiBtZXNzYWdlLnZhbHVlIH0pO1xuICAgICAgICAgICAgaWYgKChhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLmdldChrZXkpKVtrZXldICE9PSBtZXNzYWdlLnZhbHVlKSB0aHJvdyBFcnJvcignRHJhZnQgbm90IGR1cmFibGUnKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB2YWx1ZSA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLmdldChrZXkpKVtrZXldO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgdmFsdWU6IHR5cGVvZiB2YWx1ZSA9PT0gJ3N0cmluZycgPyB2YWx1ZSA6ICcnIH07XG4gICAgfSk7XG4gICAgbmF0aXZlRHJhZnRDaGFpbiA9IHdvcmsuY2F0Y2goKCkgPT4ge30pO1xuICAgIHJldHVybiB3b3JrO1xufVxuZnVuY3Rpb24gbmF0aXZlUnVudGltZVNlc3Npb25LZXkocGFyZW50LCBvcmlnaW4pIHsgcmV0dXJuIHBhcmVudC51cmwgKyAnOicgKyBvcmlnaW47IH1cbmZ1bmN0aW9uIG5hdGl2ZVJ1bnRpbWVSZXF1ZXN0KHNlc3Npb24sIG1lc3NhZ2UpIHtcbiAgICBpZiAoc2Vzc2lvbi5jbG9zZWQpIHJldHVybiBQcm9taXNlLnJlamVjdChFcnJvcignUnVudGltZSBkaXNjb25uZWN0ZWQnKSk7XG4gICAgY29uc3QgaWQgPSArK3Nlc3Npb24uc2VxdWVuY2U7XG4gICAgcmV0dXJuIG5ldyBQcm9taXNlKChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICAgICAgY29uc3QgdGltZXIgPSBzZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgICAgICAgIHNlc3Npb24ucGVuZGluZy5kZWxldGUoaWQpO1xuICAgICAgICAgICAgLy8gS2VlcCB0aGUgZGVhZGxpbmUgcmVhc29uIGRpc3RpbmN0IHNvIHRoZSBwYW5lbCBjYW4gdGVsbCBhIGZyb3plblxuICAgICAgICAgICAgLy8gcnVudGltZSBmcm9tIGFuIG9yZGluYXJ5IGRpc2Nvbm5lY3QgaW5zdGVhZCBvZiBiYWNraW5nIG9mZiBibGluZGx5LlxuICAgICAgICAgICAgY29uc3QgZXJyb3IgPSBFcnJvcignUnVudGltZSB0aW1lZCBvdXQnKTtcbiAgICAgICAgICAgIGVycm9yLmNvZGUgPSAndGltZW91dCc7XG4gICAgICAgICAgICByZWplY3QoZXJyb3IpO1xuICAgICAgICB9LCA1MDAwKTtcbiAgICAgICAgc2Vzc2lvbi5wZW5kaW5nLnNldChpZCwgeyByZXNvbHZlLCByZWplY3QsIHRpbWVyIH0pO1xuICAgICAgICB0cnkgeyBzZXNzaW9uLnBvcnQucG9zdE1lc3NhZ2UoeyBjYWxsOiBpZCwgbWVzc2FnZSB9KTsgfVxuICAgICAgICBjYXRjaCB7IGNsZWFyVGltZW91dCh0aW1lcik7IHNlc3Npb24ucGVuZGluZy5kZWxldGUoaWQpOyByZWplY3QoRXJyb3IoJ1J1bnRpbWUgZGlzY29ubmVjdGVkJykpOyB9XG4gICAgfSk7XG59XG5mdW5jdGlvbiBuYXRpdmVSdW50aW1lTm90aWZ5KHNlbmRlciwgbWVzc2FnZSkge1xuICAgIGNvbnN0IHNlc3Npb24gPSBuYXRpdmVSdW50aW1lSWRlbnRpdGllcy5nZXQoc2VuZGVyKTtcbiAgICBpZiAoIXNlc3Npb24gfHwgc2Vzc2lvbi5jbG9zZWQpIHRocm93IEVycm9yKCdSdW50aW1lIGRpc2Nvbm5lY3RlZCcpO1xuICAgIHNlc3Npb24ucG9ydC5wb3N0TWVzc2FnZSh7IG1lc3NhZ2UgfSk7XG59XG5jaHJvbWUucnVudGltZS5vbkNvbm5lY3QuYWRkTGlzdGVuZXIocG9ydCA9PiB7XG4gICAgaWYgKHBvcnQubmFtZSAhPT0gJ21lbWNoYXQtbmF0aXZlLXJ1bnRpbWUnKSByZXR1cm47XG4gICAgY29uc3Qgc2VuZGVyID0gcG9ydC5zZW5kZXI7XG4gICAgaWYgKHNlbmRlcj8uaWQgIT09IGNocm9tZS5ydW50aW1lLmlkIHx8IHNlbmRlci50YWIgfHwgc2VuZGVyLmZyYW1lSWQgIT09IHVuZGVmaW5lZCAmJiBzZW5kZXIuZnJhbWVJZCAhPT0gMFxuICAgICAgICB8fCAhbmF0aXZlRG9jdW1lbnRVcmwoc2VuZGVyLnVybCwgJ3J1bnRpbWUnLCAncnVudGltZScpKSB7IHBvcnQuZGlzY29ubmVjdCgpOyByZXR1cm47IH1cbiAgICBsZXQgc2Vzc2lvbiwgYmluZGluZyA9IGZhbHNlLCBkaXNjb25uZWN0ZWQgPSBmYWxzZTtcbiAgICBjb25zdCBjbG9zZSA9ICgpID0+IHtcbiAgICAgICAgZGlzY29ubmVjdGVkID0gdHJ1ZTtcbiAgICAgICAgaWYgKCFzZXNzaW9uIHx8IHNlc3Npb24uY2xvc2VkKSByZXR1cm47XG4gICAgICAgIHNlc3Npb24uY2xvc2VkID0gdHJ1ZTsgbmF0aXZlUnVudGltZUlkZW50aXRpZXMuZGVsZXRlKHNlbmRlcik7XG4gICAgICAgIGlmIChuYXRpdmVSdW50aW1lU2Vzc2lvbnMuZ2V0KHNlc3Npb24ua2V5KSA9PT0gc2Vzc2lvbikgbmF0aXZlUnVudGltZVNlc3Npb25zLmRlbGV0ZShzZXNzaW9uLmtleSk7XG4gICAgICAgIHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlcnMuZGVsZXRlKCduYXRpdmU6JyArIHNlbmRlci51cmwpO1xuICAgICAgICBmb3IgKGNvbnN0IHBlbmRpbmcgb2Ygc2Vzc2lvbi5wZW5kaW5nLnZhbHVlcygpKSB7IGNsZWFyVGltZW91dChwZW5kaW5nLnRpbWVyKTsgcGVuZGluZy5yZWplY3QoRXJyb3IoJ1J1bnRpbWUgZGlzY29ubmVjdGVkJykpOyB9XG4gICAgICAgIHNlc3Npb24ucGVuZGluZy5jbGVhcigpO1xuICAgICAgICBmb3IgKGNvbnN0IFtrZXksIHJlcXVlc3RdIG9mIHBlbmRpbmdSZXF1ZXN0cykgaWYgKGtleS5zdGFydHNXaXRoKCduYXRpdmU6JyArIHNlbmRlci51cmwgKyAnOicpKSB7IHJlcXVlc3QuZXZlbnQgPSAnYWJvcnQnOyByZXF1ZXN0LmNvbnRyb2xsZXIuYWJvcnQoKTsgfVxuICAgIH07XG4gICAgcG9ydC5vbkRpc2Nvbm5lY3QuYWRkTGlzdGVuZXIoY2xvc2UpO1xuICAgIHBvcnQub25NZXNzYWdlLmFkZExpc3RlbmVyKGFzeW5jIHBhY2tldCA9PiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBpZiAoIXNlc3Npb24pIHtcbiAgICAgICAgICAgICAgICBpZiAoYmluZGluZykgdGhyb3cgRXJyb3IoJ0FscmVhZHkgYmluZGluZycpO1xuICAgICAgICAgICAgICAgIGJpbmRpbmcgPSB0cnVlO1xuICAgICAgICAgICAgICAgIGNvbnN0IGNhcGFiaWxpdHkgPSBuYXRpdmVSdW50aW1lVGlja2V0cy5nZXQocGFja2V0Py50aWNrZXQpO1xuICAgICAgICAgICAgICAgIG5hdGl2ZVJ1bnRpbWVUaWNrZXRzLmRlbGV0ZShwYWNrZXQ/LnRpY2tldCk7XG4gICAgICAgICAgICAgICAgaWYgKCFjYXBhYmlsaXR5IHx8IGNhcGFiaWxpdHkuZXhwaXJlcyA8IERhdGUubm93KCkgfHwgIWF3YWl0IG5hdGl2ZVBhbmVsSWRlbnRpdHkoY2FwYWJpbGl0eS5wYXJlbnQsIGNhcGFiaWxpdHkud2luZG93SWQpIHx8IGRpc2Nvbm5lY3RlZCkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgbmF0aXZlIGNhcGFiaWxpdHknKTtcbiAgICAgICAgICAgICAgICBjb25zdCBrZXkgPSBuYXRpdmVSdW50aW1lU2Vzc2lvbktleShjYXBhYmlsaXR5LnBhcmVudCwgY2FwYWJpbGl0eS5vcmlnaW4pO1xuICAgICAgICAgICAgICAgIGlmIChuYXRpdmVSdW50aW1lU2Vzc2lvbnMuaGFzKGtleSkpIHRocm93IEVycm9yKCdSdW50aW1lIGFscmVhZHkgYm91bmQnKTtcbiAgICAgICAgICAgICAgICBzZXNzaW9uID0geyAuLi5jYXBhYmlsaXR5LCBrZXksIHNlbmRlciwgcG9ydCwgcGVuZGluZzogbmV3IE1hcCgpLCBzZXF1ZW5jZTogMCwgY2xvc2VkOiBmYWxzZSxcbiAgICAgICAgICAgICAgICAgICAgc2V0dGluZ3NFcG9jaDogY3J5cHRvLnJhbmRvbVVVSUQoKSwgc2V0dGluZ3NMYXN0OiBudWxsIH07XG4gICAgICAgICAgICAgICAgbmF0aXZlUnVudGltZUlkZW50aXRpZXMuc2V0KHNlbmRlciwgc2Vzc2lvbik7IG5hdGl2ZVJ1bnRpbWVTZXNzaW9ucy5zZXQoa2V5LCBzZXNzaW9uKTtcbiAgICAgICAgICAgICAgICBwb3J0LnBvc3RNZXNzYWdlKHsgcmVhZHk6IHRydWUsIHNldHRpbmdzRXBvY2g6IHNlc3Npb24uc2V0dGluZ3NFcG9jaCB9KTsgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKE51bWJlci5pc1NhZmVJbnRlZ2VyKHBhY2tldD8uYW5zd2VyKSkge1xuICAgICAgICAgICAgICAgIGNvbnN0IHBlbmRpbmcgPSBzZXNzaW9uLnBlbmRpbmcuZ2V0KHBhY2tldC5hbnN3ZXIpO1xuICAgICAgICAgICAgICAgIGlmIChwZW5kaW5nKSB7IHNlc3Npb24ucGVuZGluZy5kZWxldGUocGFja2V0LmFuc3dlcik7IGNsZWFyVGltZW91dChwZW5kaW5nLnRpbWVyKTsgcGVuZGluZy5yZXNvbHZlKHBhY2tldC5yZXBseSk7IH1cbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIU51bWJlci5pc1NhZmVJbnRlZ2VyKHBhY2tldD8uaWQpIHx8IHBhY2tldC5pZCA8IDEgfHwgIXBhY2tldC5tZXNzYWdlIHx8IHNlc3Npb24uY2xvc2VkKSB0aHJvdyBFcnJvcignSW52YWxpZCBuYXRpdmUgcGFja2V0Jyk7XG4gICAgICAgICAgICAvLyBDaGVjayB0aGUgcGFyZW50IGlzIHN0aWxsIGEgbmF0aXZlIGRvY3VtZW50IGluIHRoZSBib3VuZCB3aW5kb3cuXG4gICAgICAgICAgICBpZiAoIWF3YWl0IG5hdGl2ZVBhbmVsSWRlbnRpdHkoc2Vzc2lvbi5wYXJlbnQsIHNlc3Npb24ud2luZG93SWQpIHx8IHNlc3Npb24uY2xvc2VkKSB0aHJvdyBFcnJvcignTmF0aXZlIHBhcmVudCBjbG9zZWQnKTtcbiAgICAgICAgICAgIGxldCBhbnN3ZXJlZCA9IGZhbHNlO1xuICAgICAgICAgICAgY29uc3QgaGFuZGxlZCA9IGV4dGVuc2lvbkhhbmRsZU1lc3NhZ2UocGFja2V0Lm1lc3NhZ2UsIHNlbmRlciwgcmVwbHkgPT4ge1xuICAgICAgICAgICAgICAgIGFuc3dlcmVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBpZiAoIXNlc3Npb24uY2xvc2VkKSBwb3J0LnBvc3RNZXNzYWdlKHsgaWQ6IHBhY2tldC5pZCwgcmVwbHkgfSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIGlmICghaGFuZGxlZCAmJiAhYW5zd2VyZWQpIHBvcnQucG9zdE1lc3NhZ2UoeyBpZDogcGFja2V0LmlkLCByZXBseTogeyBvazogZmFsc2UsIGVycm9yOiAn0J3QtdC00L7Qv9GD0YHRgtC40LzRi9C5INC30LDQv9GA0L7RgSDRgNCw0YHRiNC40YDQtdC90LjRjycgfSB9KTtcbiAgICAgICAgfSBjYXRjaCB7IGNsb3NlKCk7IHRyeSB7IHBvcnQuZGlzY29ubmVjdCgpOyB9IGNhdGNoIHsgLyogQWxyZWFkeSBnb25lLiAqLyB9IH1cbiAgICB9KTtcbn0pO1xuIiwiLy8gRXhhY3QtcGFuZWwgcHJpdmF0ZSBwb3J0OiBuZXZlciBicm9hZGNhc3QgaGlzdG9yeSBhbmQgbmV2ZXIgcGVyc2lzdCBpdC5cbmNvbnN0IHNpZGViYXJIaXN0b3J5T3duZXJzID0gbmV3IE1hcCgpO1xuY29uc3QgU0lERUJBUl9DSEFUX01PREVTID0gbmV3IFNldChbJ2NoZWNrSGF0aWtvJywgJ2NoZWNrSGF0aWtvQm9udXNlcycsICdjYWxjdWxhdG9yJyxcbiAgICAnY2FsY3VsYXRvcl9yZXZlcnNlJywgJ2NhbGN1bGF0b3JfZGlzY291bnQnLCAnY2FsY3VsYXRvcl9zaW1wbGUnXSk7XG5mdW5jdGlvbiBzaWRlYmFySGlzdG9yeVRhcmdldChzZW5kZXIpIHtcbiAgICBpZiAodHJ1c3RlZE5hdGl2ZVJ1bnRpbWVTZW5kZXIoc2VuZGVyKSkgcmV0dXJuICduYXRpdmU6JyArIHNlbmRlci51cmw7XG4gICAgaWYgKHRydXN0ZWRDb250ZW50U2VuZGVyKHNlbmRlcikpIHJldHVybiAndGFiOicgKyBzZW5kZXIudGFiLmlkO1xuICAgIHJldHVybiBudWxsO1xufVxuZnVuY3Rpb24gc2lkZWJhckhpc3RvcnlCaW5kKHBhcmVudCwgdGFyZ2V0LCBkb2N1bWVudFRva2VuKSB7XG4gICAgY29uc3Qgb3duZXIgPSBzaWRlYmFySGlzdG9yeU93bmVycy5nZXQocGFyZW50LnVybCk7XG4gICAgaWYgKCFvd25lciB8fCAhdGFyZ2V0IHx8IHR5cGVvZiBkb2N1bWVudFRva2VuICE9PSAnc3RyaW5nJykgcmV0dXJuO1xuICAgIG93bmVyLnRhcmdldHMuc2V0KHRhcmdldCwgZG9jdW1lbnRUb2tlbik7XG59XG5jaHJvbWUucnVudGltZS5vbkNvbm5lY3QuYWRkTGlzdGVuZXIocG9ydCA9PiB7XG4gICAgaWYgKHBvcnQubmFtZSAhPT0gJ21lbWNoYXQtc2lkZWJhci1oaXN0b3J5JykgcmV0dXJuO1xuICAgIGNvbnN0IHNlbmRlciA9IHBvcnQuc2VuZGVyO1xuICAgIGxldCBvd25lciwgZGlzY29ubmVjdGVkID0gZmFsc2UsIGJpbmRpbmcgPSBmYWxzZTtcbiAgICBjb25zdCBjbG9zZSA9ICgpID0+IHtcbiAgICAgICAgZGlzY29ubmVjdGVkID0gdHJ1ZTtcbiAgICAgICAgaWYgKCFvd25lcikgcmV0dXJuO1xuICAgICAgICBpZiAoc2lkZWJhckhpc3RvcnlPd25lcnMuZ2V0KHNlbmRlci51cmwpID09PSBvd25lcikgc2lkZWJhckhpc3RvcnlPd25lcnMuZGVsZXRlKHNlbmRlci51cmwpO1xuICAgICAgICBmb3IgKGNvbnN0IHBlbmRpbmcgb2Ygb3duZXIucGVuZGluZy52YWx1ZXMoKSkgeyBjbGVhclRpbWVvdXQocGVuZGluZy50aW1lcik7IHBlbmRpbmcucmVzb2x2ZSh7IG9rOiBmYWxzZSwgY2xvc2VkOiB0cnVlIH0pOyB9XG4gICAgICAgIG93bmVyLnBlbmRpbmcuY2xlYXIoKTsgb3duZXIudGFyZ2V0cy5jbGVhcigpO1xuICAgIH07XG4gICAgcG9ydC5vbkRpc2Nvbm5lY3QuYWRkTGlzdGVuZXIoY2xvc2UpO1xuICAgIHBvcnQub25NZXNzYWdlLmFkZExpc3RlbmVyKGFzeW5jIG1lc3NhZ2UgPT4ge1xuICAgICAgICBpZiAoZGlzY29ubmVjdGVkKSByZXR1cm47XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBpZiAoIW93bmVyKSB7XG4gICAgICAgICAgICAgICAgaWYgKGJpbmRpbmcgfHwgbWVzc2FnZT8udHlwZSAhPT0gJ2JpbmQnKSB0aHJvdyBFcnJvcignSW52YWxpZCBoaXN0b3J5IGJpbmRpbmcnKTtcbiAgICAgICAgICAgICAgICBiaW5kaW5nID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBpZiAoIWF3YWl0IG5hdGl2ZVBhbmVsSWRlbnRpdHkoc2VuZGVyLCBtZXNzYWdlLndpbmRvd0lkKSB8fCBkaXNjb25uZWN0ZWQpIHRocm93IEVycm9yKCdJbnZhbGlkIHBhbmVsJyk7XG4gICAgICAgICAgICAgICAgLy8gQSByZXBsYWNlbWVudCBwb3J0IG1heSBub3QgaGlqYWNrIGFuIGV4aXN0aW5nIGNvbnZlcnNhdGlvbi5cbiAgICAgICAgICAgICAgICBpZiAoc2lkZWJhckhpc3RvcnlPd25lcnMuaGFzKHNlbmRlci51cmwpKSB0aHJvdyBFcnJvcignQWxyZWFkeSBib3VuZCcpO1xuICAgICAgICAgICAgICAgIG93bmVyID0geyBpZDogY3J5cHRvLnJhbmRvbVVVSUQoKSwgc2VuZGVyLCB3aW5kb3dJZDogbWVzc2FnZS53aW5kb3dJZCwgcG9ydCwgdGFyZ2V0czogbmV3IE1hcCgpLCBwZW5kaW5nOiBuZXcgTWFwKCkgfTtcbiAgICAgICAgICAgICAgICBzaWRlYmFySGlzdG9yeU93bmVycy5zZXQoc2VuZGVyLnVybCwgb3duZXIpO1xuICAgICAgICAgICAgICAgIHBvcnQucG9zdE1lc3NhZ2UoeyByZWFkeTogdHJ1ZSwgb3duZXI6IG93bmVyLmlkIH0pOyByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAobWVzc2FnZT8udHlwZSAhPT0gJ2FjaycgfHwgdHlwZW9mIG1lc3NhZ2UuaWQgIT09ICdzdHJpbmcnKSByZXR1cm47XG4gICAgICAgICAgICBjb25zdCBwZW5kaW5nID0gb3duZXIucGVuZGluZy5nZXQobWVzc2FnZS5pZCk7XG4gICAgICAgICAgICBpZiAocGVuZGluZykgeyBvd25lci5wZW5kaW5nLmRlbGV0ZShtZXNzYWdlLmlkKTsgY2xlYXJUaW1lb3V0KHBlbmRpbmcudGltZXIpOyBwZW5kaW5nLnJlc29sdmUoeyBvazogdHJ1ZSB9KTsgfVxuICAgICAgICB9IGNhdGNoIHsgY2xvc2UoKTsgdHJ5IHsgcG9ydC5kaXNjb25uZWN0KCk7IH0gY2F0Y2ggeyAvKiBhbHJlYWR5IGNsb3NlZCAqLyB9IH1cbiAgICB9KTtcbn0pO1xuZnVuY3Rpb24gc2lkZWJhckhpc3RvcnlNZXNzYWdlKG1lc3NhZ2UsIHNlbmRlciwgcmVwbHkpIHtcbiAgICBpZiAobWVzc2FnZT8udHlwZSAhPT0gJ21lbWNoYXQ6Y2hhdC1ldmVudCcpIHJldHVybiBmYWxzZTtcbiAgICBjb25zdCBydW4gPSBhc3luYyAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHRhcmdldCA9IHNpZGViYXJIaXN0b3J5VGFyZ2V0KHNlbmRlcik7XG4gICAgICAgIGNvbnN0IG93bmVyID0gWy4uLnNpZGViYXJIaXN0b3J5T3duZXJzLnZhbHVlcygpXS5maW5kKHZhbHVlID0+IHZhbHVlLmlkID09PSBtZXNzYWdlLm93bmVyKTtcbiAgICAgICAgaWYgKCFvd25lcikgcmV0dXJuIHsgb2s6IGZhbHNlLCBjbG9zZWQ6IHRydWUgfTtcbiAgICAgICAgaWYgKCF0YXJnZXQgfHwgb3duZXIudGFyZ2V0cy5nZXQodGFyZ2V0KSAhPT0gbWVzc2FnZS5kb2N1bWVudFRva2VuIHx8ICFhd2FpdCBuYXRpdmVQYW5lbElkZW50aXR5KG93bmVyLnNlbmRlciwgb3duZXIud2luZG93SWQpKSByZXR1cm4geyBvazogZmFsc2UgfTtcbiAgICAgICAgaWYgKCFTSURFQkFSX0NIQVRfTU9ERVMuaGFzKG1lc3NhZ2UuYWN0aW9uKSB8fCAhTnVtYmVyLmlzU2FmZUludGVnZXIobWVzc2FnZS5lcG9jaCkgfHwgbWVzc2FnZS5lcG9jaCA8IDBcbiAgICAgICAgICAgIHx8IHR5cGVvZiBtZXNzYWdlLmlkICE9PSAnc3RyaW5nJyB8fCAhL15bYS1mMC05LV17MzZ9JC8udGVzdChtZXNzYWdlLmlkKVxuICAgICAgICAgICAgfHwgIVsnYXBwZW5kJywgJ2NsZWFyJ10uaW5jbHVkZXMobWVzc2FnZS5vcGVyYXRpb24pKSByZXR1cm4geyBvazogZmFsc2UgfTtcbiAgICAgICAgaWYgKG1lc3NhZ2Uub3BlcmF0aW9uID09PSAnYXBwZW5kJykge1xuICAgICAgICAgICAgY29uc3QgZW50cnkgPSBtZXNzYWdlLmVudHJ5O1xuICAgICAgICAgICAgaWYgKCFlbnRyeSB8fCBlbnRyeS5hY3Rpb24gIT09IG1lc3NhZ2UuYWN0aW9uIHx8ICFbJ3VzZXInLCAnYm90JywgJ3N5c3RlbSddLmluY2x1ZGVzKGVudHJ5LnNlbmRlcilcbiAgICAgICAgICAgICAgICB8fCAhWydtZXNzYWdlJywgJ2Vtb2ppJywgJ3RpbWVzdGFtcCcsICdxdWVyeSddLmV2ZXJ5KGtleSA9PiB0eXBlb2YgZW50cnlba2V5XSA9PT0gJ3N0cmluZycpXG4gICAgICAgICAgICAgICAgfHwgSlNPTi5zdHJpbmdpZnkoZW50cnkpLmxlbmd0aCA+IDEwMjQgKiAxMDI0KSByZXR1cm4geyBvazogZmFsc2UgfTtcbiAgICAgICAgfVxuICAgICAgICBpZiAob3duZXIucGVuZGluZy5oYXMobWVzc2FnZS5pZCkgfHwgb3duZXIucGVuZGluZy5zaXplID49IDEyOCkgcmV0dXJuIHsgb2s6IGZhbHNlIH07XG4gICAgICAgIHJldHVybiBuZXcgUHJvbWlzZShyZXNvbHZlID0+IHtcbiAgICAgICAgICAgIGNvbnN0IHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7IG93bmVyLnBlbmRpbmcuZGVsZXRlKG1lc3NhZ2UuaWQpOyByZXNvbHZlKHsgb2s6IGZhbHNlIH0pOyB9LCA1MDAwKTtcbiAgICAgICAgICAgIG93bmVyLnBlbmRpbmcuc2V0KG1lc3NhZ2UuaWQsIHsgcmVzb2x2ZSwgdGltZXIgfSk7XG4gICAgICAgICAgICB0cnkgeyBvd25lci5wb3J0LnBvc3RNZXNzYWdlKHsgZXZlbnQ6IHsgaWQ6IG1lc3NhZ2UuaWQsIG9wZXJhdGlvbjogbWVzc2FnZS5vcGVyYXRpb24sXG4gICAgICAgICAgICAgICAgZXBvY2g6IG1lc3NhZ2UuZXBvY2gsIGFjdGlvbjogbWVzc2FnZS5hY3Rpb24sIGVudHJ5OiBtZXNzYWdlLmVudHJ5IH0gfSk7IH1cbiAgICAgICAgICAgIGNhdGNoIHsgY2xlYXJUaW1lb3V0KHRpbWVyKTsgb3duZXIucGVuZGluZy5kZWxldGUobWVzc2FnZS5pZCk7IHJlc29sdmUoeyBvazogZmFsc2UsIGNsb3NlZDogdHJ1ZSB9KTsgfVxuICAgICAgICB9KTtcbiAgICB9O1xuICAgIHJ1bigpLnRoZW4ocmVwbHksICgpID0+IHJlcGx5KHsgb2s6IGZhbHNlIH0pKTsgcmV0dXJuIHRydWU7XG59XG4iLCIvLyBQcml2YXRlIG5hdGl2ZS12aWV3IGNoYW5uZWwuIE5ldmVyIGJyb2FkY2FzdCB2aWV3IGRhdGE6IHJlcGxpZXMgZ28gb25seSB0byB0aGVcbi8vIGV4YWN0IHJlcXVlc3RpbmcgbmF0aXZlIHBhbmVsLiBTaXRlL2FjY291bnQgc3RhdGUgc3RheXMgaW4gaXRzIGNvbnRlbnQgd29ybGQuXG5jb25zdCBTSURFQkFSX0ZFQVRVUkVTID0gT2JqZWN0LmZyZWV6ZShbJ2NoZWNrSGF0aWtvJywgJ2NoZWNrSGF0aWtvQm9udXNlcycsICd0b2RheScsICd0b21vcnJvdycsXG4gICAgJ2NhbGN1bGF0b3InLCAnY2FsY3VsYXRvcl9yZXZlcnNlJywgJ2NhbGN1bGF0b3JfZGlzY291bnQnLCAnY2FsY3VsYXRvcl9zaW1wbGUnLCAnaGFja2VyJywgJ3NldHRpbmdzJ10pO1xuYXN5bmMgZnVuY3Rpb24gc2lkZWJhckRpc3BhdGNoKG1lc3NhZ2UpIHtcbiAgICBjb25zdCBbdGFiXSA9IGF3YWl0IGNocm9tZS50YWJzLnF1ZXJ5KHsgYWN0aXZlOiB0cnVlLCB3aW5kb3dJZDogbWVzc2FnZS53aW5kb3dJZCB9KTtcbiAgICBpZiAoIXN1cHBvcnRlZEFjdGlvblRhYih0YWIpKSByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbjogJ3Vuc3VwcG9ydGVkJyB9O1xuICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnNpZGViYXItY29tbWFuZCcgJiYgdGFiLmlkICE9PSBtZXNzYWdlLnRhYklkKSByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbjogJ2NoYW5nZWQnIH07XG4gICAgY29uc3QgY29tbWFuZCA9IG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6c2lkZWJhci1zdGF0dXMnXG4gICAgICAgID8geyB0eXBlOiAnbWVtY2hhdDpmZWF0dXJlLXN0YXR1cycgfSA6IHsgdHlwZTogJ21lbWNoYXQ6b3Blbi1mZWF0dXJlJywgZmVhdHVyZTogbWVzc2FnZS5mZWF0dXJlIH07XG4gICAgbGV0IHJlcGx5O1xuICAgIHRyeSB7IHJlcGx5ID0gYXdhaXQgY2hyb21lLnRhYnMuc2VuZE1lc3NhZ2UodGFiLmlkLCBjb21tYW5kLCB7IGZyYW1lSWQ6IDAgfSk7IH1cbiAgICBjYXRjaCB7IHJldHVybiB7IG9rOiBmYWxzZSwgcmVhc29uOiAnbWlzc2luZycgfTsgfVxuICAgIGlmICghcmVwbHk/Lm9rKSByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbjogWydzdG9yYWdlJywgJ2NvbmZsaWN0J10uaW5jbHVkZXMocmVwbHk/LnJlYXNvbikgPyByZXBseS5yZWFzb24gOiAnZmFpbGVkJyB9O1xuICAgIC8vIE5ldmVyIGZvcndhcmQgYW4gYXJiaXRyYXJ5IGNvbnRlbnQgcmVwbHksIHRhYiB0aXRsZSwgVVJMIHBhdGgvcXVlcnkgb3IgcGVyc2lzdGVkIGRhdGEuXG4gICAgcmV0dXJuIHsgb2s6IHRydWUsIHRhYklkOiB0YWIuaWQsIGhvc3Q6IG5ldyBVUkwodGFiLnVybCkuaG9zdG5hbWUgfTtcbn1cblxuLy8gQSBwYW5lbCdzIHRhcmdldCBpcyBjYXB0dXJlZCBvbmNlIGFuZCB0aGVuIHJlYWQsIG5ldmVyIHJlY29tcHV0ZWQgZnJvbSB0aGVcbi8vIGxpdmUgdGFiIFVSTDoge3RhYklkLCB3aW5kb3dJZCwgb3JpZ2luLCBzdXBwb3J0ZWR9LiBUaGUgb3JpZ2luIChhbmQgd2l0aCBpdFxuLy8gdGhlIHByaXZhdGUgYnVja2V0KSB0aGVyZWZvcmUgc3RheXMgcHV0IHdoaWxlIHRoZSBib3VuZCB0YWIgbmF2aWdhdGVzLCBsb3Nlc1xuLy8gZm9jdXMgb3IgaXMgcmVzdG9yZWQuIE9ubHkgYW4gZXhwbGljaXQgKHJlKWJpbmQgKG5vIHRhYklkKSBvciBhIHRhYi93aW5kb3dcbi8vIG1pc21hdGNoIHJld3JpdGVzIGl0OyBsaXZlbmVzcyBpcyBjaGVja2VkIHNlcGFyYXRlbHkuXG4vLyBNVjMga2lsbHMgdGhlIHdvcmtlciBhZnRlciBpZGxlIHRpbWUsIHNvIHRoZSBNYXAgYWxvbmUgd291bGQgcmVzdG9yZSBmcm9tIHRoZVxuLy8gZ2xvYmFsIGxhc3Qtb3JpZ2luIGd1ZXNzIG9uIHdha2UuIEEgY29weSBwZXIgcGFuZWwgZG9jdW1lbnQgbGl2ZXMgaW5cbi8vIGNocm9tZS5zdG9yYWdlLnNlc3Npb24gKGJyb3dzZXIgbGlmZXRpbWUsIG5ldmVyIGRpc2spIGFuZCBpcyByZWFkIGJhY2sgZmlyc3QuXG5jb25zdCBTSURFQkFSX0JJTkRJTkdfS0VZID0gJ21lbWNoYXRTaWRlYmFyQmluZGluZ192MSc7XG5jb25zdCBTSURFQkFSX0JJTkRJTkdfTUFYX0FHRV9NUyA9IDI0ICogNjAgKiA2MCAqIDEwMDA7XG5jb25zdCBzaWRlYmFyQmluZGluZ3MgPSBuZXcgTWFwKCk7XG5sZXQgc2lkZWJhckJpbmRpbmdSZWNvcmRzID0gbnVsbDtcbmxldCBzaWRlYmFyQmluZGluZ0NoYWluID0gUHJvbWlzZS5yZXNvbHZlKCk7XG5hc3luYyBmdW5jdGlvbiBzaWRlYmFyQmluZGluZ0xvYWQoKSB7XG4gICAgaWYgKHNpZGViYXJCaW5kaW5nUmVjb3JkcykgcmV0dXJuIHNpZGViYXJCaW5kaW5nUmVjb3JkcztcbiAgICB0cnkge1xuICAgICAgICBjb25zdCBzYXZlZCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLmdldChTSURFQkFSX0JJTkRJTkdfS0VZKSlbU0lERUJBUl9CSU5ESU5HX0tFWV07XG4gICAgICAgIHNpZGViYXJCaW5kaW5nUmVjb3JkcyA9IHNhdmVkICYmIHR5cGVvZiBzYXZlZCA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoc2F2ZWQpID8gc2F2ZWQgOiB7fTtcbiAgICB9IGNhdGNoIHtcbiAgICAgICAgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdlcnJvcicsIHNjb3BlOiAnc2lkZWJhcicsIGV2ZW50OiAnYmluZGluZy1zdG9yYWdlJywgZGV0YWlsOiB7IHJlYXNvbjogJ3JlYWQnIH0gfSwgJ3dvcmtlcicpO1xuICAgICAgICBzaWRlYmFyQmluZGluZ1JlY29yZHMgPSB7fTtcbiAgICB9XG4gICAgcmV0dXJuIHNpZGViYXJCaW5kaW5nUmVjb3Jkcztcbn1cbmZ1bmN0aW9uIHNpZGViYXJCaW5kaW5nVmFsaWQoYmluZGluZykge1xuICAgIHJldHVybiAhIWJpbmRpbmcgJiYgTnVtYmVyLmlzSW50ZWdlcihiaW5kaW5nLnRhYklkKSAmJiBiaW5kaW5nLnRhYklkID49IDBcbiAgICAgICAgJiYgTnVtYmVyLmlzSW50ZWdlcihiaW5kaW5nLndpbmRvd0lkKSAmJiBiaW5kaW5nLndpbmRvd0lkID49IDBcbiAgICAgICAgJiYgdHlwZW9mIGJpbmRpbmcub3JpZ2luID09PSAnc3RyaW5nJyAmJiB0eXBlb2YgYmluZGluZy5zdXBwb3J0ZWQgPT09ICdib29sZWFuJztcbn1cbi8vIE9uZSBvd25lciwgb25lIGFzc2lnbm1lbnQ6IG9ubHkgYW4gZXhwbGljaXQgcmViaW5kIG9yIGEgcG9zdC1zbGVlcCByZWJ1aWxkXG4vLyB3cml0ZXMuIFJld3JpdGluZyBieSBwYW5lbCBVUkwgYm91bmRzIHRoZSByZWNvcmQgc2V0OyBzdGFsZSBlbnRyaWVzIGFyZVxuLy8gZHJvcHBlZCBoZXJlIGluc3RlYWQgb2YgYnkgYSBzZXBhcmF0ZSBjb2xsZWN0b3IuXG5mdW5jdGlvbiBzaWRlYmFyQmluZGluZ1NhdmUocGFuZWxVcmwsIGJpbmRpbmcpIHtcbiAgICBjb25zdCB3b3JrID0gc2lkZWJhckJpbmRpbmdDaGFpbi50aGVuKGFzeW5jICgpID0+IHtcbiAgICAgICAgY29uc3QgcmVjb3JkcyA9IGF3YWl0IHNpZGViYXJCaW5kaW5nTG9hZCgpO1xuICAgICAgICBjb25zdCBjdXRvZmYgPSBEYXRlLm5vdygpIC0gU0lERUJBUl9CSU5ESU5HX01BWF9BR0VfTVM7XG4gICAgICAgIGNvbnN0IG5leHQgPSB7fTtcbiAgICAgICAgZm9yIChjb25zdCBba2V5LCB2YWx1ZV0gb2YgT2JqZWN0LmVudHJpZXMocmVjb3JkcykpIHtcbiAgICAgICAgICAgIGlmIChrZXkgIT09IHBhbmVsVXJsICYmIHNpZGViYXJCaW5kaW5nVmFsaWQodmFsdWUpICYmIHR5cGVvZiB2YWx1ZS5hdCA9PT0gJ251bWJlcicgJiYgdmFsdWUuYXQgPj0gY3V0b2ZmKSBuZXh0W2tleV0gPSB2YWx1ZTtcbiAgICAgICAgfVxuICAgICAgICBuZXh0W3BhbmVsVXJsXSA9IHsgdGFiSWQ6IGJpbmRpbmcudGFiSWQsIHdpbmRvd0lkOiBiaW5kaW5nLndpbmRvd0lkLCBvcmlnaW46IGJpbmRpbmcub3JpZ2luLFxuICAgICAgICAgICAgc3VwcG9ydGVkOiBiaW5kaW5nLnN1cHBvcnRlZCwgYXQ6IERhdGUubm93KCkgfTtcbiAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5zZXQoeyBbU0lERUJBUl9CSU5ESU5HX0tFWV06IG5leHQgfSk7XG4gICAgICAgIHNpZGViYXJCaW5kaW5nUmVjb3JkcyA9IG5leHQ7XG4gICAgfSk7XG4gICAgc2lkZWJhckJpbmRpbmdDaGFpbiA9IHdvcmsuY2F0Y2goKCkgPT4ge30pO1xuICAgIC8vIEEgZmFpbGVkIHdyaXRlIGZhbGxzIGJhY2sgdG8gdGhlIGluLW1lbW9yeSBiaW5kaW5nIGZvciB0aGlzIHdvcmtlcidzIGxpZmUuXG4gICAgcmV0dXJuIHdvcmsuY2F0Y2goKCkgPT4ge1xuICAgICAgICBtZW1jaGF0RGVidWdSZWNvcmQoeyBsZXZlbDogJ2Vycm9yJywgc2NvcGU6ICdzaWRlYmFyJywgZXZlbnQ6ICdiaW5kaW5nLXN0b3JhZ2UnLCBkZXRhaWw6IHsgcmVhc29uOiAnd3JpdGUnIH0gfSwgJ3dvcmtlcicpO1xuICAgIH0pO1xufVxuZnVuY3Rpb24gc2lkZWJhckJpbmRpbmdMb2coYmluZGluZywgc291cmNlKSB7XG4gICAgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdpbmZvJywgc2NvcGU6ICdzaWRlYmFyJywgZXZlbnQ6ICdiaW5kaW5nLWNyZWF0ZWQnLCBkZXRhaWw6IHtcbiAgICAgICAgdGFiSWQ6IGJpbmRpbmcudGFiSWQsIG9yaWdpbjogYmluZGluZy5vcmlnaW4sIHN1cHBvcnRlZDogYmluZGluZy5zdXBwb3J0ZWQsIHNvdXJjZVxuICAgIH0gfSwgJ3dvcmtlcicpO1xufVxuZnVuY3Rpb24gc2lkZWJhckJpbmRpbmdNaXNtYXRjaChleHBlY3RlZCwgYWN0dWFsKSB7XG4gICAgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICd3YXJuJywgc2NvcGU6ICdzaWRlYmFyJywgZXZlbnQ6ICdiaW5kaW5nLW1pc21hdGNoJywgZGV0YWlsOiB7XG4gICAgICAgIGV4cGVjdGVkOiB7IHRhYklkOiBleHBlY3RlZC50YWJJZCwgb3JpZ2luOiBleHBlY3RlZC5vcmlnaW4gfSxcbiAgICAgICAgYWN0dWFsOiB7IHRhYklkOiBhY3R1YWwudGFiSWQsIHdpbmRvd0lkOiBhY3R1YWwud2luZG93SWQgfVxuICAgIH0gfSwgJ3dvcmtlcicpO1xufVxuZnVuY3Rpb24gc2lkZWJhckRlYnVnSG9zdChvcmlnaW4pIHtcbiAgICB0cnkgeyByZXR1cm4gdHlwZW9mIG9yaWdpbiA9PT0gJ3N0cmluZycgPyBuZXcgVVJMKG9yaWdpbikuaG9zdG5hbWUgOiBudWxsOyB9XG4gICAgY2F0Y2ggeyByZXR1cm4gbnVsbDsgfVxufVxuZnVuY3Rpb24gc2lkZWJhckNsaWNrSWQobWVzc2FnZSkge1xuICAgIGNvbnN0IGlkID0gbWVzc2FnZS5jbGlja0lkO1xuICAgIHJldHVybiBtZXNzYWdlLmV2ZW50ID09PSAnY2xpY2snICYmIHR5cGVvZiBpZCA9PT0gJ3N0cmluZycgJiYgL15bZy12XXszMn0kLy50ZXN0KGlkKSA/IGlkIDogbnVsbDtcbn1cbi8vIEEgZmFpbGVkIHZpZXcgaXMgdGhlIHNpZ25hbCBhIHBhbmVsLW9ubHkgcmVwb3J0IHVzdWFsbHkgbGFja3M6IGtlZXAgdGhlIGV4YWN0XG4vLyByZWFzb24gYW5kIHdoaWNoIGNhcHR1cmVkIGJpbmRpbmcgcHJvZHVjZWQgaXQsIG5ldmVyIHBhZ2UgY29udGVudC5cbmZ1bmN0aW9uIHNpZGViYXJEZWJ1Z0ZhaWx1cmUobWVzc2FnZSwgYmluZGluZywgcmVhc29uKSB7XG4gICAgY29uc3QgY2xpY2tJZCA9IHNpZGViYXJDbGlja0lkKG1lc3NhZ2UpO1xuICAgIG1lbWNoYXREZWJ1Z1JlY29yZCh7IGxldmVsOiAnZXJyb3InLCBzY29wZTogJ3NpZGViYXInLCBldmVudDogJ3ZpZXctZmFpbGVkJywgZGV0YWlsOiB7XG4gICAgICAgIHJlYXNvbiwgdGFiSWQ6IE51bWJlci5pc0ludGVnZXIoYmluZGluZz8udGFiSWQpID8gYmluZGluZy50YWJJZCA6IChOdW1iZXIuaXNJbnRlZ2VyKG1lc3NhZ2UudGFiSWQpID8gbWVzc2FnZS50YWJJZCA6IG51bGwpLFxuICAgICAgICBzdXBwb3J0ZWQ6IGJpbmRpbmc/LnN1cHBvcnRlZCA9PT0gdHJ1ZSwgaG9zdDogc2lkZWJhckRlYnVnSG9zdChiaW5kaW5nPy5vcmlnaW4pLCAuLi4oY2xpY2tJZCA/IHsgY2xpY2tJZCB9IDoge30pXG4gICAgfSB9LCAnd29ya2VyJyk7XG59XG5hc3luYyBmdW5jdGlvbiBzaWRlYmFyQmluZGluZ0ZvcihtZXNzYWdlLCBzZW5kZXIpIHtcbiAgICBjb25zdCBjdXJyZW50ID0gc2lkZWJhckJpbmRpbmdzLmdldChzZW5kZXIudXJsKTtcbiAgICBpZiAobWVzc2FnZS50YWJJZCA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICAgIGNvbnN0IFthY3RpdmVdID0gYXdhaXQgY2hyb21lLnRhYnMucXVlcnkoeyBhY3RpdmU6IHRydWUsIHdpbmRvd0lkOiBtZXNzYWdlLndpbmRvd0lkIH0pO1xuICAgICAgICBpZiAoIWFjdGl2ZSkgcmV0dXJuIHsgcmVhc29uOiAnY2hhbmdlZCcgfTtcbiAgICAgICAgY29uc3Qgc3VwcG9ydGVkID0gc3VwcG9ydGVkQWN0aW9uVGFiKGFjdGl2ZSk7XG4gICAgICAgIGNvbnN0IG9yaWdpbiA9IHN1cHBvcnRlZCA/IG5ldyBVUkwoYWN0aXZlLnVybCkub3JpZ2luIDogYXdhaXQgbmF0aXZlTGFzdE9yaWdpbigpO1xuICAgICAgICBjb25zdCBiaW5kaW5nID0geyB0YWJJZDogYWN0aXZlLmlkLCB3aW5kb3dJZDogbWVzc2FnZS53aW5kb3dJZCwgb3JpZ2luLCBzdXBwb3J0ZWQgfTtcbiAgICAgICAgc2lkZWJhckJpbmRpbmdzLnNldChzZW5kZXIudXJsLCBiaW5kaW5nKTtcbiAgICAgICAgc2lkZWJhckJpbmRpbmdMb2coYmluZGluZywgJ2V4cGxpY2l0Jyk7XG4gICAgICAgIGF3YWl0IHNpZGViYXJCaW5kaW5nU2F2ZShzZW5kZXIudXJsLCBiaW5kaW5nKTtcbiAgICAgICAgcmV0dXJuIHsgYmluZGluZyB9O1xuICAgIH1cbiAgICBpZiAoY3VycmVudCkge1xuICAgICAgICAvLyBUaGUgYmluZGluZyBpcyBpbW11dGFibGUgZm9yIGl0cyBsaWZlOyBhIHBvbGwgbmFtaW5nIGFub3RoZXIgdGFiIGlzIGFcbiAgICAgICAgLy8gc3RhbGUgb3IgZm9yZWlnbiByZXF1ZXN0LCBub3QgYSByZWJpbmQuXG4gICAgICAgIGlmIChjdXJyZW50LnRhYklkICE9PSBtZXNzYWdlLnRhYklkIHx8IGN1cnJlbnQud2luZG93SWQgIT09IG1lc3NhZ2Uud2luZG93SWQpIHtcbiAgICAgICAgICAgIHNpZGViYXJCaW5kaW5nTWlzbWF0Y2goY3VycmVudCwgbWVzc2FnZSk7XG4gICAgICAgICAgICByZXR1cm4geyByZWFzb246ICdjaGFuZ2VkJyB9O1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IGJpbmRpbmc6IGN1cnJlbnQgfTtcbiAgICB9XG4gICAgLy8gVGhlIHdvcmtlciBzbGVwdCBvciByZXN0YXJ0ZWQuIFJlYWQgdGhlIHBhbmVsJ3Mgb3duIGNhcHR1cmVkIHJlY29yZCBmcm9tXG4gICAgLy8gc2Vzc2lvbiBzdG9yYWdlIGZpcnN0OiB0aGF0IGNvcHkgaXMgdGhlIGZpeCBmb3IgYSBzaWxlbnRseSBtb3ZpbmcgcHJpdmF0ZVxuICAgIC8vIGJ1Y2tldC4gT25seSBhIHBhbmVsIHdpdGhvdXQgYW55IHJlY29yZCBpcyByZWJ1aWx0IGZyb20gbGl2ZSB0YWIgc3RhdGUuXG4gICAgY29uc3Qgc2F2ZWQgPSAoYXdhaXQgc2lkZWJhckJpbmRpbmdMb2FkKCkpW3NlbmRlci51cmxdO1xuICAgIGlmIChzaWRlYmFyQmluZGluZ1ZhbGlkKHNhdmVkKSAmJiBzYXZlZC53aW5kb3dJZCA9PT0gbWVzc2FnZS53aW5kb3dJZCkge1xuICAgICAgICBpZiAoc2F2ZWQudGFiSWQgIT09IG1lc3NhZ2UudGFiSWQpIHtcbiAgICAgICAgICAgIHNpZGViYXJCaW5kaW5nTWlzbWF0Y2goc2F2ZWQsIG1lc3NhZ2UpO1xuICAgICAgICAgICAgcmV0dXJuIHsgcmVhc29uOiAnY2hhbmdlZCcgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBiaW5kaW5nID0geyB0YWJJZDogc2F2ZWQudGFiSWQsIHdpbmRvd0lkOiBzYXZlZC53aW5kb3dJZCwgb3JpZ2luOiBzYXZlZC5vcmlnaW4sIHN1cHBvcnRlZDogc2F2ZWQuc3VwcG9ydGVkIH07XG4gICAgICAgIHNpZGViYXJCaW5kaW5ncy5zZXQoc2VuZGVyLnVybCwgYmluZGluZyk7XG4gICAgICAgIHNpZGViYXJCaW5kaW5nTG9nKGJpbmRpbmcsICdzZXNzaW9uJyk7XG4gICAgICAgIGF3YWl0IHNpZGViYXJCaW5kaW5nU2F2ZShzZW5kZXIudXJsLCBiaW5kaW5nKTtcbiAgICAgICAgcmV0dXJuIHsgYmluZGluZyB9O1xuICAgIH1cbiAgICBsZXQgdGFiO1xuICAgIHRyeSB7IHRhYiA9IGF3YWl0IGNocm9tZS50YWJzLmdldChtZXNzYWdlLnRhYklkKTsgfSBjYXRjaCB7XG4gICAgICAgIHNpZGViYXJEZWJ1Z0ZhaWx1cmUobWVzc2FnZSwgbnVsbCwgJ2Nsb3NlZCcpO1xuICAgICAgICByZXR1cm4geyByZWFzb246ICdjbG9zZWQnIH07XG4gICAgfVxuICAgIGlmICh0YWIud2luZG93SWQgIT09IG1lc3NhZ2Uud2luZG93SWQpIHtcbiAgICAgICAgc2lkZWJhckRlYnVnRmFpbHVyZShtZXNzYWdlLCB7IHRhYklkOiB0YWIuaWQsIHdpbmRvd0lkOiB0YWIud2luZG93SWQsIG9yaWdpbjogbnVsbCwgc3VwcG9ydGVkOiBmYWxzZSB9LCAnY2hhbmdlZCcpO1xuICAgICAgICByZXR1cm4geyByZWFzb246ICdjaGFuZ2VkJyB9O1xuICAgIH1cbiAgICBjb25zdCBzdXBwb3J0ZWQgPSBzdXBwb3J0ZWRBY3Rpb25UYWIodGFiKTtcbiAgICBjb25zdCBvcmlnaW4gPSBzdXBwb3J0ZWQgPyBuZXcgVVJMKHRhYi51cmwpLm9yaWdpbiA6IGF3YWl0IG5hdGl2ZUxhc3RPcmlnaW4oKTtcbiAgICBjb25zdCBiaW5kaW5nID0geyB0YWJJZDogdGFiLmlkLCB3aW5kb3dJZDogbWVzc2FnZS53aW5kb3dJZCwgb3JpZ2luLCBzdXBwb3J0ZWQgfTtcbiAgICBzaWRlYmFyQmluZGluZ3Muc2V0KHNlbmRlci51cmwsIGJpbmRpbmcpO1xuICAgIC8vIEEgcmVjb3ZlcmVkIGJpbmRpbmcgd2FzIHJlYnVpbHQgYWZ0ZXIgd29ya2VyIHN1c3BlbnNpb24gd2l0aG91dCBhbnkgc2F2ZWRcbiAgICAvLyByZWNvcmQ7IHVubGlrZSBhbiBleHBsaWNpdCBzZWxlY3Rpb24gaXQgcmUtcmVhZHMgY3VycmVudCB0YWIgc3RhdGUsIHdoaWNoXG4gICAgLy8gaXMgdGhlIHJpc2t5IGNhc2UgYW5kIHNob3VsZCBzdGF5IHJhcmUuXG4gICAgc2lkZWJhckJpbmRpbmdMb2coYmluZGluZywgJ3JlY292ZXJlZCcpO1xuICAgIGF3YWl0IHNpZGViYXJCaW5kaW5nU2F2ZShzZW5kZXIudXJsLCBiaW5kaW5nKTtcbiAgICByZXR1cm4geyBiaW5kaW5nIH07XG59XG4vLyBBdmFpbGFiaWxpdHkgb25seTogdGhlIHRhYiBleGlzdHMsIGJlbG9uZ3MgdG8gdGhlIHBhbmVsJ3Mgd2luZG93IGFuZCBpcyBub3Rcbi8vIGRpc2NhcmRlZC91bmxvYWRlZC4gV2hldGhlciB0aGUgcGFnZSBpcyBhIHN1cHBvcnRlZCBzaXRlIGlzIGNhcHR1cmVkIHBvbGljeSBpblxuLy8gdGhlIGJpbmRpbmcsIG5vdCBhIGxpdmVuZXNzIHRlc3QuXG5hc3luYyBmdW5jdGlvbiBzaWRlYmFyQm91bmRUYWIobWVzc2FnZSwgYmluZGluZykge1xuICAgIGxldCB0YWI7XG4gICAgdHJ5IHsgdGFiID0gYXdhaXQgY2hyb21lLnRhYnMuZ2V0KGJpbmRpbmcudGFiSWQpOyB9IGNhdGNoIHsgcmV0dXJuIHsgcmVhc29uOiAnY2xvc2VkJyB9OyB9XG4gICAgaWYgKHRhYi53aW5kb3dJZCAhPT0gbWVzc2FnZS53aW5kb3dJZCkgcmV0dXJuIHsgcmVhc29uOiAnY2hhbmdlZCcgfTtcbiAgICBpZiAodGFiLnN0YXR1cyA9PT0gJ3VubG9hZGVkJyB8fCB0YWIuZGlzY2FyZGVkID09PSB0cnVlKSByZXR1cm4geyByZWFzb246ICdtaXNzaW5nJyB9O1xuICAgIHJldHVybiB7IHRhYiB9O1xufVxuLy8gVGhlIFVJIHZpZXcvZXZlbnQgY2hhbm5lbCBpcyBzZXJ2ZWQgZXhjbHVzaXZlbHkgYnkgdGhlIHBhbmVsJ3Mgb3duXG4vLyBleHRlbnNpb24taG9zdGVkIHJ1bnRpbWUuIFRoZSBib3VuZCB0YWIgaXMgb25seSBhbiBvcHRpb25hbCBzaXRlLWFjdGlvbiB0YXJnZXQ6XG4vLyBpdHMgbGl2ZW5lc3MgYW5kIHN1cHBvcnQgZGVjaWRlIHRoZSBzZXBhcmF0ZSBgc2l0ZWAgZmxhZywgbmV2ZXIgd2hldGhlciB0aGVcbi8vIHBhbmVsIGtlZXBzIHJlbmRlcmluZy4gTm8gcmVxdWVzdCBpcyBldmVyIGRlbGl2ZXJlZCB0byB0aGUgc2l0ZSBjb250ZW50IHdvcmxkLlxuZnVuY3Rpb24gc2lkZWJhckRvY3VtZW50Q29udGV4dCh0YWIpIHtcbiAgICBpZiAoIXRhYiB8fCB0eXBlb2YgdGFiLnVybCAhPT0gJ3N0cmluZycpIHJldHVybiBudWxsO1xuICAgIGxldCBoYXNoO1xuICAgIHRyeSB7IGhhc2ggPSBuZXcgVVJMKHRhYi51cmwpLmhhc2g7IH0gY2F0Y2ggeyByZXR1cm4gbnVsbDsgfVxuICAgIGNvbnN0IG1hdGNoID0gaGFzaC5tYXRjaCgvXiMoY3VzdG9tZXJvcmRlcnxkZW1hbmQpXFwvZWRpdFxcP2lkPShbMC05YS1mQS1GLV17OCw2NH0pJC8pO1xuICAgIHJldHVybiBtYXRjaCA/IHsgdHlwZTogbWF0Y2hbMV0sIGlkOiBtYXRjaFsyXSB9IDogbnVsbDtcbn1cbmFzeW5jIGZ1bmN0aW9uIHNpZGViYXJWaWV3RGlzcGF0Y2gobWVzc2FnZSwgc2VuZGVyKSB7XG4gICAgY29uc3QgcmVzb2x2ZWQgPSBhd2FpdCBzaWRlYmFyQmluZGluZ0ZvcihtZXNzYWdlLCBzZW5kZXIpO1xuICAgIGlmICghcmVzb2x2ZWQuYmluZGluZykge1xuICAgICAgICBzaWRlYmFyRGVidWdGYWlsdXJlKG1lc3NhZ2UsIG51bGwsIHJlc29sdmVkLnJlYXNvbiB8fCAnY2hhbmdlZCcpO1xuICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbjogcmVzb2x2ZWQucmVhc29uIHx8ICdjaGFuZ2VkJyB9O1xuICAgIH1cbiAgICBjb25zdCBiaW5kaW5nID0gcmVzb2x2ZWQuYmluZGluZztcbiAgICBjb25zdCBvcmlnaW4gPSBiaW5kaW5nLm9yaWdpbjtcbiAgICBjb25zdCBib3VuZCA9IGF3YWl0IHNpZGViYXJCb3VuZFRhYihtZXNzYWdlLCBiaW5kaW5nKTtcbiAgICBjb25zdCB0YWIgPSBib3VuZC50YWI7XG4gICAgLy8gU2l0ZSBhdmFpbGFiaWxpdHkgaXMgYSBzZXBhcmF0ZSBjYXBhYmlsaXR5LiBBIG1pc3NpbmcsIGRpc2NhcmRlZCBvclxuICAgIC8vIG5hdmlnYXRlZCBwYWdlIG9ubHkgcmVtb3ZlcyB0aGUgc2l0ZS1hY3Rpb24gdGFyZ2V0IGFuZCB0aGUgZG9jdW1lbnQgY29udGV4dDtcbiAgICAvLyB0aGUgY2FwdHVyZWQgb3JpZ2luIGtlZXBzIHJlbmRlcmluZyB0aGUgVUkgZnJvbSB0aGUgcHJpdmF0ZSBydW50aW1lLlxuICAgIGlmICghdGFiICYmIGJvdW5kLnJlYXNvbiA9PT0gJ2NoYW5nZWQnKSB7XG4gICAgICAgIHNpZGViYXJEZWJ1Z0ZhaWx1cmUobWVzc2FnZSwgYmluZGluZywgJ2NoYW5nZWQnKTtcbiAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCByZWFzb246ICdjaGFuZ2VkJyB9O1xuICAgIH1cbiAgICBjb25zdCBzaXRlID0gISF0YWIgJiYgYmluZGluZy5zdXBwb3J0ZWQgJiYgc3VwcG9ydGVkQWN0aW9uVGFiKHRhYikgJiYgbmV3IFVSTCh0YWIudXJsKS5vcmlnaW4gPT09IG9yaWdpbjtcbiAgICAvLyBUaGUgaGlzdG9yeSBjaGFubmVsIGlzIGEgcHJpdmF0ZSBwZXItcGFuZWwgc2luaywgbmV2ZXIgYSBwcmVjb25kaXRpb24gZm9yXG4gICAgLy8gcmVuZGVyaW5nOiBhIHBhbmVsIHRoYXQgbG9zdCBpdCBzdGlsbCBzaG93cyB0aGUgdmlldyBhbmQgcmVwb3J0cyBpdHMgb3duXG4gICAgLy8gaGlzdG9yeSBlcnJvciwgZXhhY3RseSBhcyBhIG1pc3NpbmcgY3JlZGVudGlhbHMgcGF0aCBtdXN0IHN0YXkgZmFpbC1jbG9zZWRcbiAgICAvLyBmb3Igc3RvcmFnZSBhbG9uZS5cbiAgICBjb25zdCBoaXN0b3J5ID0gc2lkZWJhckhpc3RvcnlPd25lcnMuZ2V0KHNlbmRlci51cmwpO1xuICAgIGNvbnN0IGNsaWNrSWQgPSBzaWRlYmFyQ2xpY2tJZChtZXNzYWdlKTtcbiAgICBjb25zdCByZXF1ZXN0ID0gbWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpzaWRlYmFyLXZpZXcnXG4gICAgICAgID8geyB0eXBlOiAnbWVtY2hhdDp2aWV3LXNuYXBzaG90JyB9XG4gICAgICAgIDogeyB0eXBlOiAnbWVtY2hhdDp2aWV3LWV2ZW50JywgZG9jdW1lbnRUb2tlbjogbWVzc2FnZS5kb2N1bWVudFRva2VuLFxuICAgICAgICAgICAga2V5OiBtZXNzYWdlLmtleSwgZXZlbnQ6IG1lc3NhZ2UuZXZlbnQsIHZhbHVlOiBtZXNzYWdlLnZhbHVlLFxuICAgICAgICAgICAgY2hlY2tlZDogbWVzc2FnZS5jaGVja2VkLCBzZWxlY3RlZDogbWVzc2FnZS5zZWxlY3RlZCxcbiAgICAgICAgICAgIC4uLihtZXNzYWdlLmV2ZW50ID09PSAnY2xpY2snICYmIG1lc3NhZ2UudHJ1c3RlZEdlc3R1cmUgPT09IHRydWUgPyB7IHRydXN0ZWRHZXN0dXJlOiB0cnVlIH0gOiB7fSksXG4gICAgICAgICAgICAuLi4oY2xpY2tJZCA/IHsgY2xpY2tJZCB9IDoge30pLFxuICAgICAgICAgICAgLi4uKG1lc3NhZ2UuZXZlbnQgPT09ICdlbnRlcicgPyB7IGV2ZW50SWQ6IG1lc3NhZ2UuZXZlbnRJZCB9IDoge30pIH07XG4gICAgLy8gRm9yd2FyZCB0aGUgcGFuZWwncyBFVGFnIG9ubHkgb24gc25hcHNob3QgcG9sbHM7IGV2ZW50cyBhbHdheXMgbmVlZCB0aGVcbiAgICAvLyBmdWxsIHZpZXcuIFVua25vd24gZmllbGRzIHN0YXkgYWJzZW50IHNvIG9sZCBjb250ZW50IHdvcmxkcyBzZWUgYW5cbiAgICAvLyBvcmRpbmFyeSByZXF1ZXN0LlxuICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnNpZGViYXItdmlldycgJiYgdHlwZW9mIG1lc3NhZ2Uua25vd25IYXNoID09PSAnc3RyaW5nJykgcmVxdWVzdC5rbm93bkhhc2ggPSBtZXNzYWdlLmtub3duSGFzaDtcbiAgICBpZiAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpzaWRlYmFyLXZpZXcnICYmIHR5cGVvZiBtZXNzYWdlLmtub3duRG9jdW1lbnRUb2tlbiA9PT0gJ3N0cmluZycpIHJlcXVlc3Qua25vd25Eb2N1bWVudFRva2VuID0gbWVzc2FnZS5rbm93bkRvY3VtZW50VG9rZW47XG4gICAgLy8gVGhlIHBhbmVsJ3MgY2hhdCBtZW1vcnkgaXMgYWRkcmVzc2VkIGJ5IG93bmVyIGlkIHBsdXMgdGhlIGV4YWN0IGRvY3VtZW50XG4gICAgLy8gdG9rZW4gdGhhdCB3aWxsIGFuc3dlciBpdDsgYSByZXdyaXR0ZW4gZXBvY2ggbWFwIGNhbiBuZWl0aGVyIG1vdmUgYW5cbiAgICAvLyBhbnN3ZXIgaW50byBhbm90aGVyIG1vZGUgbm9yIHJldml2ZSBhIGNsZWFyZWQgaGlzdG9yeS5cbiAgICBpZiAoaGlzdG9yeSkge1xuICAgICAgICByZXF1ZXN0Lmhpc3RvcnlPd25lciA9IGhpc3RvcnkuaWQ7XG4gICAgICAgIHJlcXVlc3QuY2hhdE1vZGUgPSBTSURFQkFSX0ZFQVRVUkVTLmluY2x1ZGVzKG1lc3NhZ2UuY2hhdE1vZGUpID8gbWVzc2FnZS5jaGF0TW9kZSA6IG51bGw7XG4gICAgICAgIHJlcXVlc3QuY2hhdEVwb2NocyA9IE9iamVjdC5mcm9tRW50cmllcyhbLi4uU0lERUJBUl9DSEFUX01PREVTXS5tYXAobW9kZSA9PlxuICAgICAgICAgICAgW21vZGUsIE51bWJlci5pc1NhZmVJbnRlZ2VyKG1lc3NhZ2UuY2hhdEVwb2Nocz8uW21vZGVdKSAmJiBtZXNzYWdlLmNoYXRFcG9jaHNbbW9kZV0gPj0gMCA/IG1lc3NhZ2UuY2hhdEVwb2Noc1ttb2RlXSA6IDBdKSk7XG4gICAgfVxuICAgIC8vIFRoZSBib3VuZGVkIG9wZW4tZG9jdW1lbnQgY29udGV4dCBpcyBkZXJpdmVkIG9ubHkgZnJvbSB0aGUgY2FwdHVyZWQgdGFiIFVSTFxuICAgIC8vIGFuZCBvbmx5IHdoaWxlIHRoYXQgcGFnZSBpcyBzdGlsbCB0aGUgc3VwcG9ydGVkIHNpdGUuIE5vIHBhdGgvcXVlcnksIHRpdGxlXG4gICAgLy8gb3IgcGFnZS1zdXBwbGllZCBzZWxlY3RvciBjcm9zc2VzIHRoZSBjaGFubmVsLlxuICAgIHJlcXVlc3QuZG9jdW1lbnRDb250ZXh0ID0gc2l0ZSA/IHNpZGViYXJEb2N1bWVudENvbnRleHQodGFiKSA6IG51bGw7XG4gICAgbGV0IGhpc3RvcnlUYXJnZXQ7XG4gICAgbGV0IHZpZXc7XG4gICAgY29uc3QgcmVsYXlDbGlja1RyYWNlID0gcm91dGUgPT4ge1xuICAgICAgICBpZiAoY2xpY2tJZCkgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdkZWJ1ZycsIHNjb3BlOiAnc2lkZWJhcicsIGV2ZW50OiAnY2xpY2stcmVsYXllZCcsIGRldGFpbDogeyBjbGlja0lkLCByb3V0ZSB9IH0sICd3b3JrZXInKTtcbiAgICB9O1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHNlc3Npb24gPSBuYXRpdmVSdW50aW1lU2Vzc2lvbnMuZ2V0KG5hdGl2ZVJ1bnRpbWVTZXNzaW9uS2V5KHNlbmRlciwgb3JpZ2luKSk7XG4gICAgICAgIGlmICghc2Vzc2lvbikge1xuICAgICAgICAgICAgLy8gVGhlIHBhbmVsJ3Mgb3duIHJ1bnRpbWUgaXMgdGhlIG9ubHkgdmlldyBob3N0LiBJZiBpdCBpcyBub3QgYm91bmQgeWV0LFxuICAgICAgICAgICAgLy8gaGFuZCB0aGUgcGFuZWwgYSBvbmUtdXNlIGNhcGFiaWxpdHkgaW5zdGVhZCBvZiBldmVyIGZhbGxpbmcgYmFjayB0b1xuICAgICAgICAgICAgLy8gdGhlIHNpdGUgY29udGVudCB3b3JsZC5cbiAgICAgICAgICAgIGlmIChtZXNzYWdlLnR5cGUgIT09ICdtZW1jaGF0OnNpZGViYXItdmlldycpIHJldHVybiB7IG9rOiBmYWxzZSwgcmVhc29uOiAnY2hhbmdlZCcgfTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCB0YWJJZDogYmluZGluZy50YWJJZCwgaG9zdDogbmV3IFVSTChvcmlnaW4pLmhvc3RuYW1lLCBzaXRlLCBuYXRpdmU6ICFzaXRlLFxuICAgICAgICAgICAgICAgIHJ1bnRpbWU6IHsgb3JpZ2luLCB0aWNrZXQ6IGF3YWl0IG5hdGl2ZVJ1bnRpbWVUaWNrZXQoc2VuZGVyLCBtZXNzYWdlLndpbmRvd0lkLCBvcmlnaW4pIH0gfTtcbiAgICAgICAgfVxuICAgICAgICBoaXN0b3J5VGFyZ2V0ID0gJ25hdGl2ZTonICsgc2Vzc2lvbi5zZW5kZXIudXJsO1xuICAgICAgICByZWxheUNsaWNrVHJhY2UoJ3J1bnRpbWUnKTtcbiAgICAgICAgdmlldyA9IGF3YWl0IG5hdGl2ZVJ1bnRpbWVSZXF1ZXN0KHNlc3Npb24sIHJlcXVlc3QpO1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgIGNvbnN0IHJlYXNvbiA9IGVycm9yPy5jb2RlID09PSAndGltZW91dCcgPyAndGltZW91dCcgOiAnbWlzc2luZyc7XG4gICAgICAgIHNpZGViYXJEZWJ1Z0ZhaWx1cmUobWVzc2FnZSwgYmluZGluZywgcmVhc29uKTtcbiAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCByZWFzb24gfTtcbiAgICB9XG4gICAgaWYgKCFhd2FpdCBuYXRpdmVQYW5lbElkZW50aXR5KHNlbmRlciwgbWVzc2FnZS53aW5kb3dJZCkpIHtcbiAgICAgICAgc2lkZWJhckRlYnVnRmFpbHVyZShtZXNzYWdlLCBiaW5kaW5nLCAnY2hhbmdlZCcpO1xuICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbjogJ2NoYW5nZWQnIH07XG4gICAgfVxuICAgIGlmICghdmlldz8ub2spIHtcbiAgICAgICAgY29uc3QgcmVhc29uID0gWydzdG9yYWdlJywgJ2NvbmZsaWN0JywgJ2NoYW5nZWQnLCAndGltZW91dCcsICd0b28tbGFyZ2UnXS5pbmNsdWRlcyh2aWV3Py5yZWFzb24pID8gdmlldy5yZWFzb24gOiAnZmFpbGVkJztcbiAgICAgICAgc2lkZWJhckRlYnVnRmFpbHVyZShtZXNzYWdlLCBiaW5kaW5nLCByZWFzb24pO1xuICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIHJlYXNvbiB9O1xuICAgIH1cbiAgICAvLyBPbmx5IGEgZmlyc3QgYmluZGluZyBvciBhbiBldmVudCBmcm9tIHRoZSB2aXNpYmxlIGJvdW5kIHRhYiByZWNvcmRzIHRoZVxuICAgIC8vIHNlbGVjdGlvbjsgYSBiYWNrZ3JvdW5kIHBvbGwgb2YgYSBub24tYWN0aXZlIHRhYiBtdXN0IG5vdCBvdmVyd3JpdGUgaXQuXG4gICAgY29uc3QgYWN0aXZlQm91bmQgPSBtZXNzYWdlLnRhYklkID09PSB1bmRlZmluZWQgfHwgKG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6c2lkZWJhci1ldmVudCdcbiAgICAgICAgJiYgKGF3YWl0IGNocm9tZS50YWJzLnF1ZXJ5KHsgYWN0aXZlOiB0cnVlLCB3aW5kb3dJZDogbWVzc2FnZS53aW5kb3dJZCB9KSlbMF0/LmlkID09PSBiaW5kaW5nLnRhYklkKTtcbiAgICBpZiAoc2l0ZSAmJiBhY3RpdmVCb3VuZCAmJiAoYXdhaXQgY2hyb21lLndpbmRvd3MuZ2V0KG1lc3NhZ2Uud2luZG93SWQpKS5mb2N1c2VkKSBhd2FpdCBuYXRpdmVSZW1lbWJlck9yaWdpbihvcmlnaW4pO1xuICAgIC8vIE9ubHkgYSB2aWV3IHRoYXQgcmVhbGx5IGFuc3dlcmVkIG1heSBiZWNvbWUgdGhlIHRhcmdldCBvZiB0aGlzIHBhbmVsJ3NcbiAgICAvLyBjaGF0IHNpbms7IGEgcmVmdXNlZCByZXF1ZXN0IG11c3Qgbm90IGJpbmQgYSBkb2N1bWVudCB0aGF0IG5ldmVyIHJlbmRlcmVkLlxuICAgIGlmIChoaXN0b3J5KSBzaWRlYmFySGlzdG9yeUJpbmQoc2VuZGVyLCBoaXN0b3J5VGFyZ2V0LCB2aWV3LmRvY3VtZW50VG9rZW4pO1xuICAgIHJldHVybiB7IG9rOiB0cnVlLCB0YWJJZDogYmluZGluZy50YWJJZCwgaG9zdDogbmV3IFVSTChvcmlnaW4pLmhvc3RuYW1lLCBzaXRlLCBuYXRpdmU6ICFzaXRlLCB2aWV3IH07XG59XG5jaHJvbWUucnVudGltZS5vbk1lc3NhZ2UuYWRkTGlzdGVuZXIoKG1lc3NhZ2UsIHNlbmRlciwgc2VuZFJlc3BvbnNlKSA9PiB7XG4gICAgaWYgKCFbJ21lbWNoYXQ6c2lkZWJhci1zdGF0dXMnLCAnbWVtY2hhdDpzaWRlYmFyLWNvbW1hbmQnLCAnbWVtY2hhdDpzaWRlYmFyLXZpZXcnLCAnbWVtY2hhdDpzaWRlYmFyLWV2ZW50J10uaW5jbHVkZXMobWVzc2FnZT8udHlwZSkpIHJldHVybiBmYWxzZTtcbiAgICBpZiAoc2VuZGVyLmlkICE9PSBjaHJvbWUucnVudGltZS5pZCB8fCBzZW5kZXIudGFiIHx8IChzZW5kZXIuZnJhbWVJZCAhPT0gdW5kZWZpbmVkICYmIHNlbmRlci5mcmFtZUlkICE9PSAwKVxuICAgICAgICB8fCAhbmF0aXZlRG9jdW1lbnRVcmwoc2VuZGVyLnVybCwgJ3BhbmVsJywgJ3NpZGViYXInKVxuICAgICAgICB8fCAhTnVtYmVyLmlzSW50ZWdlcihtZXNzYWdlLndpbmRvd0lkKSB8fCBtZXNzYWdlLndpbmRvd0lkIDwgMFxuICAgICAgICB8fCAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpzaWRlYmFyLWNvbW1hbmQnICYmICghTnVtYmVyLmlzSW50ZWdlcihtZXNzYWdlLnRhYklkKSB8fCBtZXNzYWdlLnRhYklkIDwgMFxuICAgICAgICAgICAgfHwgIVNJREVCQVJfRkVBVFVSRVMuaW5jbHVkZXMobWVzc2FnZS5mZWF0dXJlKSkpXG4gICAgICAgIHx8IChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnNpZGViYXItdmlldycgJiYgbWVzc2FnZS50YWJJZCAhPT0gdW5kZWZpbmVkICYmICghTnVtYmVyLmlzSW50ZWdlcihtZXNzYWdlLnRhYklkKSB8fCBtZXNzYWdlLnRhYklkIDwgMCkpXG4gICAgICAgIHx8IChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OnNpZGViYXItdmlldycgJiYgKChtZXNzYWdlLmtub3duSGFzaCAhPT0gdW5kZWZpbmVkXG4gICAgICAgICAgICAmJiAodHlwZW9mIG1lc3NhZ2Uua25vd25IYXNoICE9PSAnc3RyaW5nJyB8fCBtZXNzYWdlLmtub3duSGFzaC5sZW5ndGggPiA2NCkpXG4gICAgICAgICAgICB8fCAobWVzc2FnZS5rbm93bkRvY3VtZW50VG9rZW4gIT09IHVuZGVmaW5lZFxuICAgICAgICAgICAgJiYgKHR5cGVvZiBtZXNzYWdlLmtub3duRG9jdW1lbnRUb2tlbiAhPT0gJ3N0cmluZycgfHwgbWVzc2FnZS5rbm93bkRvY3VtZW50VG9rZW4ubGVuZ3RoID4gMTAwKSkpKVxuICAgICAgICB8fCAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpzaWRlYmFyLWV2ZW50JyAmJiAoIU51bWJlci5pc0ludGVnZXIobWVzc2FnZS50YWJJZCkgfHwgbWVzc2FnZS50YWJJZCA8IDBcbiAgICAgICAgICAgIHx8IHR5cGVvZiBtZXNzYWdlLmRvY3VtZW50VG9rZW4gIT09ICdzdHJpbmcnIHx8IG1lc3NhZ2UuZG9jdW1lbnRUb2tlbi5sZW5ndGggPiAxMDBcbiAgICAgICAgICAgIHx8IHR5cGVvZiBtZXNzYWdlLmtleSAhPT0gJ3N0cmluZycgfHwgIS9eXFxkezEsOH0kLy50ZXN0KG1lc3NhZ2Uua2V5KVxuICAgICAgICAgICAgfHwgIVsnY2xpY2snLCAnaW5wdXQnLCAnY2hhbmdlJywgJ2VudGVyJ10uaW5jbHVkZXMobWVzc2FnZS5ldmVudClcbiAgICAgICAgICAgIHx8IChtZXNzYWdlLmV2ZW50ID09PSAnZW50ZXInICYmICh0eXBlb2YgbWVzc2FnZS5ldmVudElkICE9PSAnc3RyaW5nJ1xuICAgICAgICAgICAgICAgIHx8ICEvXlthLWYwLTktXXsxLDY0fSQvLnRlc3QobWVzc2FnZS5ldmVudElkKSkpKSkpIHtcbiAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCByZWFzb246ICdpbnZhbGlkJyB9KTsgcmV0dXJuIGZhbHNlO1xuICAgIH1cbiAgICBuYXRpdmVQYW5lbElkZW50aXR5KHNlbmRlciwgbWVzc2FnZS53aW5kb3dJZCkudGhlbih2YWxpZCA9PiB2YWxpZFxuICAgICAgICA/IChbJ21lbWNoYXQ6c2lkZWJhci12aWV3JywgJ21lbWNoYXQ6c2lkZWJhci1ldmVudCddLmluY2x1ZGVzKG1lc3NhZ2UudHlwZSlcbiAgICAgICAgICAgID8gc2lkZWJhclZpZXdEaXNwYXRjaChtZXNzYWdlLCBzZW5kZXIpIDogc2lkZWJhckRpc3BhdGNoKG1lc3NhZ2UpKVxuICAgICAgICA6IHsgb2s6IGZhbHNlLCByZWFzb246ICdpbnZhbGlkJyB9KS50aGVuKHNlbmRSZXNwb25zZSwgKCkgPT4gc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCByZWFzb246ICdmYWlsZWQnIH0pKTtcbiAgICByZXR1cm4gdHJ1ZTtcbn0pO1xuIiwiY29uc3QgTUVNQ0hBVF9SRVBSSUNFX0FQSSA9ICdodHRwczovL2FwaS5tb3lza2xhZC5ydS9hcGkvcmVtYXAvMS4yJztcbmNvbnN0IE1FTUNIQVRfUkVQUklDRV9QUklDRV9UWVBFUyA9ICcvY29udGV4dC9jb21wYW55c2V0dGluZ3MvcHJpY2V0eXBlJztcbmNvbnN0IE1FTUNIQVRfUkVQUklDRV9VVUlEID0gL15bMC05YS1mXXs4fS1bMC05YS1mXXs0fS1bMC05YS1mXXs0fS1bMC05YS1mXXs0fS1bMC05YS1mXXsxMn0kLztcbmNvbnN0IE1FTUNIQVRfUkVQUklDRV9ERUZBVUxUUyA9IE9iamVjdC5mcmVlemUoeyBtdWx0aXBsaWVyOiAnMS4wNDEnLCByb3VuZGluZzogJ3VwJywgc3RlcDogJzEwMCcsIHN1YnRyYWN0OiAnMTAnIH0pO1xuXG5mdW5jdGlvbiBtZW1jaGF0UmVwcmljZUZvcm11bGEocnVsZXMpIHtcbiAgICBjb25zdCBkZWNpbWFsID0gKHZhbHVlLCBwbGFjZXMpID0+IHtcbiAgICAgICAgaWYgKHR5cGVvZiB2YWx1ZSAhPT0gJ3N0cmluZycgfHwgIW5ldyBSZWdFeHAoYF5cXFxcZHsxLDh9KD86XFxcXC5cXFxcZHsxLCR7cGxhY2VzfX0pPyRgKS50ZXN0KHZhbHVlKSkge1xuICAgICAgICAgICAgdGhyb3cgRXJyb3IoJ9CS0LLQtdC00LjRgtC1INC00LXRgdGP0YLQuNGH0L3Ri9C1INC30L3QsNGH0LXQvdC40Y8g0LrQvtGN0YTRhNC40YbQuNC10L3RgtCwLCDRiNCw0LPQsCDQuCDQstGL0YfQuNGC0LDQvdC40Y8uJyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgW3dob2xlLCBmcmFjdGlvbiA9ICcnXSA9IHZhbHVlLnNwbGl0KCcuJyk7XG4gICAgICAgIGNvbnN0IHN1ZmZpeCA9IGZyYWN0aW9uLnJlcGxhY2UoLzArJC8sICcnKTtcbiAgICAgICAgcmV0dXJuIFN0cmluZyhOdW1iZXIod2hvbGUpKSArIChzdWZmaXggPyAnLicgKyBzdWZmaXggOiAnJyk7XG4gICAgfTtcbiAgICBjb25zdCBtdWx0aXBsaWVyID0gZGVjaW1hbChydWxlcy5tdWx0aXBsaWVyLCA2KTtcbiAgICBjb25zdCBzdGVwID0gZGVjaW1hbChydWxlcy5zdGVwLCAyKTtcbiAgICBjb25zdCBzdWJ0cmFjdCA9IGRlY2ltYWwocnVsZXMuc3VidHJhY3QsIDIpO1xuICAgIGNvbnN0IHJvdW5kaW5nID0gcnVsZXMucm91bmRpbmc7XG4gICAgaWYgKE51bWJlcihtdWx0aXBsaWVyKSA8PSAwIHx8IE51bWJlcihzdGVwKSA8PSAwKSB0aHJvdyBFcnJvcign0JrQvtGN0YTRhNC40YbQuNC10L3RgiDQuCDRiNCw0LMg0LTQvtC70LbQvdGLINCx0YvRgtGMINCx0L7Qu9GM0YjQtSDQvdGD0LvRjy4nKTtcbiAgICBpZiAoIVsndXAnLCAnbmVhcmVzdCcsICdkb3duJ10uaW5jbHVkZXMocm91bmRpbmcpKSB0aHJvdyBFcnJvcign0JLRi9Cx0LXRgNC40YLQtSDQvdCw0L/RgNCw0LLQu9C10L3QuNC1INC+0LrRgNGD0LPQu9C10L3QuNGPLicpO1xuICAgIHJldHVybiB7IG11bHRpcGxpZXIsIHJvdW5kaW5nLCBzdGVwLCBzdWJ0cmFjdCB9O1xufVxuXG5mdW5jdGlvbiBtZW1jaGF0UmVwcmljZVByaWNlVHlwZXMocGF5bG9hZCkge1xuICAgIGlmICghQXJyYXkuaXNBcnJheShwYXlsb2FkKSkgdGhyb3cgRXJyb3IoJ9Ch0L/RgNCw0LLQvtGH0L3QuNC6INGC0LjQv9C+0LIg0YbQtdC9INC90LXQtNC+0YHRgtGD0L/QtdC9LicpO1xuICAgIGNvbnN0IHR5cGVzID0gbmV3IE1hcCgpO1xuICAgIGZvciAoY29uc3Qgcm93IG9mIHBheWxvYWQpIHtcbiAgICAgICAgaWYgKHR5cGVvZiByb3c/LmlkICE9PSAnc3RyaW5nJyB8fCAhTUVNQ0hBVF9SRVBSSUNFX1VVSUQudGVzdChyb3cuaWQpIHx8IHR5cGVzLmhhcyhyb3cuaWQpXG4gICAgICAgICAgICB8fCB0eXBlb2Ygcm93Lm5hbWUgIT09ICdzdHJpbmcnIHx8ICFyb3cubmFtZS50cmltKCkgfHwgcm93Lm5hbWUubGVuZ3RoID4gMzAwXG4gICAgICAgICAgICB8fCByb3cubWV0YT8uaHJlZiAhPT0gTUVNQ0hBVF9SRVBSSUNFX0FQSSArIE1FTUNIQVRfUkVQUklDRV9QUklDRV9UWVBFUyArICcvJyArIHJvdy5pZCkge1xuICAgICAgICAgICAgdGhyb3cgRXJyb3IoJ9Cd0LXQutC+0YDRgNC10LrRgtC90YvQuSDRgdC/0YDQsNCy0L7Rh9C90LjQuiDRgtC40L/QvtCyINGG0LXQvS4nKTtcbiAgICAgICAgfVxuICAgICAgICB0eXBlcy5zZXQocm93LmlkLCByb3cubmFtZSk7XG4gICAgfVxuICAgIHJldHVybiB0eXBlcztcbn1cblxuZnVuY3Rpb24gY3JlYXRlTWVtY2hhdFJlcHJpY2VTZXJ2aWNlKGNvbmZpZykge1xuICAgICd1c2Ugc3RyaWN0JztcblxuICAgIGNvbnN0IE9SREVSX0lEID0gY29uZmlnLm9yZGVySWQ7XG4gICAgY29uc3QgQkFTRV9QUklDRV9UWVBFX0lEID0gY29uZmlnLmJhc2VUeXBlSWQ7XG4gICAgY29uc3QgQkFTRV9QUklDRV9UWVBFX05BTUUgPSBjb25maWcuYmFzZVR5cGVOYW1lO1xuICAgIGNvbnN0IFRBUkdFVF9QUklDRV9UWVBFX0lEID0gY29uZmlnLnRhcmdldFR5cGVJZDtcbiAgICBjb25zdCBUQVJHRVRfUFJJQ0VfVFlQRV9OQU1FID0gY29uZmlnLnRhcmdldFR5cGVOYW1lO1xuICAgIGNvbnN0IFBSSUNFX1RZUEVfQ09OVEVYVF9QQVRIID0gTUVNQ0hBVF9SRVBSSUNFX1BSSUNFX1RZUEVTO1xuICAgIGNvbnN0IEFQSSA9IE1FTUNIQVRfUkVQUklDRV9BUEk7XG4gICAgY29uc3QgUE9TSVRJT05TX0xJTUlUID0gMTAwMDtcbiAgICBjb25zdCBmb3JtdWxhID0gbWVtY2hhdFJlcHJpY2VGb3JtdWxhKHsgLi4uTUVNQ0hBVF9SRVBSSUNFX0RFRkFVTFRTLCAuLi5jb25maWcgfSk7XG4gICAgY29uc3Qgc2NhbGVkID0gKHZhbHVlLCBwbGFjZXMpID0+IHtcbiAgICAgICAgY29uc3QgW3dob2xlLCBmcmFjdGlvbiA9ICcnXSA9IHZhbHVlLnNwbGl0KCcuJyk7XG4gICAgICAgIHJldHVybiBCaWdJbnQod2hvbGUgKyBmcmFjdGlvbi5wYWRFbmQocGxhY2VzLCAnMCcpKTtcbiAgICB9O1xuICAgIGNvbnN0IG11bHRpcGxpZXIgPSBzY2FsZWQoZm9ybXVsYS5tdWx0aXBsaWVyLCA2KTtcbiAgICBjb25zdCBzdGVwID0gc2NhbGVkKGZvcm11bGEuc3RlcCwgMik7XG4gICAgY29uc3Qgc3VidHJhY3QgPSBzY2FsZWQoZm9ybXVsYS5zdWJ0cmFjdCwgMik7XG4gICAgY29uc3QgZGl2aXNvciA9IDEwMDAwMDBuICogc3RlcDtcbiAgICBjb25zdCBVVUlEX1BBVFRFUk4gPSBNRU1DSEFUX1JFUFJJQ0VfVVVJRDtcbiAgICBjb25zdCBDQVJEX1ZPTEFUSUxFID0gWydtZXRhJywgJ2NvbnRleHQnLCAndXBkYXRlZCcsICdzYWxlUHJpY2VzJ107XG4gICAgY29uc3QgRE9DVU1FTlRfVk9MQVRJTEUgPSBbJ21ldGEnLCAnY29udGV4dCcsICdwb3NpdGlvbnMnLCAndXBkYXRlZCddO1xuXG4gICAgZnVuY3Rpb24gZmFpbHVyZShjb2RlLCBtZXNzYWdlKSB7XG4gICAgICAgIGNvbnN0IGVycm9yID0gbmV3IEVycm9yKG1lc3NhZ2UpO1xuICAgICAgICBlcnJvci5jb2RlID0gY29kZTtcbiAgICAgICAgcmV0dXJuIGVycm9yO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIGludmFsaWQoY29kZSwgbWVzc2FnZSkge1xuICAgICAgICBjb25zdCBlcnJvciA9IGZhaWx1cmUoY29kZSwgbWVzc2FnZSk7XG4gICAgICAgIGVycm9yLnZhbGlkYXRpb24gPSB0cnVlO1xuICAgICAgICByZXR1cm4gZXJyb3I7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gaW50ZWdlcih2YWx1ZSkge1xuICAgICAgICBpZiAodHlwZW9mIHZhbHVlID09PSAnbnVtYmVyJykgcmV0dXJuIE51bWJlci5pc1NhZmVJbnRlZ2VyKHZhbHVlKSA/IHZhbHVlIDogbnVsbDtcbiAgICAgICAgaWYgKHR5cGVvZiB2YWx1ZSA9PT0gJ2JpZ2ludCcpIHtcbiAgICAgICAgICAgIGNvbnN0IGNvbnZlcnRlZCA9IE51bWJlcih2YWx1ZSk7XG4gICAgICAgICAgICByZXR1cm4gTnVtYmVyLmlzU2FmZUludGVnZXIoY29udmVydGVkKSA/IGNvbnZlcnRlZCA6IG51bGw7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHR5cGVvZiB2YWx1ZSA9PT0gJ3N0cmluZycgJiYgL14tP1xcZCskLy50ZXN0KHZhbHVlLnRyaW0oKSkpIHtcbiAgICAgICAgICAgIGNvbnN0IGNvbnZlcnRlZCA9IE51bWJlcih2YWx1ZS50cmltKCkpO1xuICAgICAgICAgICAgcmV0dXJuIE51bWJlci5pc1NhZmVJbnRlZ2VyKGNvbnZlcnRlZCkgPyBjb252ZXJ0ZWQgOiBudWxsO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBudWxsO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIGNhbGN1bGF0ZShiYXNlS29wZWNrcykge1xuICAgICAgICBjb25zdCBiYXNlID0gaW50ZWdlcihiYXNlS29wZWNrcyk7XG4gICAgICAgIGlmIChiYXNlID09PSBudWxsIHx8IGJhc2UgPD0gMCkge1xuICAgICAgICAgICAgdGhyb3cgZmFpbHVyZSgnaW52YWxpZC1iYXNlJywgJ9CR0LDQt9C+0LLQsNGPINGG0LXQvdCwINC00L7Qu9C20L3QsCDQsdGL0YLRjCDQv9C+0LvQvtC20LjRgtC10LvRjNC90YvQvCDRhtC10LvRi9C8INGH0LjRgdC70L7QvCDQutC+0L/QtdC10LonKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBvZmZzZXQgPSBmb3JtdWxhLnJvdW5kaW5nID09PSAndXAnID8gZGl2aXNvciAtIDFuIDogZm9ybXVsYS5yb3VuZGluZyA9PT0gJ25lYXJlc3QnID8gZGl2aXNvciAvIDJuIDogMG47XG4gICAgICAgIGNvbnN0IHJvdW5kZWQgPSAoQmlnSW50KGJhc2UpICogbXVsdGlwbGllciArIG9mZnNldCkgLyBkaXZpc29yO1xuICAgICAgICBjb25zdCByZXN1bHQgPSByb3VuZGVkICogc3RlcCAtIHN1YnRyYWN0O1xuICAgICAgICBpZiAocmVzdWx0IDw9IDBuIHx8ICFOdW1iZXIuaXNTYWZlSW50ZWdlcihOdW1iZXIocmVzdWx0KSkpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ291dC1vZi1yYW5nZScsICfQoNCw0YHRgdGH0LjRgtCw0L3QvdCw0Y8g0YbQtdC90LAg0LTQvtC70LbQvdCwINCx0YvRgtGMINC/0L7Qu9C+0LbQuNGC0LXQu9GM0L3QvtC5INC4INCyINCx0LXQt9C+0L/QsNGB0L3QvtC8INC00LjQsNC/0LDQt9C+0L3QtScpO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBOdW1iZXIocmVzdWx0KTtcbiAgICB9XG5cbiAgICBmdW5jdGlvbiBjYW5vbmljYWwodmFsdWUpIHtcbiAgICAgICAgaWYgKHZhbHVlID09PSB2b2lkIDApIHJldHVybiAnbnVsbCc7XG4gICAgICAgIGlmICh2YWx1ZSA9PT0gbnVsbCB8fCB0eXBlb2YgdmFsdWUgIT09ICdvYmplY3QnKSByZXR1cm4gSlNPTi5zdHJpbmdpZnkodmFsdWUpO1xuICAgICAgICBpZiAoQXJyYXkuaXNBcnJheSh2YWx1ZSkpIHJldHVybiAnWycgKyB2YWx1ZS5tYXAoY2Fub25pY2FsKS5qb2luKCcsJykgKyAnXSc7XG4gICAgICAgIHJldHVybiAneycgKyBPYmplY3Qua2V5cyh2YWx1ZSkuc29ydCgpXG4gICAgICAgICAgICAubWFwKGtleSA9PiBKU09OLnN0cmluZ2lmeShrZXkpICsgJzonICsgY2Fub25pY2FsKHZhbHVlW2tleV0pKS5qb2luKCcsJykgKyAnfSc7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gY29weSh2YWx1ZSkge1xuICAgICAgICByZXR1cm4gSlNPTi5wYXJzZShKU09OLnN0cmluZ2lmeSh2YWx1ZSkpO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIGxhc3RTZWdtZW50KGhyZWYpIHtcbiAgICAgICAgY29uc3QgcGFydHMgPSBTdHJpbmcoaHJlZikuc3BsaXQoJz8nKVswXS5zcGxpdCgnLycpO1xuICAgICAgICByZXR1cm4gcGFydHNbcGFydHMubGVuZ3RoIC0gMV07XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gcmVhZFBhdGgocGF0aCkge1xuICAgICAgICBpZiAodHlwZW9mIHBhdGggIT09ICdzdHJpbmcnIHx8IHBhdGgubGVuZ3RoID09PSAwKSB7XG4gICAgICAgICAgICB0aHJvdyBmYWlsdXJlKCdpbnZhbGlkLXJlYWQtcGF0aCcsICfQndC10LrQvtGA0YDQtdC60YLQvdGL0Lkg0LDQtNGA0LXRgSDRh9GC0LXQvdC40Y8g0JzQvtC50KHQutC70LDQtCcpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChwYXRoID09PSBQUklDRV9UWVBFX0NPTlRFWFRfUEFUSCkgcmV0dXJuIHBhdGg7XG4gICAgICAgIGlmICghcGF0aC5zdGFydHNXaXRoKCcvZW50aXR5LycpIHx8IHBhdGguaW5kZXhPZignLy8nKSAhPT0gLTEpIHtcbiAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ2ludmFsaWQtcmVhZC1wYXRoJywgJ9Cn0YLQtdC90LjQtSDRgNCw0LfRgNC10YjQtdC90L4g0YLQvtC70YzQutC+INCyIC9lbnRpdHknKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcGF0aDtcbiAgICB9XG5cbiAgICBhc3luYyBmdW5jdGlvbiByZWFkSnNvbihyZWFkLCBwYXRoKSB7XG4gICAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCByZWFkKHJlYWRQYXRoKHBhdGgpKTtcbiAgICAgICAgaWYgKGRhdGEgJiYgQXJyYXkuaXNBcnJheShkYXRhLmVycm9ycykgJiYgZGF0YS5lcnJvcnMubGVuZ3RoKSB7XG4gICAgICAgICAgICB0aHJvdyBmYWlsdXJlKCdhcGktcmVzcG9uc2UnLCAn0J7RgtCy0LXRgiDQnNC+0LnQodC60LvQsNC0INGB0L7QtNC10YDQttC40YIg0L7RiNC40LHQutC4Jyk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGRhdGE7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gbGlua0Jhc2UoaHJlZiwgbWFya2VyKSB7XG4gICAgICAgIGlmICh0eXBlb2YgaHJlZiAhPT0gJ3N0cmluZycgfHwgIWhyZWYpIHtcbiAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ2lkZW50aXR5JywgJ9Cd0LUg0YPQtNCw0LvQvtGB0Ywg0L7Qv9GA0LXQtNC10LvQuNGC0Ywg0LDQtNGA0LXRgSBBUEkg0JzQvtC50KHQutC70LDQtCcpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGNsZWFuID0gaHJlZi5zcGxpdCgnPycpWzBdO1xuICAgICAgICBpZiAoY2xlYW4gIT09IEFQSSArIG1hcmtlcikge1xuICAgICAgICAgICAgdGhyb3cgZmFpbHVyZSgnaWRlbnRpdHknLCAn0KHRgdGL0LvQutCwINCy0L3QtSDRgdC+0LPQu9Cw0YHQvtCy0LDQvdC90L7Qs9C+INCw0LTRgNC10YHQsCDQnNC+0LnQodC60LvQsNC0Jyk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIEFQSTtcbiAgICB9XG5cbiAgICBmdW5jdGlvbiBvcmRlckJhc2Uob3JkZXIpIHtcbiAgICAgICAgcmV0dXJuIGxpbmtCYXNlKG9yZGVyICYmIG9yZGVyLm1ldGEgJiYgb3JkZXIubWV0YS5ocmVmLFxuICAgICAgICAgICAgJy9lbnRpdHkvaW50ZXJuYWxvcmRlci8nICsgT1JERVJfSUQpO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIGNhcmRCYXNlKGNhcmQsIGlkKSB7XG4gICAgICAgIHJldHVybiBsaW5rQmFzZShjYXJkICYmIGNhcmQubWV0YSAmJiBjYXJkLm1ldGEuaHJlZiwgJy9lbnRpdHkvcHJvZHVjdC8nICsgaWQpO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIHJlbGF0aXZlKGhyZWYsIGJhc2UpIHtcbiAgICAgICAgaWYgKHR5cGVvZiBocmVmICE9PSAnc3RyaW5nJyB8fCAhaHJlZikge1xuICAgICAgICAgICAgdGhyb3cgZmFpbHVyZSgnc2NvcGUnLCAn0J3QtdC60L7RgNGA0LXQutGC0L3QsNGPINGB0YHRi9C70LrQsCDQnNC+0LnQodC60LvQsNC0Jyk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGhyZWYuY2hhckF0KDApID09PSAnLycpIHtcbiAgICAgICAgICAgIGlmICghaHJlZi5zdGFydHNXaXRoKCcvZW50aXR5LycpIHx8IGhyZWYuaW5kZXhPZignLy8nKSAhPT0gLTEpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBmYWlsdXJlKCdzY29wZScsICfQodGB0YvQu9C60LAg0LLQvdC1INGB0L7Qs9C70LDRgdC+0LLQsNC90L3QvtCz0L4gQVBJINCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiBocmVmO1xuICAgICAgICB9XG4gICAgICAgIGlmICghaHJlZi5zdGFydHNXaXRoKGJhc2UgKyAnL2VudGl0eS8nKSkge1xuICAgICAgICAgICAgdGhyb3cgZmFpbHVyZSgnc2NvcGUnLCAn0KHRgdGL0LvQutCwINCy0L3QtSDRgdC+0LPQu9Cw0YHQvtCy0LDQvdC90L7Qs9C+IEFQSSDQnNC+0LnQodC60LvQsNC0Jyk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGhyZWYuc2xpY2UoYmFzZS5sZW5ndGgpO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIHByb2R1Y3RSZWYoaHJlZiwgYmFzZSkge1xuICAgICAgICBjb25zdCBwYXRoID0gcmVsYXRpdmUoaHJlZiwgYmFzZSk7XG4gICAgICAgIGNvbnN0IHNlZ21lbnRzID0gcGF0aC5zcGxpdCgnPycpWzBdLnNwbGl0KCcvJyk7XG4gICAgICAgIGlmIChzZWdtZW50cy5sZW5ndGggIT09IDQgfHwgc2VnbWVudHNbMV0gIT09ICdlbnRpdHknIHx8IHNlZ21lbnRzWzJdICE9PSAncHJvZHVjdCdcbiAgICAgICAgICAgIHx8ICFVVUlEX1BBVFRFUk4udGVzdChzZWdtZW50c1szXSkpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ3Byb2R1Y3QtcmVmJywgJ9Cd0LXQutC+0YDRgNC10LrRgtC90LDRjyDRgdGB0YvQu9C60LAgcHJvZHVjdCcpO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IGlkOiBzZWdtZW50c1szXSwgcGF0aCB9O1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIHByaWNlVHlwZUlkKHByaWNlKSB7XG4gICAgICAgIGNvbnN0IHByaWNlVHlwZSA9IHByaWNlICYmIHByaWNlLnByaWNlVHlwZTtcbiAgICAgICAgaWYgKCFwcmljZVR5cGUpIHJldHVybiAnJztcbiAgICAgICAgaWYgKHR5cGVvZiBwcmljZVR5cGUuaWQgPT09ICdzdHJpbmcnICYmIHByaWNlVHlwZS5pZCkgcmV0dXJuIHByaWNlVHlwZS5pZDtcbiAgICAgICAgcmV0dXJuIHByaWNlVHlwZS5tZXRhICYmIHR5cGVvZiBwcmljZVR5cGUubWV0YS5ocmVmID09PSAnc3RyaW5nJ1xuICAgICAgICAgICAgPyBsYXN0U2VnbWVudChwcmljZVR5cGUubWV0YS5ocmVmKSA6ICcnO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIHNlbGVjdFByaWNlKGNhcmQsIGlkLCBuYW1lKSB7XG4gICAgICAgIGlmICghY2FyZCB8fCAhQXJyYXkuaXNBcnJheShjYXJkLnNhbGVQcmljZXMpKSB7XG4gICAgICAgICAgICB0aHJvdyBpbnZhbGlkKCdwcmljZXMnLCAn0JIg0LrQsNGA0YLQvtGH0LrQtSDQvdC10YIg0YLQuNC/0L7QsiDRhtC10L0nKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBtYXRjaGVzID0gY2FyZC5zYWxlUHJpY2VzLmZpbHRlcihwcmljZSA9PiBwcmljZVR5cGVJZChwcmljZSkgPT09IGlkKTtcbiAgICAgICAgaWYgKG1hdGNoZXMubGVuZ3RoICE9PSAxIHx8IChuYW1lICE9PSB1bmRlZmluZWQgJiYgbWF0Y2hlc1swXS5wcmljZVR5cGU/Lm5hbWUgIT09IG5hbWUpXG4gICAgICAgICAgICB8fCBtYXRjaGVzWzBdLnByaWNlVHlwZT8ubWV0YT8uaHJlZiAhPT0gQVBJICsgUFJJQ0VfVFlQRV9DT05URVhUX1BBVEggKyAnLycgKyBpZCkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgncHJpY2VzJywgJ9Ce0YLRgdGD0YLRgdGC0LLRg9C10YIg0LjQu9C4INC/0LXRgNC10LjQvNC10L3QvtCy0LDQvSDRgtC40L8g0YbQtdC90YsgJyArIG5hbWUpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHByaWNlID0gbWF0Y2hlc1swXTtcbiAgICAgICAgaWYgKCFwcmljZS5jdXJyZW5jeSB8fCAhcHJpY2UuY3VycmVuY3kubWV0YVxuICAgICAgICAgICAgfHwgdHlwZW9mIHByaWNlLmN1cnJlbmN5Lm1ldGEuaHJlZiAhPT0gJ3N0cmluZycpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ2N1cnJlbmN5JywgJ9CjINGC0LjQv9CwINGG0LXQvdGLINC90LXRgiDQstCw0LvRjtGC0YsnKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcHJpY2U7XG4gICAgfVxuXG4gICAgYXN5bmMgZnVuY3Rpb24gcmVxdWlyZVJ1YmxlKHJlYWQsIHByaWNlLCBiYXNlLCBjYWNoZSkge1xuICAgICAgICBjb25zdCBwYXRoID0gcmVsYXRpdmUocHJpY2UuY3VycmVuY3kubWV0YS5ocmVmLCBiYXNlKTtcbiAgICAgICAgY29uc3Qgc2VnbWVudHMgPSBwYXRoLnNwbGl0KCc/JylbMF0uc3BsaXQoJy8nKTtcbiAgICAgICAgaWYgKHNlZ21lbnRzLmxlbmd0aCAhPT0gNCB8fCBzZWdtZW50c1syXSAhPT0gJ2N1cnJlbmN5J1xuICAgICAgICAgICAgfHwgIVVVSURfUEFUVEVSTi50ZXN0KHNlZ21lbnRzWzNdKSkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnY3VycmVuY3knLCAn0J3QtdC60L7RgNGA0LXQutGC0L3QsNGPINGB0YHRi9C70LrQsCDQstCw0LvRjtGC0YsnKTtcbiAgICAgICAgfVxuICAgICAgICBsZXQgaXNvID0gY2FjaGUuZ2V0KHBhdGgpO1xuICAgICAgICBpZiAoaXNvID09PSB2b2lkIDApIHtcbiAgICAgICAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCByZWFkSnNvbihyZWFkLCBwYXRoKTtcbiAgICAgICAgICAgIGlzbyA9IGRhdGEgJiYgZGF0YS5pc29Db2RlO1xuICAgICAgICAgICAgY2FjaGUuc2V0KHBhdGgsIGlzbyk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGlzbyAhPT0gJ1JVQicpIHRocm93IGludmFsaWQoJ2N1cnJlbmN5JywgJ9CS0LDQu9GO0YLQsCDRhtC10L3RiyDQvdC1IFJVQicpO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIG90aGVyUHJpY2VzKGNhcmQpIHtcbiAgICAgICAgY29uc3QgcHJpY2VzID0gY2FyZCAmJiBBcnJheS5pc0FycmF5KGNhcmQuc2FsZVByaWNlcykgPyBjYXJkLnNhbGVQcmljZXMgOiBbXTtcbiAgICAgICAgcmV0dXJuIHByaWNlc1xuICAgICAgICAgICAgLmZpbHRlcihwcmljZSA9PiBwcmljZVR5cGVJZChwcmljZSkgIT09IFRBUkdFVF9QUklDRV9UWVBFX0lEKVxuICAgICAgICAgICAgLm1hcChwcmljZSA9PiAoe1xuICAgICAgICAgICAgICAgIGlkOiBwcmljZVR5cGVJZChwcmljZSksXG4gICAgICAgICAgICAgICAgdmFsdWU6IE51bWJlcihwcmljZS52YWx1ZSksXG4gICAgICAgICAgICAgICAgY3VycmVuY3k6IHByaWNlLmN1cnJlbmN5ICYmIHByaWNlLmN1cnJlbmN5Lm1ldGFcbiAgICAgICAgICAgICAgICAgICAgPyBTdHJpbmcocHJpY2UuY3VycmVuY3kubWV0YS5ocmVmKSA6ICcnXG4gICAgICAgICAgICB9KSlcbiAgICAgICAgICAgIC5zb3J0KChsZWZ0LCByaWdodCkgPT4gKGxlZnQuaWQgPCByaWdodC5pZCA/IC0xIDogbGVmdC5pZCA+IHJpZ2h0LmlkID8gMSA6IDApKTtcbiAgICB9XG5cbiAgICBmdW5jdGlvbiBidXNpbmVzc0ZpZWxkcyhjYXJkKSB7XG4gICAgICAgIGNvbnN0IGZpZWxkcyA9IHt9O1xuICAgICAgICBPYmplY3Qua2V5cyhjYXJkIHx8IHt9KS5mb3JFYWNoKGtleSA9PiB7XG4gICAgICAgICAgICBpZiAoQ0FSRF9WT0xBVElMRS5pbmRleE9mKGtleSkgPT09IC0xKSBmaWVsZHNba2V5XSA9IGNhcmRba2V5XTtcbiAgICAgICAgfSk7XG4gICAgICAgIHJldHVybiBmaWVsZHM7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gZG9jdW1lbnRTaWduYXR1cmUob3JkZXIsIHBvc2l0aW9ucykge1xuICAgICAgICBjb25zdCBoZWFkZXIgPSB7fTtcbiAgICAgICAgT2JqZWN0LmtleXMob3JkZXIgfHwge30pLmZvckVhY2goa2V5ID0+IHtcbiAgICAgICAgICAgIGlmIChET0NVTUVOVF9WT0xBVElMRS5pbmRleE9mKGtleSkgPT09IC0xKSBoZWFkZXJba2V5XSA9IG9yZGVyW2tleV07XG4gICAgICAgIH0pO1xuICAgICAgICBjb25zdCByb3dzID0gcG9zaXRpb25zLm1hcChwb3NpdGlvbiA9PiB7XG4gICAgICAgICAgICBjb25zdCByb3cgPSB7fTtcbiAgICAgICAgICAgIE9iamVjdC5rZXlzKHBvc2l0aW9uIHx8IHt9KS5mb3JFYWNoKGtleSA9PiB7XG4gICAgICAgICAgICAgICAgaWYgKGtleSAhPT0gJ21ldGEnICYmIGtleSAhPT0gJ2Fzc29ydG1lbnQnKSByb3dba2V5XSA9IHBvc2l0aW9uW2tleV07XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIHJvdy5hc3NvcnRtZW50ID0gcG9zaXRpb24gJiYgcG9zaXRpb24uYXNzb3J0bWVudCAmJiBwb3NpdGlvbi5hc3NvcnRtZW50Lm1ldGFcbiAgICAgICAgICAgICAgICA/IHBvc2l0aW9uLmFzc29ydG1lbnQubWV0YS5ocmVmIDogbnVsbDtcbiAgICAgICAgICAgIHJldHVybiByb3c7XG4gICAgICAgIH0pLnNvcnQoKGxlZnQsIHJpZ2h0KSA9PiB7XG4gICAgICAgICAgICBjb25zdCBhID0gU3RyaW5nKGxlZnQuaWQgPT09IHZvaWQgMCA/ICcnIDogbGVmdC5pZCk7XG4gICAgICAgICAgICBjb25zdCBiID0gU3RyaW5nKHJpZ2h0LmlkID09PSB2b2lkIDAgPyAnJyA6IHJpZ2h0LmlkKTtcbiAgICAgICAgICAgIHJldHVybiBhIDwgYiA/IC0xIDogYSA+IGIgPyAxIDogMDtcbiAgICAgICAgfSk7XG4gICAgICAgIHJldHVybiBjYW5vbmljYWwoeyBoZWFkZXIsIHBvc2l0aW9uczogcm93cyB9KTtcbiAgICB9XG5cbiAgICBhc3luYyBmdW5jdGlvbiBjb2xsZWN0UGFnZXMocmVhZCwgZmlyc3QsIGJhc2UsIGVuZHBvaW50KSB7XG4gICAgICAgIGNvbnN0IHJvd3MgPSBbXTtcbiAgICAgICAgY29uc3QgdmlzaXRlZCA9IG5ldyBTZXQoKTtcbiAgICAgICAgbGV0IGV4cGVjdGVkU2l6ZTtcbiAgICAgICAgbGV0IG5leHQgPSBmaXJzdDtcbiAgICAgICAgd2hpbGUgKG5leHQpIHtcbiAgICAgICAgICAgIGNvbnN0IHBhdGggPSByZWxhdGl2ZShuZXh0LCBiYXNlKTtcbiAgICAgICAgICAgIGlmIChwYXRoLnNwbGl0KCc/JylbMF0gIT09IGVuZHBvaW50KSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgZmFpbHVyZSgncGFnaW5hdGlvbicsICfQndC10LrQvtGA0YDQtdC60YLQvdCw0Y8g0L/QsNCz0LjQvdCw0YbQuNGPINCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICh2aXNpdGVkLmhhcyhwYXRoKSkge1xuICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0J/QvtCy0YLQvtGA0L3QsNGPINGB0YLRgNCw0L3QuNGG0LAg0L/QsNCz0LjQvdCw0YbQuNC4INCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHZpc2l0ZWQuYWRkKHBhdGgpO1xuICAgICAgICAgICAgY29uc3QgcGFnZSA9IGF3YWl0IHJlYWRKc29uKHJlYWQsIHBhdGgpO1xuICAgICAgICAgICAgaWYgKCFwYWdlIHx8ICFBcnJheS5pc0FycmF5KHBhZ2Uucm93cykgfHwgIXBhZ2UubWV0YSkge1xuICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0J3QtdC/0L7Qu9C90LDRjyDRgdGC0YDQsNC90LjRhtCwINC/0LDQs9C40L3QsNGG0LjQuCDQnNC+0LnQodC60LvQsNC0Jyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBzaXplID0gaW50ZWdlcihwYWdlLm1ldGEuc2l6ZSk7XG4gICAgICAgICAgICBpZiAoc2l6ZSA9PT0gbnVsbCB8fCBzaXplIDwgMCkge1xuICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0J3QtSDRg9C60LDQt9Cw0L0g0YDQsNC30LzQtdGAINCy0YvQsdC+0YDQutC4INCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmIChwYWdlLm1ldGEub2Zmc2V0ICE9PSB2b2lkIDAgJiYgaW50ZWdlcihwYWdlLm1ldGEub2Zmc2V0KSAhPT0gcm93cy5sZW5ndGgpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBmYWlsdXJlKCdwYWdpbmF0aW9uJywgJ9Cd0LXQstC10YDQvdC+0LUg0YHQvNC10YnQtdC90LjQtSDQv9Cw0LPQuNC90LDRhtC40Lgg0JzQvtC50KHQutC70LDQtCcpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGV4cGVjdGVkU2l6ZSAhPT0gdm9pZCAwICYmIHNpemUgIT09IGV4cGVjdGVkU2l6ZSkge1xuICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0KDQsNC30LzQtdGAINCy0YvQsdC+0YDQutC4INC40LfQvNC10L3QuNC70YHRjyDQstC+INCy0YDQtdC80Y8g0YfRgtC10L3QuNGPINCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGV4cGVjdGVkU2l6ZSA9IHNpemU7XG4gICAgICAgICAgICByb3dzLnB1c2guYXBwbHkocm93cywgcGFnZS5yb3dzKTtcbiAgICAgICAgICAgIGlmIChyb3dzLmxlbmd0aCA+IHNpemUpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBmYWlsdXJlKCdwYWdpbmF0aW9uJywgJ9Cb0LjRiNC90LjQtSDRgdGC0YDQvtC60Lgg0LIg0LLRi9Cx0L7RgNC60LUg0JzQvtC50KHQutC70LDQtCcpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKHBhZ2UubWV0YS5uZXh0SHJlZikge1xuICAgICAgICAgICAgICAgIGlmICh0eXBlb2YgcGFnZS5tZXRhLm5leHRIcmVmICE9PSAnc3RyaW5nJyB8fCAhcGFnZS5yb3dzLmxlbmd0aCB8fCByb3dzLmxlbmd0aCA+PSBzaXplKSB7XG4gICAgICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0J3QtdC60L7RgNGA0LXQutGC0L3QvtC1INC/0YDQvtC00L7Qu9C20LXQvdC40LUg0L/QsNCz0LjQvdCw0YbQuNC4INCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgbmV4dCA9IHBhZ2UubWV0YS5uZXh0SHJlZjtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgaWYgKHJvd3MubGVuZ3RoICE9PSBzaXplKSB7XG4gICAgICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3BhZ2luYXRpb24nLCAn0J3QtdC/0L7Qu9C90LDRjyDQstGL0LHQvtGA0LrQsCDQnNC+0LnQodC60LvQsNC0Jyk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIG5leHQgPSBudWxsO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmIChleHBlY3RlZFNpemUgPT09IHZvaWQgMCkgdGhyb3cgZmFpbHVyZSgncGFnaW5hdGlvbicsICfQndC10L/QvtC70L3QsNGPINCy0YvQsdC+0YDQutCwINCc0L7QudCh0LrQu9Cw0LQnKTtcbiAgICAgICAgcmV0dXJuIHJvd3M7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gY2hlY2tQcmljZVR5cGVzKHBheWxvYWQpIHtcbiAgICAgICAgY29uc3QgdHlwZXMgPSBtZW1jaGF0UmVwcmljZVByaWNlVHlwZXMocGF5bG9hZCk7XG4gICAgICAgIGlmIChCQVNFX1BSSUNFX1RZUEVfSUQgPT09IFRBUkdFVF9QUklDRV9UWVBFX0lEIHx8ICF0eXBlcy5oYXMoQkFTRV9QUklDRV9UWVBFX0lEKSB8fCAhdHlwZXMuaGFzKFRBUkdFVF9QUklDRV9UWVBFX0lEKVxuICAgICAgICAgICAgfHwgdHlwZXMuZ2V0KEJBU0VfUFJJQ0VfVFlQRV9JRCkgIT09IEJBU0VfUFJJQ0VfVFlQRV9OQU1FIHx8IHR5cGVzLmdldChUQVJHRVRfUFJJQ0VfVFlQRV9JRCkgIT09IFRBUkdFVF9QUklDRV9UWVBFX05BTUUpIHtcbiAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ3ByaWNldHlwZS1jb250ZXh0JywgJ9Ci0LjQvyDRhtC10L3RiyDQvdC1INGB0L7QstC/0LDQtNCw0LXRgiDRgSDQvdCw0YHRgtGA0L7QudC60L7QuS4g0J7QsdC90L7QstC40YLQtSDQv9GA0LDQstC40LvQsCDQv9C10YDQtdC+0YbQtdC90LrQuC4nKTtcbiAgICAgICAgfVxuICAgIH1cblxuICAgIGFzeW5jIGZ1bmN0aW9uIG1ha2VQbGFuKHJlYWQpIHtcbiAgICAgICAgaWYgKHR5cGVvZiByZWFkICE9PSAnZnVuY3Rpb24nKSB0aHJvdyBuZXcgVHlwZUVycm9yKCdwbGFuIHJlcXVpcmVzIGEgcmVhZCBmdW5jdGlvbicpO1xuICAgICAgICBpZiAodHlwZW9mIE9SREVSX0lEICE9PSAnc3RyaW5nJyB8fCAhVVVJRF9QQVRURVJOLnRlc3QoT1JERVJfSUQpKSB0aHJvdyBmYWlsdXJlKCdpZGVudGl0eScsICfQndC10LrQvtGA0YDQtdC60YLQvdGL0Lkg0LLQvdGD0YLRgNC10L3QvdC40Lkg0LfQsNC60LDQtycpO1xuICAgICAgICBjaGVja1ByaWNlVHlwZXMoYXdhaXQgcmVhZEpzb24ocmVhZCwgUFJJQ0VfVFlQRV9DT05URVhUX1BBVEgpKTtcblxuICAgICAgICBjb25zdCBvcmRlciA9IGF3YWl0IHJlYWRKc29uKHJlYWQsICcvZW50aXR5L2ludGVybmFsb3JkZXIvJyArIE9SREVSX0lEKTtcbiAgICAgICAgY29uc3QgYmFzZSA9IG9yZGVyQmFzZShvcmRlcik7XG4gICAgICAgIGlmICghb3JkZXIgfHwgb3JkZXIuaWQgIT09IE9SREVSX0lEIHx8IHR5cGVvZiBvcmRlci5uYW1lICE9PSAnc3RyaW5nJyB8fCAhb3JkZXIubmFtZS50cmltKCkpIHtcbiAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ2lkZW50aXR5JywgJ9CS0L3Rg9GC0YDQtdC90L3QuNC5INC30LDQutCw0Lcg0L3QtSDRgdC+0LLQv9Cw0LTQsNC10YIg0YHQviDRgdGB0YvQu9C60L7QuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGVuZHBvaW50ID0gJy9lbnRpdHkvaW50ZXJuYWxvcmRlci8nICsgT1JERVJfSUQgKyAnL3Bvc2l0aW9ucyc7XG4gICAgICAgIGNvbnN0IHBvc2l0aW9ucyA9IGF3YWl0IGNvbGxlY3RQYWdlcyhyZWFkLFxuICAgICAgICAgICAgZW5kcG9pbnQgKyAnP2V4cGFuZD1hc3NvcnRtZW50JmxpbWl0PScgKyBQT1NJVElPTlNfTElNSVQsIGJhc2UsIGVuZHBvaW50KTtcblxuICAgICAgICBjb25zdCBlbnRyaWVzID0gW107XG4gICAgICAgIGNvbnN0IHNraXBwZWQgPSBbXTtcbiAgICAgICAgY29uc3Qgc2VlbiA9IG5ldyBTZXQoKTtcbiAgICAgICAgY29uc3QgY2FjaGUgPSBuZXcgTWFwKCk7XG5cbiAgICAgICAgZm9yIChjb25zdCBwb3NpdGlvbiBvZiBwb3NpdGlvbnMpIHtcbiAgICAgICAgICAgIGNvbnN0IGFzc29ydG1lbnQgPSBwb3NpdGlvbiAmJiBwb3NpdGlvbi5hc3NvcnRtZW50O1xuICAgICAgICAgICAgY29uc3QgaHJlZiA9IGFzc29ydG1lbnQgJiYgYXNzb3J0bWVudC5tZXRhICYmIGFzc29ydG1lbnQubWV0YS5ocmVmO1xuICAgICAgICAgICAgY29uc3QgdHlwZSA9IGFzc29ydG1lbnQgJiYgYXNzb3J0bWVudC5tZXRhICYmIGFzc29ydG1lbnQubWV0YS50eXBlO1xuICAgICAgICAgICAgY29uc3QgbGFiZWwgPSBhc3NvcnRtZW50ICYmIHR5cGVvZiBhc3NvcnRtZW50Lm5hbWUgPT09ICdzdHJpbmcnICYmIGFzc29ydG1lbnQubmFtZVxuICAgICAgICAgICAgICAgID8gYXNzb3J0bWVudC5uYW1lIDogKHR5cGVvZiBocmVmID09PSAnc3RyaW5nJyA/IGhyZWYgOiAn0L/QvtC30LjRhtC40Y8nKTtcbiAgICAgICAgICAgIGlmICh0eXBlICE9PSAncHJvZHVjdCcgfHwgdHlwZW9mIGhyZWYgIT09ICdzdHJpbmcnKSB7XG4gICAgICAgICAgICAgICAgc2tpcHBlZC5wdXNoKHsgbmFtZTogbGFiZWwsIHJlYXNvbjogJ9C/0L7QtNC00LXRgNC20LjQstCw0Y7RgtGB0Y8g0YLQvtC70YzQutC+INC60LDRgNGC0L7Rh9C60LggcHJvZHVjdCcgfSk7XG4gICAgICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBsZXQgcHJvZHVjdDtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgcHJvZHVjdCA9IHByb2R1Y3RSZWYoaHJlZiwgYmFzZSk7XG4gICAgICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgICAgIGlmIChlcnJvciAmJiBlcnJvci52YWxpZGF0aW9uID09PSB0cnVlKSB7XG4gICAgICAgICAgICAgICAgICAgIHNraXBwZWQucHVzaCh7IG5hbWU6IGxhYmVsLCByZWFzb246IGVycm9yLm1lc3NhZ2UgfSk7XG4gICAgICAgICAgICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB0aHJvdyBlcnJvcjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmIChzZWVuLmhhcyhwcm9kdWN0LmlkKSkgY29udGludWU7XG4gICAgICAgICAgICBzZWVuLmFkZChwcm9kdWN0LmlkKTtcblxuICAgICAgICAgICAgY29uc3QgY2FyZCA9IGF3YWl0IHJlYWRKc29uKHJlYWQsIHByb2R1Y3QucGF0aCk7XG4gICAgICAgICAgICBpZiAoIWNhcmQgfHwgY2FyZC5pZCAhPT0gcHJvZHVjdC5pZCB8fCB0eXBlb2YgY2FyZC5uYW1lICE9PSAnc3RyaW5nJykge1xuICAgICAgICAgICAgICAgIHRocm93IGZhaWx1cmUoJ2lkZW50aXR5JywgJ9Ca0LDRgNGC0L7Rh9C60LAg0L3QtSDRgdC+0LLQv9Cw0LTQsNC10YIg0YEg0L/QvtC30LjRhtC40LXQuSDQt9Cw0LrQsNC30LAnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYmFzZVByaWNlID0gc2VsZWN0UHJpY2UoY2FyZCwgQkFTRV9QUklDRV9UWVBFX0lELCBCQVNFX1BSSUNFX1RZUEVfTkFNRSk7XG4gICAgICAgICAgICAgICAgY29uc3QgdGFyZ2V0UHJpY2UgPSBzZWxlY3RQcmljZShjYXJkLCBUQVJHRVRfUFJJQ0VfVFlQRV9JRCwgVEFSR0VUX1BSSUNFX1RZUEVfTkFNRSk7XG4gICAgICAgICAgICAgICAgYXdhaXQgcmVxdWlyZVJ1YmxlKHJlYWQsIGJhc2VQcmljZSwgYmFzZSwgY2FjaGUpO1xuICAgICAgICAgICAgICAgIGF3YWl0IHJlcXVpcmVSdWJsZShyZWFkLCB0YXJnZXRQcmljZSwgYmFzZSwgY2FjaGUpO1xuICAgICAgICAgICAgICAgIGNvbnN0IGJhc2VLb3BlY2tzID0gaW50ZWdlcihiYXNlUHJpY2UudmFsdWUpO1xuICAgICAgICAgICAgICAgIGlmIChiYXNlS29wZWNrcyA9PT0gbnVsbCB8fCBiYXNlS29wZWNrcyA8PSAwKSB7XG4gICAgICAgICAgICAgICAgICAgIHRocm93IGludmFsaWQoJ2Jhc2UnLCAn0JHQsNC30L7QstCw0Y8g0YbQtdC90LAg0LTQvtC70LbQvdCwINCx0YvRgtGMINC/0L7Qu9C+0LbQuNGC0LXQu9GM0L3QvtC5INC4INGG0LXQu9C+0LknKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY29uc3Qgb2xkID0gaW50ZWdlcih0YXJnZXRQcmljZS52YWx1ZSk7XG4gICAgICAgICAgICAgICAgaWYgKG9sZCA9PT0gbnVsbCkgdGhyb3cgaW52YWxpZCgndGFyZ2V0JywgJ9Cm0LXQvdC90LjQuiDQtNC+0LvQttC10L0g0LHRi9GC0Ywg0YbQtdC70YvQvCDRh9C40YHQu9C+0Lwg0LrQvtC/0LXQtdC6Jyk7XG4gICAgICAgICAgICAgICAgaWYgKG9sZCA8IDApIHRocm93IGludmFsaWQoJ3RhcmdldCcsICfQntGC0YDQuNGG0LDRgtC10LvRjNC90YvQuSDRgtC10LrRg9GJ0LjQuSDRhtC10L3QvdC40LonKTtcbiAgICAgICAgICAgICAgICBjb25zdCBuZXh0ID0gTnVtYmVyKGNhbGN1bGF0ZShiYXNlS29wZWNrcykpO1xuICAgICAgICAgICAgICAgIGVudHJpZXMucHVzaCh7IGlkOiBwcm9kdWN0LmlkLCBuYW1lOiBjYXJkLm5hbWUsIGJhc2U6IGJhc2VLb3BlY2tzLCBvbGQsIG5ldzogbmV4dCB9KTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICAgICAgaWYgKGVycm9yICYmIGVycm9yLnZhbGlkYXRpb24gPT09IHRydWUpIHtcbiAgICAgICAgICAgICAgICAgICAgc2tpcHBlZC5wdXNoKHsgbmFtZTogbGFiZWwsIHJlYXNvbjogZXJyb3IubWVzc2FnZSB9KTtcbiAgICAgICAgICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHRocm93IGVycm9yO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IG9yZGVyTmFtZTogb3JkZXIubmFtZSwgc2lnbmF0dXJlOiBkb2N1bWVudFNpZ25hdHVyZShvcmRlciwgcG9zaXRpb25zKSwgZW50cmllcywgc2tpcHBlZCB9O1xuICAgIH1cblxuICAgIGFzeW5jIGZ1bmN0aW9uIHBsYW4ocmVhZCkge1xuICAgICAgICByZXR1cm4gbWFrZVBsYW4ocmVhZCk7XG4gICAgfVxuXG4gICAgZnVuY3Rpb24gZGlmZmVyZW5jZXMoZW50cmllcykge1xuICAgICAgICBjb25zdCBjaGFuZ2VkID0ge307XG4gICAgICAgIGZvciAoY29uc3QgZW50cnkgb2YgZW50cmllcykge1xuICAgICAgICAgICAgaWYgKGVudHJ5ICYmIGVudHJ5Lm5ldyAhPT0gZW50cnkub2xkKSB7XG4gICAgICAgICAgICAgICAgY2hhbmdlZFtlbnRyeS5pZF0gPSB7IGJhc2U6IGVudHJ5LmJhc2UsIG9sZDogZW50cnkub2xkLCBuZXc6IGVudHJ5Lm5ldyB9O1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHJldHVybiBjaGFuZ2VkO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIG1ldGFDb3B5KG1ldGEpIHtcbiAgICAgICAgaWYgKCFtZXRhIHx8IHR5cGVvZiBtZXRhICE9PSAnb2JqZWN0Jykge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgncHJpY2VzJywgJ9Cd0LXRgiDQvNC10YLQsNC00LDQvdC90YvRhSDRgtC40L/QsCDRhtC10L3RiycpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IHt9O1xuICAgICAgICBPYmplY3Qua2V5cyhtZXRhKS5mb3JFYWNoKGtleSA9PiB7IHJlc3VsdFtrZXldID0gbWV0YVtrZXldOyB9KTtcbiAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICB9XG5cbiAgICBmdW5jdGlvbiBwYXlsb2FkRm9yKGVudHJ5LCB0YXJnZXRQcmljZSkge1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgc2FsZVByaWNlczogW3tcbiAgICAgICAgICAgICAgICB2YWx1ZTogZW50cnkubmV3LFxuICAgICAgICAgICAgICAgIHByaWNlVHlwZTogeyBtZXRhOiBtZXRhQ29weSh0YXJnZXRQcmljZS5wcmljZVR5cGUubWV0YSkgfSxcbiAgICAgICAgICAgICAgICBjdXJyZW5jeTogeyBtZXRhOiBtZXRhQ29weSh0YXJnZXRQcmljZS5jdXJyZW5jeS5tZXRhKSB9XG4gICAgICAgICAgICB9XVxuICAgICAgICB9O1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIHZlcmlmeVdyaXRhYmxlKGNhcmQsIGVudHJ5LCBiZWZvcmUpIHtcbiAgICAgICAgaWYgKCFjYXJkIHx8IGNhcmQuaWQgIT09IGVudHJ5LmlkIHx8IGNhcmQubmFtZSAhPT0gZW50cnkubmFtZSkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnaWRlbnRpdHknLCAn0JrQsNGA0YLQvtGH0LrQsCDQuNC30LzQtdC90LjQu9Cw0YHRjCDQstC+INCy0YDQtdC80Y8g0L/QtdGA0LXQvtGG0LXQvdC60LgnKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBiYXNlUHJpY2UgPSBzZWxlY3RQcmljZShjYXJkLCBCQVNFX1BSSUNFX1RZUEVfSUQsIEJBU0VfUFJJQ0VfVFlQRV9OQU1FKTtcbiAgICAgICAgY29uc3QgdGFyZ2V0UHJpY2UgPSBzZWxlY3RQcmljZShjYXJkLCBUQVJHRVRfUFJJQ0VfVFlQRV9JRCwgVEFSR0VUX1BSSUNFX1RZUEVfTkFNRSk7XG4gICAgICAgIGlmIChpbnRlZ2VyKGJhc2VQcmljZS52YWx1ZSkgIT09IGVudHJ5LmJhc2UpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ2Jhc2UnLCAn0JHQsNC30L7QstCw0Y8g0YbQtdC90LAg0LjQt9C80LXQvdC40LvQsNGB0Ywg0LLQviDQstGA0LXQvNGPINC/0LXRgNC10L7RhtC10L3QutC4Jyk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGludGVnZXIodGFyZ2V0UHJpY2UudmFsdWUpICE9PSBlbnRyeS5uZXcpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ3RhcmdldCcsICfQptC10L3QvdC40Log0L3QtSDQv9C+0LTRgtCy0LXRgNC20LTRkdC9INC+0LHRgNCw0YLQvdGL0Lwg0YfRgtC10L3QuNC10LwnKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAodGFyZ2V0UHJpY2UuY3VycmVuY3kubWV0YS5ocmVmICE9PSBzZWxlY3RQcmljZShiZWZvcmUsIFRBUkdFVF9QUklDRV9UWVBFX0lELCBUQVJHRVRfUFJJQ0VfVFlQRV9OQU1FKS5jdXJyZW5jeS5tZXRhLmhyZWYpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ2N1cnJlbmN5JywgJ9CY0LfQvNC10L3QuNC70LDRgdGMINCy0LDQu9GO0YLQsCDRhtC10LvQtdCy0L7QuSDRhtC10L3RiycpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjYW5vbmljYWwob3RoZXJQcmljZXMoY2FyZCkpICE9PSBjYW5vbmljYWwob3RoZXJQcmljZXMoYmVmb3JlKSkpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ3ByaWNlcycsICfQmNC30LzQtdC90LjQu9GB0Y8g0LTRgNGD0LPQvtC5INGC0LjQvyDRhtC10L3RiycpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjYW5vbmljYWwoYnVzaW5lc3NGaWVsZHMoY2FyZCkpICE9PSBjYW5vbmljYWwoYnVzaW5lc3NGaWVsZHMoYmVmb3JlKSkpIHtcbiAgICAgICAgICAgIHRocm93IGludmFsaWQoJ2ZpZWxkcycsICfQmNC30LzQtdC90LjQu9C40YHRjCDQtNGA0YPQs9C40LUg0L/QvtC70Y8g0LrQsNGA0YLQvtGH0LrQuCcpO1xuICAgICAgICB9XG4gICAgfVxuXG4gICAgYXN5bmMgZnVuY3Rpb24gdmVyaWZ5U3RhYmxlKGNhcmQsIGVudHJ5LCBleHBlY3RlZCwgcmVhZCwgYmFzZSwgY2FjaGUpIHtcbiAgICAgICAgaWYgKCFjYXJkIHx8IGNhcmQuaWQgIT09IGVudHJ5LmlkIHx8IGNhcmQubmFtZSAhPT0gZW50cnkubmFtZSkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnaWRlbnRpdHknLCAn0JjRgtC+0LPQvtCy0LDRjyDQutCw0YDRgtC+0YfQutCwINC90LUg0YHQvtCy0L/QsNC00LDQtdGCINGBINC/0LvQsNC90L7QvCcpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGJhc2VQcmljZSA9IHNlbGVjdFByaWNlKGNhcmQsIEJBU0VfUFJJQ0VfVFlQRV9JRCwgQkFTRV9QUklDRV9UWVBFX05BTUUpO1xuICAgICAgICBjb25zdCB0YXJnZXRQcmljZSA9IHNlbGVjdFByaWNlKGNhcmQsIFRBUkdFVF9QUklDRV9UWVBFX0lELCBUQVJHRVRfUFJJQ0VfVFlQRV9OQU1FKTtcbiAgICAgICAgYXdhaXQgcmVxdWlyZVJ1YmxlKHJlYWQsIGJhc2VQcmljZSwgYmFzZSwgY2FjaGUpO1xuICAgICAgICBhd2FpdCByZXF1aXJlUnVibGUocmVhZCwgdGFyZ2V0UHJpY2UsIGJhc2UsIGNhY2hlKTtcbiAgICAgICAgaWYgKGludGVnZXIoYmFzZVByaWNlLnZhbHVlKSAhPT0gZW50cnkuYmFzZSkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnYmFzZScsICfQmNGC0L7Qs9C+0LLQsNGPINCx0LDQt9C+0LLQsNGPINGG0LXQvdCwINC90LUg0YHQvtCy0L/QsNC00LDQtdGCJyk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGludGVnZXIodGFyZ2V0UHJpY2UudmFsdWUpICE9PSBleHBlY3RlZCkge1xuICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgndGFyZ2V0JywgJ9CY0YLQvtCz0L7QstGL0Lkg0YbQtdC90L3QuNC6INC90LUg0YHQvtCy0L/QsNC00LDQtdGCJyk7XG4gICAgICAgIH1cbiAgICB9XG5cbiAgICBmdW5jdGlvbiBtYWtlSm91cm5hbChmcmVzaCwgY2hhbmdlZCkge1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgc3RhdHVzOiAnd3JpdGluZycsXG4gICAgICAgICAgICBjaGVja2VkOiAwLFxuICAgICAgICAgICAgdmVyaWZpZWQ6IDAsXG4gICAgICAgICAgICBzaWduYXR1cmU6IGZyZXNoLnNpZ25hdHVyZSxcbiAgICAgICAgICAgIHRvdGFsOiBmcmVzaC5lbnRyaWVzLmxlbmd0aCxcbiAgICAgICAgICAgIGNoYW5nZWQ6IGNoYW5nZWQubGVuZ3RoLFxuICAgICAgICAgICAgaW50ZW50OiBudWxsLFxuICAgICAgICAgICAgcmVjb3JkczogY2hhbmdlZC5tYXAoZW50cnkgPT4gKHtcbiAgICAgICAgICAgICAgICBpZDogZW50cnkuaWQsXG4gICAgICAgICAgICAgICAgbmFtZTogZW50cnkubmFtZSxcbiAgICAgICAgICAgICAgICBvbGQ6IGVudHJ5Lm9sZCxcbiAgICAgICAgICAgICAgICBuZXc6IGVudHJ5Lm5ldyxcbiAgICAgICAgICAgICAgICBvdXRjb21lOiAncGVuZGluZydcbiAgICAgICAgICAgIH0pKSxcbiAgICAgICAgICAgIGVycm9yOiBudWxsXG4gICAgICAgIH07XG4gICAgfVxuXG4gICAgYXN5bmMgZnVuY3Rpb24gc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCkge1xuICAgICAgICBpZiAodHlwZW9mIHBlcnNpc3QgIT09ICdmdW5jdGlvbicpIHJldHVybiBmYWxzZTtcbiAgICAgICAgY29uc3Qgc25hcHNob3QgPSBjb3B5KGpvdXJuYWwpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3Qgc3RvcmVkID0gYXdhaXQgcGVyc2lzdChzbmFwc2hvdCk7XG4gICAgICAgICAgICByZXR1cm4gc3RvcmVkICE9PSBudWxsICYmIHR5cGVvZiBzdG9yZWQgPT09ICdvYmplY3QnXG4gICAgICAgICAgICAgICAgJiYgY2Fub25pY2FsKHN0b3JlZCkgPT09IGNhbm9uaWNhbChzbmFwc2hvdCk7XG4gICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICByZXR1cm4gZmFsc2U7XG4gICAgICAgIH1cbiAgICB9XG5cbiAgICBmdW5jdGlvbiBzZXRPdXRjb21lKGpvdXJuYWwsIGlkLCBvdXRjb21lKSB7XG4gICAgICAgIGZvciAoY29uc3QgcmVjb3JkIG9mIGpvdXJuYWwucmVjb3Jkcykge1xuICAgICAgICAgICAgaWYgKHJlY29yZC5pZCA9PT0gaWQpIHJlY29yZC5vdXRjb21lID0gb3V0Y29tZTtcbiAgICAgICAgfVxuICAgIH1cblxuICAgIGZ1bmN0aW9uIHJlY291bnQoam91cm5hbCkge1xuICAgICAgICBsZXQgY2hlY2tlZCA9IDA7XG4gICAgICAgIGxldCB2ZXJpZmllZCA9IDA7XG4gICAgICAgIGZvciAoY29uc3QgcmVjb3JkIG9mIGpvdXJuYWwucmVjb3Jkcykge1xuICAgICAgICAgICAgaWYgKHJlY29yZC5vdXRjb21lID09PSAncGVuZGluZycgfHwgcmVjb3JkLm91dGNvbWUgPT09ICd3cml0aW5nJykgY29udGludWU7XG4gICAgICAgICAgICBjaGVja2VkICs9IDE7XG4gICAgICAgICAgICBpZiAocmVjb3JkLm91dGNvbWUgPT09ICd2ZXJpZmllZCcgfHwgcmVjb3JkLm91dGNvbWUgPT09ICdhcHBsaWVkJ1xuICAgICAgICAgICAgICAgIHx8IHJlY29yZC5vdXRjb21lID09PSAnYXBwbGllZC1hZnRlci1lcnJvcicpIHZlcmlmaWVkICs9IDE7XG4gICAgICAgIH1cbiAgICAgICAgam91cm5hbC5jaGVja2VkID0gY2hlY2tlZDtcbiAgICAgICAgam91cm5hbC52ZXJpZmllZCA9IHZlcmlmaWVkO1xuICAgIH1cblxuICAgIGZ1bmN0aW9uIGZhaWx1cmVTdGF0dXMoam91cm5hbCkge1xuICAgICAgICByZXR1cm4gam91cm5hbC52ZXJpZmllZCA+IDAgPyAnaW50ZXJydXB0ZWQnIDogJ2ZhaWxlZCc7XG4gICAgfVxuXG4gICAgYXN5bmMgZnVuY3Rpb24gZmluYWxBdWRpdChqb3VybmFsLCByZWFkLCBmcmVzaCkge1xuICAgICAgICBsZXQgY2hlY2tlZCA9IDA7XG4gICAgICAgIGxldCB2ZXJpZmllZCA9IDA7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBjYWNoZSA9IG5ldyBNYXAoKTtcbiAgICAgICAgICAgIGZvciAoY29uc3QgZW50cnkgb2YgZnJlc2guZW50cmllcykge1xuICAgICAgICAgICAgICAgIGNvbnN0IGNhcmQgPSBhd2FpdCByZWFkSnNvbihyZWFkLCAnL2VudGl0eS9wcm9kdWN0LycgKyBlbnRyeS5pZCk7XG4gICAgICAgICAgICAgICAgY2FyZEJhc2UoY2FyZCwgZW50cnkuaWQpO1xuICAgICAgICAgICAgICAgIGF3YWl0IHZlcmlmeVN0YWJsZShjYXJkLCBlbnRyeSwgZW50cnkubmV3LCByZWFkLCBBUEksIGNhY2hlKTtcbiAgICAgICAgICAgICAgICBjaGVja2VkICs9IDE7XG4gICAgICAgICAgICAgICAgdmVyaWZpZWQgKz0gMTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IG9yZGVyID0gYXdhaXQgcmVhZEpzb24ocmVhZCwgJy9lbnRpdHkvaW50ZXJuYWxvcmRlci8nICsgT1JERVJfSUQpO1xuICAgICAgICAgICAgY29uc3QgYmFzZSA9IG9yZGVyQmFzZShvcmRlcik7XG4gICAgICAgICAgICBpZiAoIW9yZGVyIHx8IG9yZGVyLmlkICE9PSBPUkRFUl9JRCB8fCBvcmRlci5uYW1lICE9PSBmcmVzaC5vcmRlck5hbWUpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBpbnZhbGlkKCdpZGVudGl0eScsICfQmNGC0L7Qs9C+0LLRi9C5INCy0L3Rg9GC0YDQtdC90L3QuNC5INC30LDQutCw0Lcg0L3QtSDRgdC+0LLQv9Cw0LTQsNC10YInKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGVuZHBvaW50ID0gJy9lbnRpdHkvaW50ZXJuYWxvcmRlci8nICsgT1JERVJfSUQgKyAnL3Bvc2l0aW9ucyc7XG4gICAgICAgICAgICBjb25zdCBwb3NpdGlvbnMgPSBhd2FpdCBjb2xsZWN0UGFnZXMocmVhZCxcbiAgICAgICAgICAgICAgICBlbmRwb2ludCArICc/ZXhwYW5kPWFzc29ydG1lbnQmbGltaXQ9JyArIFBPU0lUSU9OU19MSU1JVCwgYmFzZSwgZW5kcG9pbnQpO1xuICAgICAgICAgICAgaWYgKGRvY3VtZW50U2lnbmF0dXJlKG9yZGVyLCBwb3NpdGlvbnMpICE9PSBmcmVzaC5zaWduYXR1cmUpIHtcbiAgICAgICAgICAgICAgICBqb3VybmFsLnN0YXR1cyA9IGZhaWx1cmVTdGF0dXMoam91cm5hbCk7XG4gICAgICAgICAgICAgICAgam91cm5hbC5jaGVja2VkID0gY2hlY2tlZDtcbiAgICAgICAgICAgICAgICBqb3VybmFsLnZlcmlmaWVkID0gdmVyaWZpZWQ7XG4gICAgICAgICAgICAgICAgam91cm5hbC5lcnJvciA9ICdzaWduYXR1cmUtY2hhbmdlZCc7XG4gICAgICAgICAgICAgICAgcmV0dXJuIGpvdXJuYWw7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBqb3VybmFsLmNoZWNrZWQgPSBjaGVja2VkO1xuICAgICAgICAgICAgam91cm5hbC52ZXJpZmllZCA9IHZlcmlmaWVkO1xuICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSAndmVyaWZpZWQnO1xuICAgICAgICAgICAgam91cm5hbC5pbnRlbnQgPSBudWxsO1xuICAgICAgICAgICAgam91cm5hbC5lcnJvciA9IG51bGw7XG4gICAgICAgICAgICBmb3IgKGNvbnN0IHJlY29yZCBvZiBqb3VybmFsLnJlY29yZHMpIHJlY29yZC5vdXRjb21lID0gJ3ZlcmlmaWVkJztcbiAgICAgICAgICAgIHJldHVybiBqb3VybmFsO1xuICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSBmYWlsdXJlU3RhdHVzKGpvdXJuYWwpO1xuICAgICAgICAgICAgam91cm5hbC5jaGVja2VkID0gY2hlY2tlZDtcbiAgICAgICAgICAgIGpvdXJuYWwudmVyaWZpZWQgPSB2ZXJpZmllZDtcbiAgICAgICAgICAgIGpvdXJuYWwuZXJyb3IgPSAnZmluYWwtcmVhZC1mYWlsZWQnO1xuICAgICAgICAgICAgcmV0dXJuIGpvdXJuYWw7XG4gICAgICAgIH1cbiAgICB9XG5cbiAgICBhc3luYyBmdW5jdGlvbiBmaW5pc2goam91cm5hbCwgcGVyc2lzdCkge1xuICAgICAgICBjb25zdCBzdG9yZWQgPSBhd2FpdCBzYXZlSm91cm5hbChwZXJzaXN0LCBqb3VybmFsKTtcbiAgICAgICAgaWYgKGpvdXJuYWwuc3RhdHVzID09PSAndmVyaWZpZWQnICYmICFzdG9yZWQpIHtcbiAgICAgICAgICAgIGpvdXJuYWwuc3RhdHVzID0gJ3VuY2VydGFpbic7XG4gICAgICAgICAgICBqb3VybmFsLmVycm9yID0gJ3BlcnNpc3QtZmFpbGVkJztcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICB9XG5cbiAgICBhc3luYyBmdW5jdGlvbiBhcHBseShwcmV2aWV3LCBwb3J0cykge1xuICAgICAgICBjb25zdCBvcHRpb25zID0gcG9ydHMgfHwge307XG4gICAgICAgIGNvbnN0IHJlYWQgPSBvcHRpb25zLnJlYWQ7XG4gICAgICAgIGNvbnN0IHdyaXRlID0gb3B0aW9ucy53cml0ZTtcbiAgICAgICAgY29uc3QgcGVyc2lzdCA9IG9wdGlvbnMucGVyc2lzdDtcbiAgICAgICAgaWYgKHR5cGVvZiByZWFkICE9PSAnZnVuY3Rpb24nIHx8IHR5cGVvZiB3cml0ZSAhPT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgdGhyb3cgbmV3IFR5cGVFcnJvcignYXBwbHkgcmVxdWlyZXMgcmVhZCBhbmQgd3JpdGUgZnVuY3Rpb25zJyk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFwcmV2aWV3IHx8IHR5cGVvZiBwcmV2aWV3ICE9PSAnb2JqZWN0JyB8fCB0eXBlb2YgcHJldmlldy5zaWduYXR1cmUgIT09ICdzdHJpbmcnXG4gICAgICAgICAgICB8fCAhQXJyYXkuaXNBcnJheShwcmV2aWV3LmVudHJpZXMpKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgVHlwZUVycm9yKCdhcHBseSByZXF1aXJlcyBhbiBleHBsaWNpdGx5IGNhcHR1cmVkIHByZXZpZXcnKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGxldCBmcmVzaDtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGZyZXNoID0gYXdhaXQgbWFrZVBsYW4ocmVhZCk7XG4gICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIHN0YXR1czogJ2ZhaWxlZCcsIGNoZWNrZWQ6IDAsIHZlcmlmaWVkOiAwLFxuICAgICAgICAgICAgICAgIHNpZ25hdHVyZTogcHJldmlldy5zaWduYXR1cmUsIHRvdGFsOiAwLCBjaGFuZ2VkOiAwLFxuICAgICAgICAgICAgICAgIGludGVudDogbnVsbCwgcmVjb3JkczogW10sIGVycm9yOiAncGxhbi1mYWlsZWQnXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgY2hhbmdlZCA9IGZyZXNoLmVudHJpZXMuZmlsdGVyKGVudHJ5ID0+IGVudHJ5Lm5ldyAhPT0gZW50cnkub2xkKTtcbiAgICAgICAgY29uc3Qgam91cm5hbCA9IG1ha2VKb3VybmFsKGZyZXNoLCBjaGFuZ2VkKTtcbiAgICAgICAgY29uc3Qgc29ydGVkID0gcm93cyA9PiByb3dzLnNsaWNlKCkuc29ydCgobGVmdCwgcmlnaHQpID0+IGxlZnQuaWQubG9jYWxlQ29tcGFyZShyaWdodC5pZCkpO1xuICAgICAgICBjb25zdCBzdGFsZSA9IGZyZXNoLnNpZ25hdHVyZSAhPT0gcHJldmlldy5zaWduYXR1cmVcbiAgICAgICAgICAgIHx8IGNhbm9uaWNhbChzb3J0ZWQoZnJlc2guZW50cmllcykpICE9PSBjYW5vbmljYWwoc29ydGVkKHByZXZpZXcuZW50cmllcykpXG4gICAgICAgICAgICB8fCBjYW5vbmljYWwoZnJlc2guc2tpcHBlZCkgIT09IGNhbm9uaWNhbChwcmV2aWV3LnNraXBwZWQpO1xuICAgICAgICBpZiAoc3RhbGUpIHtcbiAgICAgICAgICAgIGpvdXJuYWwuc3RhdHVzID0gJ2ZhaWxlZCc7XG4gICAgICAgICAgICBqb3VybmFsLmVycm9yID0gJ3N0YWxlLXByZXZpZXcnO1xuICAgICAgICAgICAgYXdhaXQgc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCk7XG4gICAgICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICAgICAgfVxuXG4gICAgICAgIGlmICghY2hhbmdlZC5sZW5ndGgpIHtcbiAgICAgICAgICAgIGNvbnN0IGF1ZGl0ZWQgPSBhd2FpdCBmaW5hbEF1ZGl0KGpvdXJuYWwsIHJlYWQsIGZyZXNoKTtcbiAgICAgICAgICAgIHJldHVybiBmaW5pc2goYXVkaXRlZCwgcGVyc2lzdCk7XG4gICAgICAgIH1cblxuICAgICAgICBmb3IgKGNvbnN0IGVudHJ5IG9mIGNoYW5nZWQpIHtcbiAgICAgICAgICAgIGNvbnN0IHBhdGggPSAnL2VudGl0eS9wcm9kdWN0LycgKyBlbnRyeS5pZDtcbiAgICAgICAgICAgIGxldCBiZWZvcmU7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGJlZm9yZSA9IGF3YWl0IHJlYWRKc29uKHJlYWQsIHBhdGgpO1xuICAgICAgICAgICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgICAgICAgICAgICBqb3VybmFsLnN0YXR1cyA9IGZhaWx1cmVTdGF0dXMoam91cm5hbCk7XG4gICAgICAgICAgICAgICAgam91cm5hbC5lcnJvciA9ICdwcmV3cml0ZS1yZWFkLWZhaWxlZCc7XG4gICAgICAgICAgICAgICAgYXdhaXQgc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIGpvdXJuYWw7XG4gICAgICAgICAgICB9XG5cbiAgICAgICAgICAgIGxldCB0YXJnZXRQcmljZTtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgaWYgKCFiZWZvcmUgfHwgYmVmb3JlLmlkICE9PSBlbnRyeS5pZCB8fCBiZWZvcmUubmFtZSAhPT0gZW50cnkubmFtZSkge1xuICAgICAgICAgICAgICAgICAgICB0aHJvdyBpbnZhbGlkKCdpZGVudGl0eScsICfQmtCw0YDRgtC+0YfQutCwINC40LfQvNC10L3QuNC70LDRgdGMINC/0L7RgdC70LUg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGA0LAnKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY29uc3QgYmFzZVByaWNlID0gc2VsZWN0UHJpY2UoYmVmb3JlLCBCQVNFX1BSSUNFX1RZUEVfSUQsIEJBU0VfUFJJQ0VfVFlQRV9OQU1FKTtcbiAgICAgICAgICAgICAgICB0YXJnZXRQcmljZSA9IHNlbGVjdFByaWNlKGJlZm9yZSwgVEFSR0VUX1BSSUNFX1RZUEVfSUQsIFRBUkdFVF9QUklDRV9UWVBFX05BTUUpO1xuICAgICAgICAgICAgICAgIGlmIChpbnRlZ2VyKGJhc2VQcmljZS52YWx1ZSkgIT09IGVudHJ5LmJhc2VcbiAgICAgICAgICAgICAgICAgICAgfHwgaW50ZWdlcih0YXJnZXRQcmljZS52YWx1ZSkgIT09IGVudHJ5Lm9sZCkge1xuICAgICAgICAgICAgICAgICAgICB0aHJvdyBpbnZhbGlkKCdwcmV2aWV3JywgJ9Cm0LXQvdCwINC40LfQvNC10L3QuNC70LDRgdGMINC/0L7RgdC70LUg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGA0LAnKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY29uc3QgYmFzZSA9IGNhcmRCYXNlKGJlZm9yZSwgZW50cnkuaWQpO1xuICAgICAgICAgICAgICAgIGNvbnN0IGNhY2hlID0gbmV3IE1hcCgpO1xuICAgICAgICAgICAgICAgIGF3YWl0IHJlcXVpcmVSdWJsZShyZWFkLCBiYXNlUHJpY2UsIGJhc2UsIGNhY2hlKTtcbiAgICAgICAgICAgICAgICBhd2FpdCByZXF1aXJlUnVibGUocmVhZCwgdGFyZ2V0UHJpY2UsIGJhc2UsIGNhY2hlKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSBmYWlsdXJlU3RhdHVzKGpvdXJuYWwpO1xuICAgICAgICAgICAgICAgIGpvdXJuYWwuZXJyb3IgPSBlcnJvciAmJiBlcnJvci52YWxpZGF0aW9uID09PSB0cnVlXG4gICAgICAgICAgICAgICAgICAgID8gJ3ByZXdyaXRlLW1pc21hdGNoJyA6ICdwcmV3cml0ZS1yZWFkLWZhaWxlZCc7XG4gICAgICAgICAgICAgICAgYXdhaXQgc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIGpvdXJuYWw7XG4gICAgICAgICAgICB9XG5cbiAgICAgICAgICAgIGpvdXJuYWwuaW50ZW50ID0ge1xuICAgICAgICAgICAgICAgIGlkOiBlbnRyeS5pZCxcbiAgICAgICAgICAgICAgICBuYW1lOiBlbnRyeS5uYW1lLFxuICAgICAgICAgICAgICAgIHBhdGgsXG4gICAgICAgICAgICAgICAgYmFzZTogZW50cnkuYmFzZSxcbiAgICAgICAgICAgICAgICBvbGQ6IGVudHJ5Lm9sZCxcbiAgICAgICAgICAgICAgICBuZXc6IGVudHJ5Lm5ldyxcbiAgICAgICAgICAgICAgICBwcmljZVR5cGU6IHtcbiAgICAgICAgICAgICAgICAgICAgaWQ6IFRBUkdFVF9QUklDRV9UWVBFX0lELFxuICAgICAgICAgICAgICAgICAgICBuYW1lOiBUQVJHRVRfUFJJQ0VfVFlQRV9OQU1FLFxuICAgICAgICAgICAgICAgICAgICBocmVmOiBTdHJpbmcodGFyZ2V0UHJpY2UucHJpY2VUeXBlLm1ldGEuaHJlZilcbiAgICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgICAgIGN1cnJlbmN5OiB7IGhyZWY6IFN0cmluZyh0YXJnZXRQcmljZS5jdXJyZW5jeS5tZXRhLmhyZWYpIH0sXG4gICAgICAgICAgICAgICAgb3RoZXJzOiBvdGhlclByaWNlcyhiZWZvcmUpLFxuICAgICAgICAgICAgICAgIGZpZWxkczogY2Fub25pY2FsKGJ1c2luZXNzRmllbGRzKGJlZm9yZSkpXG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSAnd3JpdGluZyc7XG4gICAgICAgICAgICBzZXRPdXRjb21lKGpvdXJuYWwsIGVudHJ5LmlkLCAnd3JpdGluZycpO1xuICAgICAgICAgICAgcmVjb3VudChqb3VybmFsKTtcbiAgICAgICAgICAgIGlmICghYXdhaXQgc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCkpIHtcbiAgICAgICAgICAgICAgICBqb3VybmFsLnN0YXR1cyA9ICdmYWlsZWQnO1xuICAgICAgICAgICAgICAgIGpvdXJuYWwuaW50ZW50ID0gbnVsbDtcbiAgICAgICAgICAgICAgICBqb3VybmFsLmVycm9yID0gJ3BlcnNpc3QtZmFpbGVkJztcbiAgICAgICAgICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICAgICAgICAgIH1cblxuICAgICAgICAgICAgY29uc3QgcGF5bG9hZCA9IHBheWxvYWRGb3IoZW50cnksIHRhcmdldFByaWNlKTtcbiAgICAgICAgICAgIGxldCB3cml0ZUZhaWxlZCA9IGZhbHNlO1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBhd2FpdCB3cml0ZShwYXRoLCBwYXlsb2FkKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICAgICAgd3JpdGVGYWlsZWQgPSB0cnVlO1xuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICBsZXQgYWZ0ZXI7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGFmdGVyID0gYXdhaXQgcmVhZEpzb24ocmVhZCwgcGF0aCk7XG4gICAgICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgICAgIGpvdXJuYWwuc3RhdHVzID0gJ3VuY2VydGFpbic7XG4gICAgICAgICAgICAgICAgam91cm5hbC5lcnJvciA9ICdyZWFkYmFjay1mYWlsZWQnO1xuICAgICAgICAgICAgICAgIHNldE91dGNvbWUoam91cm5hbCwgZW50cnkuaWQsICd1bmNlcnRhaW4nKTtcbiAgICAgICAgICAgICAgICByZWNvdW50KGpvdXJuYWwpO1xuICAgICAgICAgICAgICAgIGF3YWl0IHNhdmVKb3VybmFsKHBlcnNpc3QsIGpvdXJuYWwpO1xuICAgICAgICAgICAgICAgIHJldHVybiBqb3VybmFsO1xuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIHZlcmlmeVdyaXRhYmxlKGFmdGVyLCBlbnRyeSwgYmVmb3JlKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSAndW5jZXJ0YWluJztcbiAgICAgICAgICAgICAgICBqb3VybmFsLmVycm9yID0gd3JpdGVGYWlsZWQgPyAnd3JpdGUtZmFpbGVkLXVudmVyaWZpZWQnIDogJ3JlYWRiYWNrLW1pc21hdGNoJztcbiAgICAgICAgICAgICAgICBzZXRPdXRjb21lKGpvdXJuYWwsIGVudHJ5LmlkLCAndW5jZXJ0YWluJyk7XG4gICAgICAgICAgICAgICAgcmVjb3VudChqb3VybmFsKTtcbiAgICAgICAgICAgICAgICBhd2FpdCBzYXZlSm91cm5hbChwZXJzaXN0LCBqb3VybmFsKTtcbiAgICAgICAgICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICAgICAgICAgIH1cblxuICAgICAgICAgICAgam91cm5hbC5pbnRlbnQgPSBudWxsO1xuICAgICAgICAgICAgc2V0T3V0Y29tZShqb3VybmFsLCBlbnRyeS5pZCwgd3JpdGVGYWlsZWQgPyAnYXBwbGllZC1hZnRlci1lcnJvcicgOiAndmVyaWZpZWQnKTtcbiAgICAgICAgICAgIHJlY291bnQoam91cm5hbCk7XG4gICAgICAgICAgICBpZiAoIWF3YWl0IHNhdmVKb3VybmFsKHBlcnNpc3QsIGpvdXJuYWwpKSB7XG4gICAgICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSAndW5jZXJ0YWluJztcbiAgICAgICAgICAgICAgICBqb3VybmFsLmVycm9yID0gJ3BlcnNpc3QtZmFpbGVkJztcbiAgICAgICAgICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICh3cml0ZUZhaWxlZCkge1xuICAgICAgICAgICAgICAgIGpvdXJuYWwuc3RhdHVzID0gJ2ludGVycnVwdGVkJztcbiAgICAgICAgICAgICAgICBqb3VybmFsLmVycm9yID0gJ3dyaXRlLWZhaWxlZC1hcHBsaWVkJztcbiAgICAgICAgICAgICAgICBhd2FpdCBzYXZlSm91cm5hbChwZXJzaXN0LCBqb3VybmFsKTtcbiAgICAgICAgICAgICAgICByZXR1cm4gam91cm5hbDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IGF1ZGl0ZWQgPSBhd2FpdCBmaW5hbEF1ZGl0KGpvdXJuYWwsIHJlYWQsIGZyZXNoKTtcbiAgICAgICAgcmV0dXJuIGZpbmlzaChhdWRpdGVkLCBwZXJzaXN0KTtcbiAgICB9XG5cbiAgICBhc3luYyBmdW5jdGlvbiB1bnJlc29sdmVkKGpvdXJuYWwsIHBlcnNpc3QpIHtcbiAgICAgICAgam91cm5hbC5zdGF0dXMgPSAndW5jZXJ0YWluJztcbiAgICAgICAgYXdhaXQgc2F2ZUpvdXJuYWwocGVyc2lzdCwgam91cm5hbCk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBzdW1tYXJ5OiAnaW50ZXJydXB0ZWQnLCBzdGF0dXM6IGpvdXJuYWwuc3RhdHVzLCByZXNvbHZlZDogZmFsc2UsIGJsb2NrZWQ6IHRydWUsXG4gICAgICAgICAgICBvdXRjb21lOiAndW5yZXNvbHZlZCcsIGNoZWNrZWQ6IGpvdXJuYWwuY2hlY2tlZCwgdmVyaWZpZWQ6IGpvdXJuYWwudmVyaWZpZWQsXG4gICAgICAgICAgICBpbnRlbnQ6IGpvdXJuYWwuaW50ZW50XG4gICAgICAgIH07XG4gICAgfVxuXG4gICAgYXN5bmMgZnVuY3Rpb24gcmVjb25jaWxlKGpvdXJuYWwsIHBvcnRzKSB7XG4gICAgICAgIGNvbnN0IG9wdGlvbnMgPSBwb3J0cyB8fCB7fTtcbiAgICAgICAgY29uc3QgcmVhZCA9IG9wdGlvbnMucmVhZDtcbiAgICAgICAgY29uc3QgcGVyc2lzdCA9IG9wdGlvbnMucGVyc2lzdDtcbiAgICAgICAgaWYgKHR5cGVvZiByZWFkICE9PSAnZnVuY3Rpb24nKSB0aHJvdyBuZXcgVHlwZUVycm9yKCdyZWNvbmNpbGUgcmVxdWlyZXMgYSByZWFkIGZ1bmN0aW9uJyk7XG4gICAgICAgIGlmICgham91cm5hbCB8fCB0eXBlb2Ygam91cm5hbCAhPT0gJ29iamVjdCcpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBUeXBlRXJyb3IoJ3JlY29uY2lsZSByZXF1aXJlcyBhIGpvdXJuYWwnKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGpvdXJuYWwgPSBjb3B5KGpvdXJuYWwpO1xuICAgICAgICBjb25zdCBpbnRlbnQgPSBqb3VybmFsLmludGVudDtcbiAgICAgICAgaWYgKGpvdXJuYWwuc3RhdHVzID09PSAndmVyaWZpZWQnICYmICFpbnRlbnQpIHtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgc3VtbWFyeTogJ2ZpbmlzaGVkJywgc3RhdHVzOiAndmVyaWZpZWQnLCByZXNvbHZlZDogdHJ1ZSwgYmxvY2tlZDogZmFsc2UsXG4gICAgICAgICAgICAgICAgb3V0Y29tZTogJ3ZlcmlmaWVkJywgY2hlY2tlZDogam91cm5hbC5jaGVja2VkLCB2ZXJpZmllZDogam91cm5hbC52ZXJpZmllZCwgaW50ZW50OiBudWxsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG4gICAgICAgIGlmICghaW50ZW50KSB7XG4gICAgICAgICAgICBqb3VybmFsLnN0YXR1cyA9ICdpbnRlcnJ1cHRlZCc7XG4gICAgICAgICAgICBjb25zdCByZXNvbHZlZCA9IGF3YWl0IHNhdmVKb3VybmFsKHBlcnNpc3QsIGpvdXJuYWwpO1xuICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICBzdW1tYXJ5OiAnaW50ZXJydXB0ZWQnLCBzdGF0dXM6IGpvdXJuYWwuc3RhdHVzLCByZXNvbHZlZCwgYmxvY2tlZDogIXJlc29sdmVkLFxuICAgICAgICAgICAgICAgIG91dGNvbWU6ICdub25lJywgY2hlY2tlZDogam91cm5hbC5jaGVja2VkLCB2ZXJpZmllZDogam91cm5hbC52ZXJpZmllZCwgaW50ZW50OiBudWxsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG5cbiAgICAgICAgbGV0IGNhcmQ7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBpZiAoIVVVSURfUEFUVEVSTi50ZXN0KGludGVudC5pZCkgfHwgaW50ZW50LnBhdGggIT09ICcvZW50aXR5L3Byb2R1Y3QvJyArIGludGVudC5pZCkgdGhyb3cgRXJyb3IoJ9Cd0LXQutC+0YDRgNC10LrRgtC90L7QtSDQvdCw0LzQtdGA0LXQvdC40LUg0LfQsNC/0LjRgdC4Jyk7XG4gICAgICAgICAgICBjYXJkID0gYXdhaXQgcmVhZEpzb24ocmVhZCwgaW50ZW50LnBhdGgpO1xuICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgcmV0dXJuIHVucmVzb2x2ZWQoam91cm5hbCwgcGVyc2lzdCk7XG4gICAgICAgIH1cblxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgaWYgKCFjYXJkIHx8IGNhcmQuaWQgIT09IGludGVudC5pZCB8fCBjYXJkLm5hbWUgIT09IGludGVudC5uYW1lKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnaWRlbnRpdHknLCAn0JrQsNGA0YLQvtGH0LrQsCDQvdC1INGB0L7QstC/0LDQtNCw0LXRgiDRgSDQvdCw0LzQtdGA0LXQvdC40LXQvCcpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgYmFzZSA9IGNhcmRCYXNlKGNhcmQsIGludGVudC5pZCk7XG4gICAgICAgICAgICBjb25zdCBiYXNlUHJpY2UgPSBzZWxlY3RQcmljZShjYXJkLCBCQVNFX1BSSUNFX1RZUEVfSUQsIEJBU0VfUFJJQ0VfVFlQRV9OQU1FKTtcbiAgICAgICAgICAgIGNvbnN0IHRhcmdldFByaWNlID0gc2VsZWN0UHJpY2UoY2FyZCwgVEFSR0VUX1BSSUNFX1RZUEVfSUQsIFRBUkdFVF9QUklDRV9UWVBFX05BTUUpO1xuICAgICAgICAgICAgY29uc3QgY2FjaGUgPSBuZXcgTWFwKCk7XG4gICAgICAgICAgICBhd2FpdCByZXF1aXJlUnVibGUocmVhZCwgYmFzZVByaWNlLCBiYXNlLCBjYWNoZSk7XG4gICAgICAgICAgICBhd2FpdCByZXF1aXJlUnVibGUocmVhZCwgdGFyZ2V0UHJpY2UsIGJhc2UsIGNhY2hlKTtcbiAgICAgICAgICAgIGlmIChpbnRlZ2VyKGJhc2VQcmljZS52YWx1ZSkgIT09IGludGVudC5iYXNlKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnYmFzZScsICfQkdCw0LfQvtCy0LDRjyDRhtC10L3QsCDQvdC1INGB0L7QstC/0LDQtNCw0LXRgiDRgSDQvdCw0LzQtdGA0LXQvdC40LXQvCcpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGNhbm9uaWNhbChvdGhlclByaWNlcyhjYXJkKSkgIT09IGNhbm9uaWNhbChpbnRlbnQub3RoZXJzKSkge1xuICAgICAgICAgICAgICAgIHRocm93IGludmFsaWQoJ3ByaWNlcycsICfQlNGA0YPQs9C40LUg0YLQuNC/0Ysg0YbQtdC9INC90LUg0YHQvtCy0L/QsNC00LDRjtGCINGBINC90LDQvNC10YDQtdC90LjQtdC8Jyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoY2Fub25pY2FsKGJ1c2luZXNzRmllbGRzKGNhcmQpKSAhPT0gaW50ZW50LmZpZWxkcyB8fCB0YXJnZXRQcmljZS5jdXJyZW5jeS5tZXRhLmhyZWYgIT09IGludGVudC5jdXJyZW5jeS5ocmVmXG4gICAgICAgICAgICAgICAgfHwgdGFyZ2V0UHJpY2UucHJpY2VUeXBlLm1ldGEuaHJlZiAhPT0gaW50ZW50LnByaWNlVHlwZS5ocmVmKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgaW52YWxpZCgnZmllbGRzJywgJ9Cf0L7Qu9GPINC60LDRgNGC0L7Rh9C60Lgg0L3QtSDRgdC+0LLQv9Cw0LTQsNGO0YIg0YEg0L3QsNC80LXRgNC10L3QuNC10LwnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IHZhbHVlID0gaW50ZWdlcih0YXJnZXRQcmljZS52YWx1ZSk7XG4gICAgICAgICAgICBpZiAodmFsdWUgIT09IGludGVudC5vbGQgJiYgdmFsdWUgIT09IGludGVudC5uZXcpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBpbnZhbGlkKCd0YXJnZXQnLCAn0KbQtdC90L3QuNC6INC90LUg0YHQvtCy0L/QsNC00LDQtdGCINC90Lgg0YHQviDRgdGC0LDRgNGL0LwsINC90Lgg0YEg0L3QvtCy0YvQvCDQt9C90LDRh9C10L3QuNC10LwnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGFwcGxpZWQgPSB2YWx1ZSA9PT0gaW50ZW50Lm5ldztcbiAgICAgICAgICAgIHNldE91dGNvbWUoam91cm5hbCwgaW50ZW50LmlkLCBhcHBsaWVkID8gJ2FwcGxpZWQnIDogJ25vdC1hcHBsaWVkJyk7XG4gICAgICAgICAgICByZWNvdW50KGpvdXJuYWwpO1xuICAgICAgICAgICAgam91cm5hbC5pbnRlbnQgPSBudWxsO1xuICAgICAgICAgICAgam91cm5hbC5zdGF0dXMgPSAnaW50ZXJydXB0ZWQnO1xuICAgICAgICAgICAgam91cm5hbC5lcnJvciA9IG51bGw7XG4gICAgICAgICAgICBpZiAoIWF3YWl0IHNhdmVKb3VybmFsKHBlcnNpc3QsIGpvdXJuYWwpKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgc3VtbWFyeTogJ2ludGVycnVwdGVkJywgc3RhdHVzOiAndW5jZXJ0YWluJywgcmVzb2x2ZWQ6IGZhbHNlLCBibG9ja2VkOiB0cnVlLFxuICAgICAgICAgICAgICAgICAgICBvdXRjb21lOiAndW5yZXNvbHZlZCcsIGNoZWNrZWQ6IGpvdXJuYWwuY2hlY2tlZCwgdmVyaWZpZWQ6IGpvdXJuYWwudmVyaWZpZWQsXG4gICAgICAgICAgICAgICAgICAgIGludGVudDogeyBpZDogaW50ZW50LmlkLCBwYXRoOiBpbnRlbnQucGF0aCB9XG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgc3VtbWFyeTogJ2ZpbmlzaGVkJywgc3RhdHVzOiAnaW50ZXJydXB0ZWQnLCByZXNvbHZlZDogdHJ1ZSwgYmxvY2tlZDogZmFsc2UsXG4gICAgICAgICAgICAgICAgb3V0Y29tZTogYXBwbGllZCA/ICdhcHBsaWVkJyA6ICdub3QtYXBwbGllZCcsXG4gICAgICAgICAgICAgICAgY2hlY2tlZDogam91cm5hbC5jaGVja2VkLCB2ZXJpZmllZDogam91cm5hbC52ZXJpZmllZCwgaW50ZW50OiBudWxsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgICAgICAgcmV0dXJuIHVucmVzb2x2ZWQoam91cm5hbCwgcGVyc2lzdCk7XG4gICAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gT2JqZWN0LmZyZWV6ZSh7IHBsYW4sIGFwcGx5LCByZWNvbmNpbGUsIGNhbGN1bGF0ZSB9KTtcbn1cbiIsIi8vIE9uZSBNZW1jaGF0IHdyaXRlciBhY3Jvc3MgYWxsIG5hdGl2ZSBwYW5lbHMuIEFuIHVuZmluaXNoZWQgam91cm5hbCBzdXJ2aXZlcyB3b3JrZXIgcmVzdGFydHMuXG5jb25zdCBNRU1DSEFUX1JFUFJJQ0VfSk9VUk5BTCA9ICdtZW1jaGF0UmVwcmljZUpvdXJuYWxfdjEnO1xuXG5jb25zdCByZXByaWNlUHJldmlld3MgPSBuZXcgTWFwKCk7XG5jb25zdCByZXByaWNlU2V0dGluZ3MgPSBuZXcgTWFwKCk7XG5jb25zdCByZXByaWNlUGVuZGluZyA9IG5ldyBTZXQoKTtcbmxldCByZXByaWNlQnVzeSA9IGZhbHNlO1xuXG5mdW5jdGlvbiByZXByaWNlT3duZXIoc2VuZGVyKSB7XG4gICAgaWYgKHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikpIHJldHVybiAnbmF0aXZlOicgKyBzZW5kZXIudXJsO1xuICAgIGlmICh0cnVzdGVkQ29udGVudFNlbmRlcihzZW5kZXIpICYmIHR5cGVvZiBzZW5kZXIuZG9jdW1lbnRJZCA9PT0gJ3N0cmluZycgJiYgc2VuZGVyLmRvY3VtZW50SWQpIHtcbiAgICAgICAgcmV0dXJuIGBjb250ZW50OiR7c2VuZGVyLnRhYi5pZH06JHtzZW5kZXIuZG9jdW1lbnRJZH1gO1xuICAgIH1cbiAgICByZXR1cm4gJyc7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHJlcHJpY2VBY2Nlc3Moc2VuZGVyKSB7XG4gICAgaWYgKCFyZXByaWNlT3duZXIoc2VuZGVyKSkgdGhyb3cgRXJyb3IoJ9Cf0LDQvdC10LvRjCDQvtGC0LrQu9GO0YfQtdC90LAnKTtcbiAgICBjb25zdCBvcmlnaW4gPSBydW50aW1lU2VuZGVyT3JpZ2luKHNlbmRlcik7XG4gICAgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VSZWFkeTtcbiAgICBhd2FpdCBwcml2YXRlU3RvcmFnZUNoYWluO1xuICAgIGNvbnN0IGtleSA9ICdtZW1jaGF0UHJpdmF0ZV92MTonICsgb3JpZ2luO1xuICAgIGNvbnN0IGJ1Y2tldCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoa2V5KSlba2V5XTtcbiAgICBjb25zdCBhcGkgPSBKU09OLnBhcnNlKGJ1Y2tldD8uaXRlbXM/LlsnbWVtY2hhdDpoYWNrZXJNc0FwaV92MSddPy52YWx1ZSB8fCAne30nKTtcbiAgICBpZiAoIXJlcHJpY2VPd25lcihzZW5kZXIpIHx8IGFwaS5iZWFyZXJFbmFibGVkICE9PSB0cnVlIHx8IHR5cGVvZiBhcGkudG9rZW4gIT09ICdzdHJpbmcnIHx8ICFhcGkudG9rZW4udHJpbSgpXG4gICAgICAgIHx8IHR5cGVvZiBhcGkucmVmZXJlbmNlU2NvcGUgIT09ICdzdHJpbmcnIHx8ICFhcGkucmVmZXJlbmNlU2NvcGUpIHRocm93IEVycm9yKCdCZWFyZXIg0L3QtdC00L7RgdGC0YPQv9C10L0nKTtcbiAgICByZXR1cm4geyBvcmlnaW4sIHNjb3BlOiBhcGkucmVmZXJlbmNlU2NvcGUsIHRva2VuOiBhcGkudG9rZW4gfTtcbn1cblxuZnVuY3Rpb24gcmVwcmljZVNhbWVBY2NvdW50KGxlZnQsIHJpZ2h0KSB7XG4gICAgcmV0dXJuIGxlZnQub3JpZ2luID09PSByaWdodC5vcmlnaW4gJiYgbGVmdC5zY29wZSA9PT0gcmlnaHQuc2NvcGU7XG59XG5cbmxldCBzYWxlc1NldHRpbmdzQ2hhaW4gPSBQcm9taXNlLnJlc29sdmUoKTtcbmZ1bmN0aW9uIHNhbGVzU2V0dGluZ3NNZXNzYWdlKG1lc3NhZ2UsIHNlbmRlcikge1xuICAgIGNvbnN0IHdvcmsgPSBzYWxlc1NldHRpbmdzQ2hhaW4udGhlbihhc3luYyAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHsgYWNjb3VudElkIH0gPSBtZXNzYWdlO1xuICAgICAgICBjb25zdCBzYXZlID0gbWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpzYWxlcy1zZXR0aW5ncy1zYXZlJztcbiAgICAgICAgaWYgKHR5cGVvZiBhY2NvdW50SWQgIT09ICdzdHJpbmcnIHx8ICFNRU1DSEFUX1JFUFJJQ0VfVVVJRC50ZXN0KGFjY291bnRJZCkpIHJldHVybiB7IG9rOiBmYWxzZSB9O1xuICAgICAgICBjb25zdCBjcmVkZW50aWFsID0gYXdhaXQgcmVwcmljZUFjY2VzcyhzZW5kZXIpO1xuICAgICAgICBjb25zdCBrZXkgPSAnbWVtY2hhdFNhbGVzU3RvcmVfdjE6JyArIGNyZWRlbnRpYWwub3JpZ2luICsgJzonICsgYWNjb3VudElkO1xuICAgICAgICBjb25zdCBzdG9yZUlkID0gc2F2ZSA/IG1lc3NhZ2Uuc3RvcmVJZCA6IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoa2V5KSlba2V5XTtcbiAgICAgICAgaWYgKCFzYXZlICYmIHN0b3JlSWQgPT0gbnVsbCkgcmV0dXJuIHsgb2s6IHRydWUsIHN0b3JlSWQ6IG51bGwgfTtcbiAgICAgICAgaWYgKHR5cGVvZiBzdG9yZUlkICE9PSAnc3RyaW5nJyB8fCAhTUVNQ0hBVF9SRVBSSUNFX1VVSUQudGVzdChzdG9yZUlkKSkgcmV0dXJuIHsgb2s6IGZhbHNlIH07XG4gICAgICAgIGNvbnN0IGN1cnJlbnQgPSBhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBhY3RpdmUgPSBhd2FpdCByZXByaWNlQWNjZXNzKHNlbmRlcik7XG4gICAgICAgICAgICByZXR1cm4gcmVwcmljZVNhbWVBY2NvdW50KGFjdGl2ZSwgY3JlZGVudGlhbCkgJiYgYWN0aXZlLnRva2VuID09PSBjcmVkZW50aWFsLnRva2VuO1xuICAgICAgICB9O1xuICAgICAgICBjb25zdCByZXNwb25zZSA9IGF3YWl0IHBlcmZvcm1SZXF1ZXN0KHsgaWQ6ICdzYWxlcy1zdG9yZS0nICsgY3J5cHRvLnJhbmRvbVVVSUQoKSwgcmVxdWVzdDoge1xuICAgICAgICAgICAgdXJsOiBNRU1DSEFUX1JFUFJJQ0VfQVBJICsgJy9lbnRpdHkvc3RvcmUvJyArIHN0b3JlSWQsIG1ldGhvZDogJ0dFVCcsIGFub255bW91czogdHJ1ZSwgY3JlZGVudGlhbEd1YXJkOiB0cnVlLFxuICAgICAgICAgICAgaGVhZGVyczogeyBBdXRob3JpemF0aW9uOiAnQmVhcmVyICcgKyBjcmVkZW50aWFsLnRva2VuLCBBY2NlcHQ6ICdhcHBsaWNhdGlvbi9qc29uO2NoYXJzZXQ9dXRmLTgnIH0sXG4gICAgICAgIH0gfSwgc2VuZGVyLCB1bmRlZmluZWQsIGN1cnJlbnQpO1xuICAgICAgICBpZiAocmVzcG9uc2UuZXZlbnQgIT09ICdsb2FkJyB8fCAhYXdhaXQgY3VycmVudCgpKSByZXR1cm4geyBvazogZmFsc2UgfTtcbiAgICAgICAgaWYgKCFzYXZlICYmIHJlc3BvbnNlLnJlc3BvbnNlLnN0YXR1cyA9PT0gNDA0KSByZXR1cm4geyBvazogdHJ1ZSwgc3RvcmVJZDogbnVsbCB9O1xuICAgICAgICBpZiAocmVzcG9uc2UucmVzcG9uc2Uuc3RhdHVzICE9PSAyMDApIHJldHVybiB7IG9rOiBmYWxzZSB9O1xuICAgICAgICBjb25zdCBzdG9yZSA9IEpTT04ucGFyc2UocmVzcG9uc2UucmVzcG9uc2UucmVzcG9uc2VUZXh0KTtcbiAgICAgICAgaWYgKHN0b3JlLmlkICE9PSBzdG9yZUlkIHx8IHN0b3JlLmFjY291bnRJZCAhPT0gYWNjb3VudElkIHx8IHN0b3JlLmFyY2hpdmVkID09PSB0cnVlKSB7XG4gICAgICAgICAgICByZXR1cm4gc2F2ZSA/IHsgb2s6IGZhbHNlIH0gOiB7IG9rOiB0cnVlLCBzdG9yZUlkOiBudWxsIH07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHNhdmUpIHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldCh7IFtrZXldOiBzdG9yZUlkIH0pO1xuICAgICAgICAgICAgaWYgKChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoa2V5KSlba2V5XSAhPT0gc3RvcmVJZCkgcmV0dXJuIHsgb2s6IGZhbHNlIH07XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIHN0b3JlSWQgfTtcbiAgICB9KTtcbiAgICBzYWxlc1NldHRpbmdzQ2hhaW4gPSB3b3JrLmNhdGNoKCgpID0+IHt9KTtcbiAgICByZXR1cm4gd29yay5jYXRjaCgoKSA9PiAoeyBvazogZmFsc2UgfSkpO1xufVxuXG5mdW5jdGlvbiByZXByaWNlUnVsZXNLZXkob3JpZ2luKSB7IHJldHVybiAnbWVtY2hhdFJlcHJpY2VSdWxlc192MTonICsgb3JpZ2luOyB9XG5cbmFzeW5jIGZ1bmN0aW9uIHJlcHJpY2VMb2FkUnVsZXMoYWNjZXNzKSB7XG4gICAgY29uc3Qga2V5ID0gcmVwcmljZVJ1bGVzS2V5KGFjY2Vzcy5vcmlnaW4pO1xuICAgIGNvbnN0IHJlY29yZCA9IChhd2FpdCBjaHJvbWUuc3RvcmFnZS5sb2NhbC5nZXQoa2V5KSlba2V5XTtcbiAgICBpZiAocmVjb3JkPy5zY29wZSAhPT0gYWNjZXNzLnNjb3BlKSByZXR1cm4gbnVsbDtcbiAgICBpZiAodHlwZW9mIHJlY29yZC5yZXZpc2lvbiAhPT0gJ3N0cmluZycgfHwgIXJlY29yZC5ydWxlcykgdGhyb3cgRXJyb3IoJ9Cf0YDQsNCy0LjQu9CwINC/0LXRgNC10L7RhtC10L3QutC4INC90LXQtNC+0YHRgtGD0L/QvdGLLicpO1xuICAgIHJldHVybiByZWNvcmQ7XG59XG5cbmZ1bmN0aW9uIHJlcHJpY2VPcmRlcklkKHJhdykge1xuICAgIGlmICh0eXBlb2YgcmF3ICE9PSAnc3RyaW5nJyB8fCByYXcubGVuZ3RoID4gMjU2KSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBwcmVmaXggPSAnaHR0cHM6Ly9vbmxpbmUubW95c2tsYWQucnUvYXBwLyNpbnRlcm5hbG9yZGVyL2VkaXQ/aWQ9JztcbiAgICBjb25zdCB1cmwgPSByYXcudHJpbSgpO1xuICAgIGNvbnN0IGlkID0gdXJsLnNsaWNlKHByZWZpeC5sZW5ndGgpO1xuICAgIHJldHVybiB1cmwuc3RhcnRzV2l0aChwcmVmaXgpICYmIE1FTUNIQVRfUkVQUklDRV9VVUlELnRlc3QoaWQpID8gaWQgOiBudWxsO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZXByaWNlTGl2ZShzZW5kZXIsIG9yaWdpbikge1xuICAgIGlmICh0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSByZXR1cm4gcnVudGltZVNlbmRlck9yaWdpbihzZW5kZXIpID09PSBvcmlnaW47XG4gICAgbGV0IHRpbWVyO1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHJlcGx5ID0gYXdhaXQgUHJvbWlzZS5yYWNlKFtcbiAgICAgICAgICAgIGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHNlbmRlci50YWIuaWQsIHsgdHlwZTogJ21lbWNoYXQ6cmVwcmljZS1jdXJyZW50JyB9LCB7IGRvY3VtZW50SWQ6IHNlbmRlci5kb2N1bWVudElkIH0pLFxuICAgICAgICAgICAgbmV3IFByb21pc2UocmVzb2x2ZSA9PiB7IHRpbWVyID0gc2V0VGltZW91dChyZXNvbHZlLCAxMDAwKTsgfSlcbiAgICAgICAgXSk7XG4gICAgICAgIHJldHVybiByZXBseT8uY3VycmVudCA9PT0gdHJ1ZSAmJiByZXBseS51cmwgPT09IHNlbmRlci51cmwgJiYgbmV3IFVSTChyZXBseS51cmwpLm9yaWdpbiA9PT0gb3JpZ2luO1xuICAgIH0gY2F0Y2ggeyByZXR1cm4gZmFsc2U7IH1cbiAgICBmaW5hbGx5IHsgY2xlYXJUaW1lb3V0KHRpbWVyKTsgfVxufVxuXG5mdW5jdGlvbiByZXByaWNlUmVtZW1iZXIobWFwLCBvd25lciwgdmFsdWUpIHtcbiAgICBtYXAuZGVsZXRlKG93bmVyKTtcbiAgICBmb3IgKGNvbnN0IFtrZXksIGVudHJ5XSBvZiBtYXApIGlmIChlbnRyeS5leHBpcmVzIDwgRGF0ZS5ub3coKSkgbWFwLmRlbGV0ZShrZXkpO1xuICAgIGlmIChtYXAuc2l6ZSA+PSAzMikgcmV0dXJuIGZhbHNlO1xuICAgIG1hcC5zZXQob3duZXIsIHsgLi4udmFsdWUsIGV4cGlyZXM6IERhdGUubm93KCkgKyA1ICogNjAgKiAxMDAwIH0pO1xuICAgIHJldHVybiB0cnVlO1xufVxuXG5mdW5jdGlvbiByZXByaWNlUmVjb3ZlcnlDb25maWcoc2F2ZWQpIHtcbiAgICBpZiAoc2F2ZWQuY29uZmlnKSByZXR1cm4gc2F2ZWQuY29uZmlnO1xuICAgIC8vIFYxIGpvdXJuYWxzIHByZWRhdGUgY29uZmlndXJhYmxlIHJ1bGVzLiBVc2Ugb25seSB0aGUgSURzIGNhcHR1cmVkIGluIHRoZVxuICAgIC8vIG9yaWdpbmFsIGpvdXJuYWw7IHRoZSBsZWdhY3kgc2V0dXAga2V5IGFuZCBjdXJyZW50IGRlZmF1bHRzIGFyZSBub3QgbmVlZGVkLlxuICAgIGNvbnN0IG9sZCA9IEpTT04ucGFyc2Uoc2F2ZWQuY29uZmlnS2V5IHx8ICdudWxsJyk7XG4gICAgaWYgKCFvbGQgfHwgIVsnb3JkZXJJZCcsICdiYXNlVHlwZUlkJywgJ3RhcmdldFR5cGVJZCddLmV2ZXJ5KGtleSA9PlxuICAgICAgICB0eXBlb2Ygb2xkW2tleV0gPT09ICdzdHJpbmcnICYmIE1FTUNIQVRfUkVQUklDRV9VVUlELnRlc3Qob2xkW2tleV0pKSB8fCBvbGQuYmFzZVR5cGVJZCA9PT0gb2xkLnRhcmdldFR5cGVJZCkge1xuICAgICAgICB0aHJvdyBFcnJvcign0JbRg9GA0L3QsNC7INC90LXQtNC+0YHRgtGD0L/QtdC9Jyk7XG4gICAgfVxuICAgIHJldHVybiB7IG9yZGVySWQ6IG9sZC5vcmRlcklkLCBiYXNlVHlwZUlkOiBvbGQuYmFzZVR5cGVJZCwgdGFyZ2V0VHlwZUlkOiBvbGQudGFyZ2V0VHlwZUlkLFxuICAgICAgICB0YXJnZXRUeXBlTmFtZTogc2F2ZWQuam91cm5hbC5pbnRlbnQ/LnByaWNlVHlwZT8ubmFtZSB9O1xufVxuXG5mdW5jdGlvbiByZXByaWNlVW5maW5pc2hlZChyZWNvcmQpIHtcbiAgICByZXR1cm4gISFyZWNvcmQgJiYgKHJlY29yZC5qb3VybmFsPy5pbnRlbnQgIT0gbnVsbCB8fCAhWyd2ZXJpZmllZCcsICdpbnRlcnJ1cHRlZCcsICdmYWlsZWQnXS5pbmNsdWRlcyhyZWNvcmQuam91cm5hbD8uc3RhdHVzKSk7XG59XG5cbmZ1bmN0aW9uIHJlcHJpY2VKb3VybmFsSnNvbih2YWx1ZSkge1xuICAgIHJldHVybiBKU09OLnN0cmluZ2lmeSh2YWx1ZSwgKF9rZXksIGl0ZW0pID0+IGl0ZW0gJiYgdHlwZW9mIGl0ZW0gPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGl0ZW0pXG4gICAgICAgID8gT2JqZWN0LmZyb21FbnRyaWVzKE9iamVjdC5rZXlzKGl0ZW0pLnNvcnQoKS5tYXAoa2V5ID0+IFtrZXksIGl0ZW1ba2V5XV0pKSA6IGl0ZW0pO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZXByaWNlTG9hZEpvdXJuYWwoKSB7XG4gICAgYXdhaXQgcHJpdmF0ZVN0b3JhZ2VSZWFkeTtcbiAgICBjb25zdCByZWNvcmQgPSAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KE1FTUNIQVRfUkVQUklDRV9KT1VSTkFMKSlbTUVNQ0hBVF9SRVBSSUNFX0pPVVJOQUxdO1xuICAgIGlmIChyZWNvcmQgPT09IHVuZGVmaW5lZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKCFyZWNvcmQgfHwgdHlwZW9mIHJlY29yZC5vcmlnaW4gIT09ICdzdHJpbmcnIHx8IHR5cGVvZiByZWNvcmQuc2NvcGUgIT09ICdzdHJpbmcnIHx8ICFyZWNvcmQuam91cm5hbFxuICAgICAgICB8fCAhWyd3cml0aW5nJywgJ3ZlcmlmaWVkJywgJ3VuY2VydGFpbicsICdpbnRlcnJ1cHRlZCcsICdmYWlsZWQnXS5pbmNsdWRlcyhyZWNvcmQuam91cm5hbC5zdGF0dXMpKSB0aHJvdyBFcnJvcign0JbRg9GA0L3QsNC7INC90LXQtNC+0YHRgtGD0L/QtdC9Jyk7XG4gICAgcmV0dXJuIHJlY29yZDtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcmVwcmljZU1lc3NhZ2UobWVzc2FnZSwgc2VuZGVyKSB7XG4gICAgY29uc3QgYWN0aW9uID0gbWVzc2FnZS5hY3Rpb247XG4gICAgY29uc3QgcmVmdXNlID0gKGVycm9yLCByZWNvdmVyeSA9IGZhbHNlKSA9PiAoeyBvazogZmFsc2UsIGVycm9yLCByZWNvdmVyeSB9KTtcbiAgICBjb25zdCBvd25lciA9IHJlcHJpY2VPd25lcihzZW5kZXIpO1xuICAgIGlmICghb3duZXIgfHwgIVsncHJldmlldycsICdhcHBseScsICdyZWNvdmVyJywgJ3NldHRpbmdzLWxvYWQnLCAnc2V0dGluZ3Mtc2F2ZSddLmluY2x1ZGVzKGFjdGlvbikpIHtcbiAgICAgICAgcmV0dXJuIHJlZnVzZSgn0JfQsNC/0YDQvtGBINC/0LXRgNC10L7RhtC10L3QutC4INC+0YLQutC70L7QvdGR0L0uJyk7XG4gICAgfVxuICAgIGNvbnN0IHNldHRpbmdzID0gYWN0aW9uLnN0YXJ0c1dpdGgoJ3NldHRpbmdzLScpO1xuICAgIGNvbnN0IGNoYW5nZXNTdGF0ZSA9IFsnYXBwbHknLCAncmVjb3ZlcicsICdzZXR0aW5ncy1zYXZlJ10uaW5jbHVkZXMoYWN0aW9uKTtcbiAgICBpZiAocmVwcmljZUJ1c3kgfHwgcmVwcmljZVBlbmRpbmcuaGFzKG93bmVyKSkgcmV0dXJuIHJlZnVzZSgn0JTRgNGD0LPQvtC5INC30LDQv9GA0L7RgSDQv9C10YDQtdC+0YbQtdC90LrQuCDRg9C20LUg0LLRi9C/0L7Qu9C90Y/QtdGC0YHRjy4nKTtcbiAgICBjb25zdCBvcmRlcklkID0gYWN0aW9uID09PSAncHJldmlldycgPyByZXByaWNlT3JkZXJJZChtZXNzYWdlLm9yZGVyTGluaykgOiBudWxsO1xuICAgIGlmIChhY3Rpb24gPT09ICdwcmV2aWV3Jykge1xuICAgICAgICByZXByaWNlUHJldmlld3MuZGVsZXRlKG93bmVyKTtcbiAgICAgICAgaWYgKCFvcmRlcklkKSByZXR1cm4gcmVmdXNlKCfQktGB0YLQsNCy0YzRgtC1INGB0YHRi9C70LrRgyDQvdCwINCy0L3Rg9GC0YDQtdC90L3QuNC5INC30LDQutCw0Lcg0LjQtyBvbmxpbmUubW95c2tsYWQucnUuJyk7XG4gICAgfVxuICAgIGlmIChjaGFuZ2VzU3RhdGUpIHJlcHJpY2VCdXN5ID0gdHJ1ZTtcbiAgICByZXByaWNlUGVuZGluZy5hZGQob3duZXIpO1xuICAgIGxldCBlbnRlcmVkU2VydmljZSA9IGZhbHNlO1xuICAgIGxldCBydW5JZCA9IG51bGw7XG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3QgY3JlZGVudGlhbCA9IGF3YWl0IHJlcHJpY2VBY2Nlc3Moc2VuZGVyKTtcbiAgICAgICAgY29uc3QgcnVsZXNSZWNvcmQgPSBhY3Rpb24gPT09ICdyZWNvdmVyJyA/IG51bGwgOiBhd2FpdCByZXByaWNlTG9hZFJ1bGVzKGNyZWRlbnRpYWwpO1xuICAgICAgICBjb25zdCByZXZpc2lvbiA9IHJ1bGVzUmVjb3JkPy5yZXZpc2lvbiA/PyBudWxsO1xuICAgICAgICBjb25zdCBpc0N1cnJlbnQgPSBhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBpZiAoIWF3YWl0IHJlcHJpY2VMaXZlKHNlbmRlciwgY3JlZGVudGlhbC5vcmlnaW4pKSByZXR1cm4gZmFsc2U7XG4gICAgICAgICAgICBjb25zdCBjdXJyZW50ID0gYXdhaXQgcmVwcmljZUFjY2VzcyhzZW5kZXIpO1xuICAgICAgICAgICAgaWYgKCFyZXByaWNlU2FtZUFjY291bnQoY3VycmVudCwgY3JlZGVudGlhbCkgfHwgY3VycmVudC50b2tlbiAhPT0gY3JlZGVudGlhbC50b2tlbikgcmV0dXJuIGZhbHNlO1xuICAgICAgICAgICAgY29uc3QgbGF0ZXN0ID0gYWN0aW9uID09PSAncmVjb3ZlcicgPyBudWxsIDogYXdhaXQgcmVwcmljZUxvYWRSdWxlcyhjdXJyZW50KTtcbiAgICAgICAgICAgIHJldHVybiByZXByaWNlT3duZXIoc2VuZGVyKSA9PT0gb3duZXIgJiYgKGxhdGVzdD8ucmV2aXNpb24gPz8gbnVsbCkgPT09IHJldmlzaW9uXG4gICAgICAgICAgICAgICAgJiYgcmVwcmljZUpvdXJuYWxKc29uKGxhdGVzdD8ucnVsZXMgPz8gbnVsbCkgPT09IHJlcHJpY2VKb3VybmFsSnNvbihydWxlc1JlY29yZD8ucnVsZXMgPz8gbnVsbCk7XG4gICAgICAgIH07XG4gICAgICAgIGNvbnN0IHJlcXVlc3QgPSBhc3luYyAobWV0aG9kLCBwYXRoLCBib2R5KSA9PiB7XG4gICAgICAgICAgICBjb25zdCB1cmwgPSBuZXcgVVJMKE1FTUNIQVRfUkVQUklDRV9BUEkgKyBwYXRoKTtcbiAgICAgICAgICAgIGlmICh1cmwub3JpZ2luICE9PSAnaHR0cHM6Ly9hcGkubW95c2tsYWQucnUnIHx8ICEvXlxcL2FwaVxcL3JlbWFwXFwvMVxcLjJcXC8oPzplbnRpdHl8Y29udGV4dClcXC8vLnRlc3QodXJsLnBhdGhuYW1lKSB8fCB1cmwuaGFzaCkgdGhyb3cgRXJyb3IoJ0ludmFsaWQgQVBJIHBhdGgnKTtcbiAgICAgICAgICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgcGVyZm9ybVJlcXVlc3QoeyBpZDogJ3JlcHJpY2UtJyArIGNyeXB0by5yYW5kb21VVUlEKCksIHJlcXVlc3Q6IHtcbiAgICAgICAgICAgICAgICB1cmw6IHVybC5ocmVmLCBtZXRob2QsIGFub255bW91czogdHJ1ZSwgY3JlZGVudGlhbEd1YXJkOiB0cnVlLFxuICAgICAgICAgICAgICAgIGhlYWRlcnM6IHsgQXV0aG9yaXphdGlvbjogJ0JlYXJlciAnICsgY3JlZGVudGlhbC50b2tlbiwgQWNjZXB0OiAnYXBwbGljYXRpb24vanNvbjtjaGFyc2V0PXV0Zi04JywgLi4uKGJvZHkgPyB7ICdDb250ZW50LVR5cGUnOiAnYXBwbGljYXRpb24vanNvbjtjaGFyc2V0PXV0Zi04JyB9IDoge30pIH0sXG4gICAgICAgICAgICAgICAgZGF0YTogYm9keSA/IEpTT04uc3RyaW5naWZ5KGJvZHkpIDogdW5kZWZpbmVkXG4gICAgICAgICAgICB9IH0sIHNlbmRlciwgdW5kZWZpbmVkLCBpc0N1cnJlbnQpO1xuICAgICAgICAgICAgaWYgKHJlc3BvbnNlLmV2ZW50ICE9PSAnbG9hZCcgfHwgIWF3YWl0IGlzQ3VycmVudCgpKSB0aHJvdyBFcnJvcign0KHQvtC10LTQuNC90LXQvdC40LUg0YEg0JzQvtC50KHQutC70LDQtCDQv9C+0YLQtdGA0Y/QvdC+Jyk7XG4gICAgICAgICAgICBjb25zdCBzdGF0dXMgPSByZXNwb25zZS5yZXNwb25zZS5zdGF0dXM7XG4gICAgICAgICAgICBpZiAoc3RhdHVzIDwgMjAwIHx8IHN0YXR1cyA+PSAzMDApIHsgY29uc3QgZXJyb3IgPSBFcnJvcign0JzQvtC50KHQutC70LDQtDogSFRUUCAnICsgc3RhdHVzKTsgZXJyb3Iuc3RhdHVzID0gc3RhdHVzOyB0aHJvdyBlcnJvcjsgfVxuICAgICAgICAgICAgcmV0dXJuIG1ldGhvZCA9PT0gJ0dFVCcgPyBKU09OLnBhcnNlKHJlc3BvbnNlLnJlc3BvbnNlLnJlc3BvbnNlVGV4dCkgOiB1bmRlZmluZWQ7XG4gICAgICAgIH07XG4gICAgICAgIGlmIChzZXR0aW5ncykge1xuICAgICAgICAgICAgaWYgKGFjdGlvbiA9PT0gJ3NldHRpbmdzLWxvYWQnKSB7XG4gICAgICAgICAgICAgICAgcmVwcmljZVNldHRpbmdzLmRlbGV0ZShvd25lcik7XG4gICAgICAgICAgICAgICAgY29uc3QgdHlwZXMgPSBtZW1jaGF0UmVwcmljZVByaWNlVHlwZXMoYXdhaXQgcmVxdWVzdCgnR0VUJywgTUVNQ0hBVF9SRVBSSUNFX1BSSUNFX1RZUEVTKSk7XG4gICAgICAgICAgICAgICAgaWYgKHR5cGVzLnNpemUgPCAyKSByZXR1cm4gcmVmdXNlKCfQkiDQnNC+0LnQodC60LvQsNC0INC90YPQttC90Ysg0YXQvtGC0Y8g0LHRiyDQtNCy0LAg0YLQuNC/0LAg0YbQtdC9LicpO1xuICAgICAgICAgICAgICAgIGNvbnN0IGlkID0gY3J5cHRvLnJhbmRvbVVVSUQoKTtcbiAgICAgICAgICAgICAgICBpZiAoIXJlcHJpY2VSZW1lbWJlcihyZXByaWNlU2V0dGluZ3MsIG93bmVyLCB7IGlkLCBjcmVkZW50aWFsLCByZXZpc2lvbiwgdHlwZXMsIHNvdXJjZVVybDogc2VuZGVyLnVybCB9KSkge1xuICAgICAgICAgICAgICAgICAgICByZXR1cm4gcmVmdXNlKCfQodC70LjRiNC60L7QvCDQvNC90L7Qs9C+INC+0YLQutGA0YvRgtGL0YUg0L3QsNGB0YLRgNC+0LXQui4g0J/QvtCy0YLQvtGA0LjRgtC1INC/0L7Qt9C20LUuJyk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBpZCwgcnVsZXM6IHJ1bGVzUmVjb3JkPy5ydWxlcyB8fCBNRU1DSEFUX1JFUFJJQ0VfREVGQVVMVFMsXG4gICAgICAgICAgICAgICAgICAgIHByaWNlVHlwZXM6IEFycmF5LmZyb20odHlwZXMsIChbaWQsIG5hbWVdKSA9PiAoeyBpZCwgbmFtZSB9KSkgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IG9wZW5lZCA9IHJlcHJpY2VTZXR0aW5ncy5nZXQob3duZXIpO1xuICAgICAgICAgICAgaWYgKG1lc3NhZ2UuY29uZmlybWVkICE9PSB0cnVlIHx8ICFvcGVuZWQgfHwgb3BlbmVkLmlkICE9PSBtZXNzYWdlLmlkIHx8IG9wZW5lZC5leHBpcmVzIDwgRGF0ZS5ub3coKVxuICAgICAgICAgICAgICAgIHx8ICFyZXByaWNlU2FtZUFjY291bnQob3BlbmVkLmNyZWRlbnRpYWwsIGNyZWRlbnRpYWwpIHx8IG9wZW5lZC5jcmVkZW50aWFsLnRva2VuICE9PSBjcmVkZW50aWFsLnRva2VuXG4gICAgICAgICAgICAgICAgfHwgb3BlbmVkLnJldmlzaW9uICE9PSByZXZpc2lvbiB8fCBvcGVuZWQuc291cmNlVXJsICE9PSBzZW5kZXIudXJsKSByZXR1cm4gcmVmdXNlKCfQndCw0YHRgtGA0L7QudC60Lgg0YPRgdGC0LDRgNC10LvQuC4g0JfQsNCz0YDRg9C30LjRgtC1INGC0LjQv9GLINGG0LXQvSDQt9Cw0L3QvtCy0L4uJyk7XG4gICAgICAgICAgICBjb25zdCB7IGJhc2VUeXBlSWQsIHRhcmdldFR5cGVJZCB9ID0gbWVzc2FnZS5ydWxlcyA/PyB7fTtcbiAgICAgICAgICAgIGlmICghb3BlbmVkLnR5cGVzLmhhcyhiYXNlVHlwZUlkKSB8fCAhb3BlbmVkLnR5cGVzLmhhcyh0YXJnZXRUeXBlSWQpIHx8IGJhc2VUeXBlSWQgPT09IHRhcmdldFR5cGVJZCkge1xuICAgICAgICAgICAgICAgIHJldHVybiByZWZ1c2UoJ9CS0YvQsdC10YDQuNGC0LUg0LTQstCwINGA0LDQt9C90YvRhSDRgtC40L/QsCDRhtC10L0g0LjQtyDRgdC/0YDQsNCy0L7Rh9C90LjQutCwLicpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgbGV0IGZvcm11bGE7XG4gICAgICAgICAgICB0cnkgeyBmb3JtdWxhID0gbWVtY2hhdFJlcHJpY2VGb3JtdWxhKG1lc3NhZ2UucnVsZXMpOyB9IGNhdGNoIChlcnJvcikgeyByZXR1cm4gcmVmdXNlKGVycm9yLm1lc3NhZ2UpOyB9XG4gICAgICAgICAgICBjb25zdCBydWxlcyA9IHsgYmFzZVR5cGVJZCwgYmFzZVR5cGVOYW1lOiBvcGVuZWQudHlwZXMuZ2V0KGJhc2VUeXBlSWQpLCB0YXJnZXRUeXBlSWQsXG4gICAgICAgICAgICAgICAgdGFyZ2V0VHlwZU5hbWU6IG9wZW5lZC50eXBlcy5nZXQodGFyZ2V0VHlwZUlkKSwgLi4uZm9ybXVsYSB9O1xuICAgICAgICAgICAgY29uc3Qga2V5ID0gcmVwcmljZVJ1bGVzS2V5KGNyZWRlbnRpYWwub3JpZ2luKTtcbiAgICAgICAgICAgIGNvbnN0IGV4cGVjdGVkID0geyBzY29wZTogY3JlZGVudGlhbC5zY29wZSwgcmV2aXNpb246IGNyeXB0by5yYW5kb21VVUlEKCksIHJ1bGVzIH07XG4gICAgICAgICAgICBpZiAoIWF3YWl0IGlzQ3VycmVudCgpKSByZXR1cm4gcmVmdXNlKCfQndCw0YHRgtGA0L7QudC60Lgg0YPRgdGC0LDRgNC10LvQuC4g0JfQsNCz0YDRg9C30LjRgtC1INGC0LjQv9GLINGG0LXQvSDQt9Cw0L3QvtCy0L4uJyk7XG4gICAgICAgICAgICByZXByaWNlU2V0dGluZ3MuZGVsZXRlKG93bmVyKTtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldCh7IFtrZXldOiBleHBlY3RlZCB9KTtcbiAgICAgICAgICAgIGlmIChyZXByaWNlSm91cm5hbEpzb24oKGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLmdldChrZXkpKVtrZXldKSAhPT0gcmVwcmljZUpvdXJuYWxKc29uKGV4cGVjdGVkKSkge1xuICAgICAgICAgICAgICAgIHJldHVybiByZWZ1c2UoJ9Ch0L7RhdGA0LDQvdC10L3QuNC1INC/0YDQsNCy0LjQuyDQvdC1INC/0L7QtNGC0LLQtdGA0LbQtNC10L3Qvi4g0J7RgtC60YDQvtC50YLQtSDQvdCw0YHRgtGA0L7QudC60Lgg0LfQsNC90L7QstC+LicpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIHJ1bGVzIH07XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgc2F2ZWQgPSBhd2FpdCByZXByaWNlTG9hZEpvdXJuYWwoKTtcbiAgICAgICAgY29uc3QgdW5maW5pc2hlZCA9IHJlcHJpY2VVbmZpbmlzaGVkKHNhdmVkKTtcbiAgICAgICAgaWYgKHVuZmluaXNoZWQgJiYgIXJlcHJpY2VTYW1lQWNjb3VudChzYXZlZCwgY3JlZGVudGlhbCkpIHtcbiAgICAgICAgICAgIHJldHVybiByZWZ1c2UoJ9CV0YHRgtGMINC90LXQt9Cw0LLQtdGA0YjRkdC90L3QsNGPINC/0LXRgNC10L7RhtC10L3QutCwLiDQlNC70Y8g0L/RgNC+0LLQtdGA0LrQuCDQvdGD0LbQtdC9INC/0YDQtdC20L3QuNC5INC/0YDQvtGE0LjQu9GMIEJlYXJlci4nKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAodW5maW5pc2hlZCAmJiBhY3Rpb24gIT09ICdyZWNvdmVyJykgcmV0dXJuIHJlZnVzZSgn0J3QtdC30LDQstC10YDRiNGR0L3QvdCw0Y8g0L/QtdGA0LXQvtGG0LXQvdC60LAuINCh0L3QsNGH0LDQu9CwINC/0YDQvtCy0LXRgNGM0YLQtSDQt9Cw0L/QuNGB0Ywg0LIg0JzQvtC50KHQutC70LDQtC4nLCB0cnVlKTtcbiAgICAgICAgaWYgKGFjdGlvbiA9PT0gJ3JlY292ZXInICYmICF1bmZpbmlzaGVkKSByZXR1cm4geyBvazogdHJ1ZSwgc3RhdHVzOiAnbm9uZScsIHZlcmlmaWVkOiAwIH07XG4gICAgICAgIGlmIChhY3Rpb24gIT09ICdyZWNvdmVyJyAmJiAhcnVsZXNSZWNvcmQpIHJldHVybiByZWZ1c2UoJ9CS0YvQsdC10YDQuNGC0LUg0Lgg0YHQvtGF0YDQsNC90LjRgtC1INGC0LjQv9GLINGG0LXQvSDQsiDQvdCw0YHRgtGA0L7QudC60LDRhSDQv9C10YDQtdC+0YbQtdC90LrQuC4nKTtcbiAgICAgICAgY29uc3QgcHJldmlldyA9IGFjdGlvbiA9PT0gJ2FwcGx5JyA/IHJlcHJpY2VQcmV2aWV3cy5nZXQob3duZXIpIDogbnVsbDtcbiAgICAgICAgaWYgKGFjdGlvbiA9PT0gJ2FwcGx5JyAmJiAobWVzc2FnZS5jb25maXJtZWQgIT09IHRydWUgfHwgIXByZXZpZXcgfHwgbWVzc2FnZS5pZCAhPT0gcHJldmlldy5pZCB8fCBwcmV2aWV3LmV4cGlyZXMgPCBEYXRlLm5vdygpXG4gICAgICAgICAgICB8fCAhcmVwcmljZVNhbWVBY2NvdW50KHByZXZpZXcuY3JlZGVudGlhbCwgY3JlZGVudGlhbCkgfHwgcHJldmlldy5jcmVkZW50aWFsLnRva2VuICE9PSBjcmVkZW50aWFsLnRva2VuXG4gICAgICAgICAgICB8fCBwcmV2aWV3LnJldmlzaW9uICE9PSByZXZpc2lvbiB8fCBwcmV2aWV3LnNvdXJjZVVybCAhPT0gc2VuZGVyLnVybFxuICAgICAgICAgICAgfHwgcmVwcmljZUpvdXJuYWxKc29uKHByZXZpZXcucnVsZXMpICE9PSByZXByaWNlSm91cm5hbEpzb24ocnVsZXNSZWNvcmQucnVsZXMpKSkge1xuICAgICAgICAgICAgcmV0dXJuIHJlZnVzZSgn0J/RgNC10LTQv9GA0L7RgdC80L7RgtGAINGD0YHRgtCw0YDQtdC7INC40LvQuCDQvdC1INC/0L7QtNGC0LLQtdGA0LbQtNGR0L0uINCX0LDQs9GA0YPQt9C40YLQtSDQtdCz0L4g0YHQvdC+0LLQsC4nKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBjb25maWcgPSBhY3Rpb24gPT09ICdyZWNvdmVyJyA/IHJlcHJpY2VSZWNvdmVyeUNvbmZpZyhzYXZlZCkgOiB7IC4uLnJ1bGVzUmVjb3JkLnJ1bGVzLCBvcmRlcklkOiBvcmRlcklkIHx8IHByZXZpZXcub3JkZXJJZCB9O1xuICAgICAgICBjb25zdCByZWFkID0gcGF0aCA9PiByZXF1ZXN0KCdHRVQnLCBwYXRoKTtcbiAgICAgICAgcnVuSWQgPSBhY3Rpb24gPT09ICdyZWNvdmVyJyA/IHNhdmVkLnJ1biA6IGNyeXB0by5yYW5kb21VVUlEKCk7XG4gICAgICAgIGxldCBkdXJhYmxlSW50ZW50ID0gbnVsbDtcbiAgICAgICAgY29uc3QgcGVyc2lzdCA9IGFzeW5jIGpvdXJuYWwgPT4ge1xuICAgICAgICAgICAgY29uc3QgZXhwZWN0ZWQgPSB7IG9yaWdpbjogY3JlZGVudGlhbC5vcmlnaW4sIHNjb3BlOiBjcmVkZW50aWFsLnNjb3BlLCBjb25maWcsIHJ1bjogcnVuSWQsIGpvdXJuYWwgfTtcbiAgICAgICAgICAgIGNvbnN0IGVuY29kZWQgPSByZXByaWNlSm91cm5hbEpzb24oZXhwZWN0ZWQpO1xuICAgICAgICAgICAgaWYgKGVuY29kZWQubGVuZ3RoID4gMTAyNCAqIDEwMjQpIHRocm93IEVycm9yKCfQltGD0YDQvdCw0Lsg0YHQu9C40YjQutC+0Lwg0LHQvtC70YzRiNC+0LknKTtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldCh7IFtNRU1DSEFUX1JFUFJJQ0VfSk9VUk5BTF06IEpTT04ucGFyc2UoZW5jb2RlZCkgfSk7XG4gICAgICAgICAgICBjb25zdCBjb21taXR0ZWQgPSAoYXdhaXQgY2hyb21lLnN0b3JhZ2UubG9jYWwuZ2V0KE1FTUNIQVRfUkVQUklDRV9KT1VSTkFMKSlbTUVNQ0hBVF9SRVBSSUNFX0pPVVJOQUxdO1xuICAgICAgICAgICAgaWYgKHJlcHJpY2VKb3VybmFsSnNvbihjb21taXR0ZWQpICE9PSBlbmNvZGVkKSB0aHJvdyBFcnJvcign0JbRg9GA0L3QsNC7INC90LUg0L/QvtC00YLQstC10YDQttC00ZHQvScpO1xuICAgICAgICAgICAgZHVyYWJsZUludGVudCA9IGpvdXJuYWwuaW50ZW50ID8geyBwYXRoOiBqb3VybmFsLmludGVudC5wYXRoLCB2YWx1ZTogam91cm5hbC5pbnRlbnQubmV3IH0gOiBudWxsO1xuICAgICAgICAgICAgcmV0dXJuIGNvbW1pdHRlZC5qb3VybmFsO1xuICAgICAgICB9O1xuICAgICAgICBjb25zdCBzZXJ2aWNlID0gY3JlYXRlTWVtY2hhdFJlcHJpY2VTZXJ2aWNlKGNvbmZpZyk7XG4gICAgICAgIGlmIChhY3Rpb24gPT09ICdwcmV2aWV3Jykge1xuICAgICAgICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IHNlcnZpY2UucGxhbihyZWFkKTtcbiAgICAgICAgICAgIGlmIChkYXRhLmVudHJpZXMubGVuZ3RoICsgZGF0YS5za2lwcGVkLmxlbmd0aCA+IDUwMCkgcmV0dXJuIHJlZnVzZSgn0JIg0LfQsNC60LDQt9C1INCx0L7Qu9GM0YjQtSA1MDAg0LrQsNGA0YLQvtGH0LXQui4g0J/QtdGA0LXQvtGG0LXQvdC60LAg0L3QtSDQt9Cw0L/Rg9GJ0LXQvdCwLicpO1xuICAgICAgICAgICAgaWYgKCFhd2FpdCBpc0N1cnJlbnQoKSB8fCByZXByaWNlQnVzeSkgcmV0dXJuIHJlZnVzZSgn0J/Qu9Cw0L0g0YPRgdGC0LDRgNC10LsuINCe0LHQvdC+0LLQuNGC0LUg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGALicpO1xuICAgICAgICAgICAgY29uc3QgaWQgPSBjcnlwdG8ucmFuZG9tVVVJRCgpO1xuICAgICAgICAgICAgaWYgKCFyZXByaWNlUmVtZW1iZXIocmVwcmljZVByZXZpZXdzLCBvd25lciwgeyBpZCwgZGF0YSwgY3JlZGVudGlhbCwgb3JkZXJJZCwgcmV2aXNpb24sIHJ1bGVzOiBydWxlc1JlY29yZC5ydWxlcywgc291cmNlVXJsOiBzZW5kZXIudXJsIH0pKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHJlZnVzZSgn0KHQu9C40YjQutC+0Lwg0LzQvdC+0LPQviDQsNC60YLQuNCy0L3Ri9GFINC/0YDQtdC00L/RgNC+0YHQvNC+0YLRgNC+0LIuINCf0L7QstGC0L7RgNC40YLQtSDRh9C10YDQtdC3INC90LXRgdC60L7Qu9GM0LrQviDQvNC40L3Rg9GCLicpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIGlkLCBvcmRlck5hbWU6IGRhdGEub3JkZXJOYW1lLCBiYXNlTmFtZTogY29uZmlnLmJhc2VUeXBlTmFtZSwgdGFyZ2V0TmFtZTogY29uZmlnLnRhcmdldFR5cGVOYW1lLFxuICAgICAgICAgICAgICAgIGVudHJpZXM6IGRhdGEuZW50cmllcy5tYXAoKHsgaWQsIG5hbWUsIGJhc2UsIG9sZCwgbmV3OiBuZXh0IH0pID0+ICh7IGlkLCBuYW1lLCBiYXNlLCBvbGQsIG5leHQgfSkpLCBza2lwcGVkOiBkYXRhLnNraXBwZWQgfTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIWF3YWl0IGlzQ3VycmVudCgpKSByZXR1cm4gcmVmdXNlKCfQlNC+0LrRg9C80LXQvdGCINC40LvQuCDQvdCw0YHRgtGA0L7QudC60Lgg0LjQt9C80LXQvdC40LvQuNGB0YwuINCf0L7QstGC0L7RgNC40YLQtSDQv9GA0L7QstC10YDQutGDLicsIHVuZmluaXNoZWQpO1xuICAgICAgICBpZiAoYWN0aW9uID09PSAncmVjb3ZlcicpIHtcbiAgICAgICAgICAgIGNvbnN0IG91dGNvbWUgPSBhd2FpdCBzZXJ2aWNlLnJlY29uY2lsZShzYXZlZC5qb3VybmFsLCB7IHJlYWQsIHBlcnNpc3QgfSk7XG4gICAgICAgICAgICBjb25zdCBsYXRlc3QgPSBhd2FpdCByZXByaWNlTG9hZEpvdXJuYWwoKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzdGF0dXM6IGxhdGVzdD8uam91cm5hbC5zdGF0dXMgfHwgb3V0Y29tZT8uc3RhdHVzLCB2ZXJpZmllZDogbGF0ZXN0Py5qb3VybmFsLnZlcmlmaWVkIHx8IDAsXG4gICAgICAgICAgICAgICAgcmVjb3Zlcnk6IHJlcHJpY2VVbmZpbmlzaGVkKGxhdGVzdCkgfTtcbiAgICAgICAgfVxuICAgICAgICByZXByaWNlUHJldmlld3MuZGVsZXRlKG93bmVyKTtcbiAgICAgICAgY29uc3QgY2hhbmdlcyA9IG5ldyBNYXAocHJldmlldy5kYXRhLmVudHJpZXMuZmlsdGVyKGVudHJ5ID0+IGVudHJ5Lm5ldyAhPT0gZW50cnkub2xkKVxuICAgICAgICAgICAgLm1hcChlbnRyeSA9PiBbJy9lbnRpdHkvcHJvZHVjdC8nICsgZW50cnkuaWQsIGVudHJ5Lm5ld10pKTtcbiAgICAgICAgaWYgKCFjaGFuZ2VzLnNpemUpIHJldHVybiByZWZ1c2UoJ9CSINC/0YDQtdC00L/RgNC+0YHQvNC+0YLRgNC1INC90LXRgiDQuNC30LzQtdC90LXQvdC40LkuJyk7XG4gICAgICAgIGNvbnN0IHdyaXRlID0gKHBhdGgsIGJvZHkpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGxpbmUgPSBib2R5Py5zYWxlUHJpY2VzPy5bMF07XG4gICAgICAgICAgICBpZiAoIS9eXFwvZW50aXR5XFwvcHJvZHVjdFxcL1thLWYwLTktXXszNn0kL2kudGVzdChwYXRoKSB8fCAhY2hhbmdlcy5oYXMocGF0aClcbiAgICAgICAgICAgICAgICB8fCBkdXJhYmxlSW50ZW50Py5wYXRoICE9PSBwYXRoIHx8IGR1cmFibGVJbnRlbnQudmFsdWUgIT09IGxpbmU/LnZhbHVlXG4gICAgICAgICAgICAgICAgfHwgT2JqZWN0LmtleXMoYm9keSB8fCB7fSkubGVuZ3RoICE9PSAxIHx8ICFBcnJheS5pc0FycmF5KGJvZHkuc2FsZVByaWNlcykgfHwgYm9keS5zYWxlUHJpY2VzLmxlbmd0aCAhPT0gMVxuICAgICAgICAgICAgICAgIHx8IE9iamVjdC5rZXlzKGxpbmUgfHwge30pLmxlbmd0aCAhPT0gMyB8fCBsaW5lLnZhbHVlICE9PSBjaGFuZ2VzLmdldChwYXRoKVxuICAgICAgICAgICAgICAgIHx8ICFOdW1iZXIuaXNTYWZlSW50ZWdlcihsaW5lLnZhbHVlKSB8fCBsaW5lLnZhbHVlIDw9IDBcbiAgICAgICAgICAgICAgICB8fCBsaW5lLnByaWNlVHlwZT8ubWV0YT8uaHJlZiAhPT0gJ2h0dHBzOi8vYXBpLm1veXNrbGFkLnJ1L2FwaS9yZW1hcC8xLjIvY29udGV4dC9jb21wYW55c2V0dGluZ3MvcHJpY2V0eXBlLycgKyBjb25maWcudGFyZ2V0VHlwZUlkXG4gICAgICAgICAgICAgICAgfHwgIS9eaHR0cHM6XFwvXFwvYXBpXFwubW95c2tsYWRcXC5ydVxcL2FwaVxcL3JlbWFwXFwvMVxcLjJcXC9lbnRpdHlcXC9jdXJyZW5jeVxcL1thLWYwLTktXXszNn0kL2kudGVzdChsaW5lLmN1cnJlbmN5Py5tZXRhPy5ocmVmKSkgdGhyb3cgRXJyb3IoJ9Cd0LXQtNC+0L/Rg9GB0YLQuNC80LDRjyDQt9Cw0L/QuNGB0Ywg0YbQtdC90L3QuNC60LAnKTtcbiAgICAgICAgICAgIGNoYW5nZXMuZGVsZXRlKHBhdGgpOyAvLyBObyBzZWNvbmQgUFVUIGV2ZW4gaWYgaXRzIGZpcnN0IHJlc3BvbnNlIGlzIGFtYmlndW91cy5cbiAgICAgICAgICAgIGR1cmFibGVJbnRlbnQgPSBudWxsO1xuICAgICAgICAgICAgcmV0dXJuIHJlcXVlc3QoJ1BVVCcsIHBhdGgsIGJvZHkpO1xuICAgICAgICB9O1xuICAgICAgICBlbnRlcmVkU2VydmljZSA9IHRydWU7XG4gICAgICAgIGNvbnN0IGpvdXJuYWwgPSBhd2FpdCBzZXJ2aWNlLmFwcGx5KHByZXZpZXcuZGF0YSwgeyByZWFkLCB3cml0ZSwgcGVyc2lzdCB9KTtcbiAgICAgICAgY29uc3Qgc3RvcmVkID0gYXdhaXQgcmVwcmljZUxvYWRKb3VybmFsKCk7XG4gICAgICAgIGNvbnN0IHJlY292ZXJ5ID0gcmVwcmljZVVuZmluaXNoZWQoc3RvcmVkKTtcbiAgICAgICAgY29uc3QgdmVyaWZpZWQgPSBqb3VybmFsLnZlcmlmaWVkO1xuICAgICAgICBjb25zdCBlcnJvciA9IHJlY292ZXJ5ID8gJ9CX0LDQv9GD0YHQuiDQvdC1INC30LDQstC10YDRiNGR0L0uINCf0YDQvtCy0LXRgNGM0YLQtSDQvdC10LfQsNCy0LXRgNGI0ZHQvdC90YPRjiDQt9Cw0L/QuNGB0Ywg0LIg0JzQvtC50KHQutC70LDQtC4nXG4gICAgICAgICAgICA6IGpvdXJuYWwuZXJyb3IgPT09ICdzdGFsZS1wcmV2aWV3JyA/ICfQn9C70LDQvSDQuNC30LzQtdC90LjQu9GB0Y8uINCX0LDQs9GA0YPQt9C40YLQtSDQvdC+0LLRi9C5INC/0YDQtdC00L/RgNC+0YHQvNC+0YLRgC4nXG4gICAgICAgICAgICAgICAgOiB2ZXJpZmllZCA/IGDQn9C10YDQtdC+0YbQtdC90LrQsCDQvtGB0YLQsNC90L7QstC70LXQvdCwLiDQodCy0LXRgNC10L3QviDQtNC+INC+0YHRgtCw0L3QvtCy0LrQuDogJHt2ZXJpZmllZH0uINCX0LDQs9GA0YPQt9C40YLQtSDRgdCy0LXQttC40Lkg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGALmBcbiAgICAgICAgICAgICAgICAgICAgOiAn0J/QtdGA0LXQvtGG0LXQvdC60LAg0L3QtSDQt9Cw0LLQtdGA0YjQtdC90LAuINCf0YDQvtCy0LXRgNGM0YLQtSDQtNCw0L3QvdGL0LUg0Lgg0LTQvtGB0YLRg9C/INCc0L7QudCh0LrQu9Cw0LQuJztcbiAgICAgICAgcmV0dXJuIHsgb2s6IGpvdXJuYWwuc3RhdHVzID09PSAndmVyaWZpZWQnLCBzdGF0dXM6IGpvdXJuYWwuc3RhdHVzLCB2ZXJpZmllZDogam91cm5hbC52ZXJpZmllZCxcbiAgICAgICAgICAgIGNoZWNrZWQ6IGpvdXJuYWwuY2hlY2tlZCwgY2hhbmdlZDogam91cm5hbC5jaGFuZ2VkLCByZWNvdmVyeSxcbiAgICAgICAgICAgIC4uLihqb3VybmFsLnN0YXR1cyA9PT0gJ3ZlcmlmaWVkJyA/IHt9IDogeyBlcnJvciB9KSB9O1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICAgIGlmIChzZXR0aW5ncykgcmV0dXJuIHJlZnVzZShOdW1iZXIuaXNJbnRlZ2VyKGVycm9yPy5zdGF0dXMpID8gJ9Cc0L7QudCh0LrQu9Cw0LQ6IEhUVFAgJyArIGVycm9yLnN0YXR1cyArICcuINCf0YDQvtCy0LXRgNGM0YLQtSDQtNC+0YHRgtGD0L8gQmVhcmVyLidcbiAgICAgICAgICAgIDogJ9Cd0LUg0YPQtNCw0LvQvtGB0Ywg0LfQsNCz0YDRg9C30LjRgtGMINC40LvQuCDRgdC+0YXRgNCw0L3QuNGC0Ywg0L/RgNCw0LLQuNC70LAuINCf0YDQvtCy0LXRgNGM0YLQtSDQtNC+0YHRgtGD0L8gQmVhcmVyINC4INC+0YLQutGA0L7QudGC0LUg0L3QsNGB0YLRgNC+0LnQutC4INC30LDQvdC+0LLQvi4nKTtcbiAgICAgICAgY29uc3Qgc2F2ZWQgPSBhd2FpdCByZXByaWNlTG9hZEpvdXJuYWwoKS5jYXRjaCgoKSA9PiBudWxsKTtcbiAgICAgICAgY29uc3QgdW5yZXNvbHZlZCA9IHJlcHJpY2VVbmZpbmlzaGVkKHNhdmVkKTtcbiAgICAgICAgY29uc3QgcGFydGlhbCA9IGVudGVyZWRTZXJ2aWNlICYmIHNhdmVkPy5ydW4gPT09IHJ1bklkICYmIHNhdmVkLmpvdXJuYWwudmVyaWZpZWQgPiAwO1xuICAgICAgICBjb25zdCBzdGF0dXMgPSBlcnJvcj8uc3RhdHVzO1xuICAgICAgICByZXR1cm4geyAuLi5yZWZ1c2UodW5yZXNvbHZlZCA/ICfQl9Cw0L/Rg9GB0Log0L3QtSDQt9Cw0LLQtdGA0YjRkdC9LiDQn9C10YDQtdC0INC/0L7QstGC0L7RgNC+0Lwg0L/RgNC+0LLQtdGA0YzRgtC1INC20YPRgNC90LDQuzog0YfQsNGB0YLRjCDRhtC10L0g0LzQvtCz0LvQsCDQuNC30LzQtdC90LjRgtGM0YHRjy4nXG4gICAgICAgICAgICA6IHBhcnRpYWwgPyAn0J/QtdGA0LXQvtGG0LXQvdC60LAg0LLRi9C/0L7Qu9C90LXQvdCwINGH0LDRgdGC0LjRh9C90L4uINCX0LDQs9GA0YPQt9C40YLQtSDRgdCy0LXQttC40Lkg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGALidcbiAgICAgICAgICAgICAgICA6IGVycm9yPy5jb2RlID09PSAncHJpY2V0eXBlLWNvbnRleHQnID8gJ9Ci0LjQvyDRhtC10L3RiyDQuNC30LzQtdC90LjQu9GB0Y8uINCe0YLQutGA0L7QudGC0LUg0Lgg0YHQvtGF0YDQsNC90LjRgtC1INC90LDRgdGC0YDQvtC50LrQuCDQv9C10YDQtdC+0YbQtdC90LrQuCDQt9Cw0L3QvtCy0L4uJ1xuICAgICAgICAgICAgICAgIDogTnVtYmVyLmlzSW50ZWdlcihzdGF0dXMpID8gJ9Cc0L7QudCh0LrQu9Cw0LQ6IEhUVFAgJyArIHN0YXR1cyArICcuINCf0YDQvtCy0LXRgNGM0YLQtSDQtNC+0YHRgtGD0L8g0Lgg0L/Qu9Cw0L0uJ1xuICAgICAgICAgICAgICAgIDogZW50ZXJlZFNlcnZpY2UgPyAn0J/Qu9Cw0L0g0YPRgdGC0LDRgNC10Lsg0LjQu9C4INC90LUg0L/QvtC00YLQstC10YDQttC00ZHQvS4g0JfQsNCz0YDRg9C30LjRgtC1INC90L7QstGL0Lkg0L/RgNC10LTQv9GA0L7RgdC80L7RgtGALidcbiAgICAgICAgICAgICAgICAgICAgOiAn0J3QtSDRg9C00LDQu9C+0YHRjCDQv9GA0L7QstC10YDQuNGC0Ywg0LfQsNC60LDQtywgQmVhcmVyINC40LvQuCDQttGD0YDQvdCw0Lsg0L/QtdGA0LXQvtGG0LXQvdC60LguJywgdW5yZXNvbHZlZCB8fCBlbnRlcmVkU2VydmljZSksXG4gICAgICAgICAgICAuLi4odW5yZXNvbHZlZCB8fCBwYXJ0aWFsID8geyB2ZXJpZmllZDogc2F2ZWQ/LmpvdXJuYWw/LnZlcmlmaWVkIHx8IDAgfSA6IHt9KSB9O1xuICAgIH0gZmluYWxseSB7XG4gICAgICAgIHJlcHJpY2VQZW5kaW5nLmRlbGV0ZShvd25lcik7XG4gICAgICAgIGlmIChjaGFuZ2VzU3RhdGUpIHJlcHJpY2VCdXN5ID0gZmFsc2U7XG4gICAgfVxufVxuIiwiJ3VzZSBzdHJpY3QnO1xuXG4vLyBUaGUgcGFuZWwgaXMgYSB2ZXJpZmllZCBTSURFX1BBTkVMIGRvY3VtZW50OyBpdCBoYXMgbm8gdGFiIGFuZCBubyBzdWJmcmFtZS5cbmZ1bmN0aW9uIGRlYnVnUGFuZWxTZW5kZXIoc2VuZGVyKSB7XG4gICAgcmV0dXJuIHNlbmRlcj8uaWQgPT09IGNocm9tZS5ydW50aW1lLmlkICYmICFzZW5kZXIudGFiXG4gICAgICAgICYmIChzZW5kZXIuZnJhbWVJZCA9PT0gdW5kZWZpbmVkIHx8IHNlbmRlci5mcmFtZUlkID09PSAwKVxuICAgICAgICAmJiBuYXRpdmVEb2N1bWVudFVybChzZW5kZXIudXJsLCAncGFuZWwnLCAnc2lkZWJhcicpO1xufVxuZnVuY3Rpb24gZGVidWdXb3JsZEZvcihzZW5kZXIsIHBhbmVsKSB7XG4gICAgaWYgKHBhbmVsKSByZXR1cm4gJ3BhbmVsJztcbiAgICBpZiAodHJ1c3RlZENvbnRlbnRTZW5kZXIoc2VuZGVyKSkgcmV0dXJuICdjb250ZW50JztcbiAgICBpZiAodHJ1c3RlZE5hdGl2ZVJ1bnRpbWVTZW5kZXIoc2VuZGVyKSkgcmV0dXJuICdydW50aW1lJztcbiAgICByZXR1cm4gJ3dvcmtlcic7XG59XG5hc3luYyBmdW5jdGlvbiBkZWJ1Z01lc3NhZ2UobWVzc2FnZSwgc2VuZGVyLCBwYW5lbCkge1xuICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0OmRlYnVnLWZsYWcnKSB7XG4gICAgICAgIGlmICh0eXBlb2YgbWVzc2FnZS5lbmFibGVkICE9PSAnYm9vbGVhbicpIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICfQndC10LTQvtC/0YPRgdGC0LjQvNGL0Lkg0LbRg9GA0L3QsNC7INGA0LDRgdGI0LjRgNC10L3QuNGPJyB9O1xuICAgICAgICAvLyBtZW1jaGF0RGVidWdTZXRFbmFibGVkIHJldHVybnMgd2hldGhlciB0aGUgd3JpdGUgdmVyaWZpZWQsIG5vdCB0aGUgdmFsdWUuXG4gICAgICAgIC8vIFJlYWQgdGhlIHBlcnNpc3RlZCBmbGFnIGJhY2sgc28gdHVybmluZyB0aGUgbG9nIE9GRiBpcyBhbHNvIGNvbmZpcm1lZC5cbiAgICAgICAgY29uc3QgdmVyaWZpZWQgPSBhd2FpdCBtZW1jaGF0RGVidWdTZXRFbmFibGVkKG1lc3NhZ2UuZW5hYmxlZCk7XG4gICAgICAgIGNvbnN0IGVuYWJsZWQgPSBhd2FpdCBtZW1jaGF0RGVidWdFbmFibGVkKCk7XG4gICAgICAgIHJldHVybiB2ZXJpZmllZCAmJiBlbmFibGVkID09PSBtZXNzYWdlLmVuYWJsZWRcbiAgICAgICAgICAgID8geyBvazogdHJ1ZSwgZW5hYmxlZCB9XG4gICAgICAgICAgICA6IHsgb2s6IGZhbHNlLCBlcnJvcjogJ9Ck0LvQsNCzINC20YPRgNC90LDQu9CwINC90LUg0L/QvtC00YLQstC10YDQttC00ZHQvScgfTtcbiAgICB9XG4gICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6ZGVidWctcmVhZCcpIHtcbiAgICAgICAgaWYgKG1lc3NhZ2UubGltaXQgIT09IHVuZGVmaW5lZCAmJiAoIU51bWJlci5pc0ludGVnZXIobWVzc2FnZS5saW1pdCkgfHwgbWVzc2FnZS5saW1pdCA8IDFcbiAgICAgICAgICAgIHx8IG1lc3NhZ2UubGltaXQgPiBNRU1DSEFUX0RFQlVHX0xPR19MSU1JVCkpIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICfQndC10LTQvtC/0YPRgdGC0LjQvNGL0Lkg0LbRg9GA0L3QsNC7INGA0LDRgdGI0LjRgNC10L3QuNGPJyB9O1xuICAgICAgICByZXR1cm4gbWVtY2hhdERlYnVnUmVhZCh7IGxpbWl0OiBtZXNzYWdlLmxpbWl0IH0pO1xuICAgIH1cbiAgICBpZiAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDpkZWJ1Zy1jbGVhcicpIHJldHVybiBtZW1jaGF0RGVidWdDbGVhcigpO1xuICAgIC8vIFRoZSB3b3JsZCBpcyBkZXJpdmVkIGZyb20gdGhlIGF1dGhlbnRpY2F0ZWQgc2VuZGVyLCBuZXZlciB0cnVzdGVkIGZyb20gdGhlXG4gICAgLy8gcGF5bG9hZDogYSBjb250ZW50IHdvcmxkIGNhbm5vdCBjbGFpbSB0byBiZSB0aGUgcGFuZWwgb3IgdGhlIHdvcmtlci5cbiAgICBpZiAoIU1FTUNIQVRfREVCVUdfTEVWRUxTLmluY2x1ZGVzKG1lc3NhZ2UubGV2ZWwpXG4gICAgICAgIHx8IHR5cGVvZiBtZXNzYWdlLnNjb3BlICE9PSAnc3RyaW5nJyB8fCAhL15bYS16MC05Oi1dezEsNjR9JC8udGVzdChtZXNzYWdlLnNjb3BlKVxuICAgICAgICB8fCB0eXBlb2YgbWVzc2FnZS5ldmVudCAhPT0gJ3N0cmluZycgfHwgbWVzc2FnZS5ldmVudC5sZW5ndGggPCAxIHx8IG1lc3NhZ2UuZXZlbnQubGVuZ3RoID4gMjAwXG4gICAgICAgIHx8IChtZXNzYWdlLndvcmxkICE9PSB1bmRlZmluZWQgJiYgIU1FTUNIQVRfREVCVUdfV09STERTLmluY2x1ZGVzKG1lc3NhZ2Uud29ybGQpKSkge1xuICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn0J3QtdC00L7Qv9GD0YHRgtC40LzRi9C5INC20YPRgNC90LDQuyDRgNCw0YHRiNC40YDQtdC90LjRjycgfTtcbiAgICB9XG4gICAgYXdhaXQgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6IG1lc3NhZ2UubGV2ZWwsIHNjb3BlOiBtZXNzYWdlLnNjb3BlLCBldmVudDogbWVzc2FnZS5ldmVudCwgZGV0YWlsOiBtZXNzYWdlLmRldGFpbCB9LFxuICAgICAgICBkZWJ1Z1dvcmxkRm9yKHNlbmRlciwgcGFuZWwpKTtcbiAgICByZXR1cm4geyBvazogdHJ1ZSB9O1xufVxuXG4vLyBXZWJzaXRlIGluamVjdG9ycyBoeWRyYXRlIHNldHRpbmdzIGFuZCBBUEktcHJvZHVjZWQgZGF0YSBvdmVyIHNlcGFyYXRlXG4vLyBjaGFubmVscy4gQSBzZXR0aW5nIG1heSBvbmx5IGJlIGh5ZHJhdGVkIHRocm91Z2ggdGhlIHNldHRpbmdzIGNoYW5uZWwuXG5jaHJvbWUucnVudGltZS5vbkNvbm5lY3QuYWRkTGlzdGVuZXIocG9ydCA9PiB7XG4gICAgaWYgKHBvcnQubmFtZSAhPT0gJ21lbWNoYXQtc2V0dGluZ3Mtc3Vic2NyaWJlJykgcmV0dXJuO1xuICAgIGlmICghdHJ1c3RlZENvbnRlbnRTZW5kZXIocG9ydC5zZW5kZXIpKSB7IHBvcnQuZGlzY29ubmVjdCgpOyByZXR1cm47IH1cbiAgICBjb25zdCB0YWJJZCA9IHBvcnQuc2VuZGVyLnRhYi5pZDtcbiAgICBsZXQgY2xvc2VkID0gZmFsc2U7XG4gICAgY29uc3QgdW5yZWdpc3RlciA9ICgpID0+IHtcbiAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBwcml2YXRlU3RvcmFnZVN1YnNjcmliZXJzLmdldCh0YWJJZCk7XG4gICAgICAgIGlmIChleGlzdGluZz8uc2VuZGVyID09PSBwb3J0LnNlbmRlcikgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycy5kZWxldGUodGFiSWQpO1xuICAgIH07XG4gICAgcG9ydC5vbkRpc2Nvbm5lY3QuYWRkTGlzdGVuZXIoKCkgPT4geyBjbG9zZWQgPSB0cnVlOyB1bnJlZ2lzdGVyKCk7IH0pO1xuICAgIHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlKHBvcnQuc2VuZGVyKS50aGVuKHNuYXBzaG90ID0+IHtcbiAgICAgICAgaWYgKGNsb3NlZCkgeyB1bnJlZ2lzdGVyKCk7IHJldHVybjsgfVxuICAgICAgICB0cnkgeyBwb3J0LnBvc3RNZXNzYWdlKHNuYXBzaG90KTsgfSBjYXRjaCB7IHBvcnQuZGlzY29ubmVjdCgpOyB9XG4gICAgfSwgKCkgPT4geyB0cnkgeyBwb3J0LmRpc2Nvbm5lY3QoKTsgfSBjYXRjaCB7IC8qIEFscmVhZHkgZGlzY29ubmVjdGVkLiAqLyB9IH0pO1xufSk7XG5jaHJvbWUucnVudGltZS5vbkNvbm5lY3QuYWRkTGlzdGVuZXIocG9ydCA9PiB7XG4gICAgaWYgKHBvcnQubmFtZSAhPT0gJ21lbWNoYXQtYXBpLXN1YnNjcmliZScpIHJldHVybjtcbiAgICBpZiAoIXRydXN0ZWRDb250ZW50U2VuZGVyKHBvcnQuc2VuZGVyKSkgeyBwb3J0LmRpc2Nvbm5lY3QoKTsgcmV0dXJuOyB9XG4gICAgY29uc3Qga2V5ID0gcG9ydC5zZW5kZXIudGFiLmlkICsgJzphcGknO1xuICAgIGxldCBjbG9zZWQgPSBmYWxzZTtcbiAgICBjb25zdCB1bnJlZ2lzdGVyID0gKCkgPT4ge1xuICAgICAgICBjb25zdCBleGlzdGluZyA9IHByaXZhdGVTdG9yYWdlU3Vic2NyaWJlcnMuZ2V0KGtleSk7XG4gICAgICAgIGlmIChleGlzdGluZz8uc2VuZGVyID09PSBwb3J0LnNlbmRlcikgcHJpdmF0ZVN0b3JhZ2VTdWJzY3JpYmVycy5kZWxldGUoa2V5KTtcbiAgICB9O1xuICAgIHBvcnQub25EaXNjb25uZWN0LmFkZExpc3RlbmVyKCgpID0+IHsgY2xvc2VkID0gdHJ1ZTsgdW5yZWdpc3RlcigpOyB9KTtcbiAgICBwcml2YXRlU3RvcmFnZVN1YnNjcmliZUFwaShwb3J0LnNlbmRlcikudGhlbihzbmFwc2hvdCA9PiB7XG4gICAgICAgIGlmIChjbG9zZWQpIHsgdW5yZWdpc3RlcigpOyByZXR1cm47IH1cbiAgICAgICAgdHJ5IHsgcG9ydC5wb3N0TWVzc2FnZShzbmFwc2hvdCk7IH0gY2F0Y2ggeyBwb3J0LmRpc2Nvbm5lY3QoKTsgfVxuICAgIH0sICgpID0+IHsgdHJ5IHsgcG9ydC5kaXNjb25uZWN0KCk7IH0gY2F0Y2ggeyAvKiBBbHJlYWR5IGRpc2Nvbm5lY3RlZC4gKi8gfSB9KTtcbn0pO1xuZnVuY3Rpb24gZXh0ZW5zaW9uSGFuZGxlTWVzc2FnZShtZXNzYWdlLCBzZW5kZXIsIHNlbmRSZXNwb25zZSkge1xuICAgIGlmIChtZXNzYWdlPy50eXBlID09PSAnbWVtY2hhdDpjaGF0LWV2ZW50JykgcmV0dXJuIHNpZGViYXJIaXN0b3J5TWVzc2FnZShtZXNzYWdlLCBzZW5kZXIsIHNlbmRSZXNwb25zZSk7XG4gICAgaWYgKFsnbWVtY2hhdDpyZXByaWNlJywgJ21lbWNoYXQ6c2FsZXMtc2V0dGluZ3MtZ2V0JywgJ21lbWNoYXQ6c2FsZXMtc2V0dGluZ3Mtc2F2ZSddLmluY2x1ZGVzKG1lc3NhZ2U/LnR5cGUpKSB7XG4gICAgICAgIGlmICghKHRydXN0ZWRDb250ZW50U2VuZGVyKHNlbmRlcikgfHwgdHJ1c3RlZE5hdGl2ZVJ1bnRpbWVTZW5kZXIoc2VuZGVyKSkpIHtcbiAgICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICfQl9Cw0L/RgNC+0YEg0L/QtdGA0LXQvtGG0LXQvdC60Lgg0L7RgtC60LvQvtC90ZHQvS4nIH0pO1xuICAgICAgICAgICAgcmV0dXJuIGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG9wZXJhdGlvbiA9IG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6cmVwcmljZScgPyByZXByaWNlTWVzc2FnZShtZXNzYWdlLCBzZW5kZXIpIDogc2FsZXNTZXR0aW5nc01lc3NhZ2UobWVzc2FnZSwgc2VuZGVyKTtcbiAgICAgICAgb3BlcmF0aW9uLnRoZW4oc2VuZFJlc3BvbnNlLFxuICAgICAgICAgICAgKCkgPT4gc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ9Cf0LXRgNC10L7RhtC10L3QutCwINC90LXQtNC+0YHRgtGD0L/QvdCwLicsIHJlY292ZXJ5OiB0cnVlIH0pKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChbJ21lbWNoYXQ6ZGVidWctbG9nJywgJ21lbWNoYXQ6ZGVidWctcmVhZCcsICdtZW1jaGF0OmRlYnVnLWNsZWFyJywgJ21lbWNoYXQ6ZGVidWctZmxhZyddLmluY2x1ZGVzKG1lc3NhZ2U/LnR5cGUpKSB7XG4gICAgICAgIGNvbnN0IHBhbmVsID0gZGVidWdQYW5lbFNlbmRlcihzZW5kZXIpO1xuICAgICAgICAvLyBUaGUgdmVyYm9zZS1sb2cgc3dpdGNoIGxpdmVzIGluIHRoZSBzZXR0aW5ncyB3aW5kb3csIHdoaWNoIGlzIHJlbmRlcmVkIGJ5XG4gICAgICAgIC8vIG91ciBvd24gY29udGVudCBzY3JpcHQgKG9yIHRoZSBuYXRpdmUgcnVudGltZSksIG5vdCBieSB0aGUgcGFuZWwgZG9jdW1lbnQuXG4gICAgICAgIC8vIEEgcGFnZSBjYW5ub3QgZm9yZ2UgYW55IG9mIHRoZXNlIHNlbmRlcnM6IHNlbmRlci5pZCBtdXN0IGJlIG91ciBleHRlbnNpb24uXG4gICAgICAgIGNvbnN0IHRydXN0ZWQgPSBwYW5lbCB8fCB0cnVzdGVkQ29udGVudFNlbmRlcihzZW5kZXIpIHx8IHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcik7XG4gICAgICAgIGlmICghdHJ1c3RlZCkge1xuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ9CX0LDQv9GA0L7RgSDRgNCw0YHRiNC40YDQtdC90LjRjyDQvtGC0LrQu9C+0L3RkdC9JyB9KTtcbiAgICAgICAgICAgIHJldHVybiBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgICBkZWJ1Z01lc3NhZ2UobWVzc2FnZSwgc2VuZGVyLCBwYW5lbCkudGhlbihzZW5kUmVzcG9uc2UsXG4gICAgICAgICAgICAoKSA9PiBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiAn0JbRg9GA0L3QsNC7INGA0LDRgdGI0LjRgNC10L3QuNGPINC90LXQtNC+0YHRgtGD0L/QtdC9JyB9KSk7XG4gICAgICAgIHJldHVybiB0cnVlO1xuICAgIH1cbiAgICBpZiAoWydtZW1jaGF0Om5hdGl2ZS1kcmFmdC1yZWFkJywgJ21lbWNoYXQ6bmF0aXZlLWRyYWZ0LXdyaXRlJ10uaW5jbHVkZXMobWVzc2FnZT8udHlwZSkpIHtcbiAgICAgICAgaWYgKCF0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICfQl9Cw0L/RgNC+0YEg0YDQsNGB0YjQuNGA0LXQvdC40Y8g0L7RgtC60LvQvtC90ZHQvScgfSk7IHJldHVybiBmYWxzZTsgfVxuICAgICAgICBuYXRpdmVEcmFmdE1lc3NhZ2UobWVzc2FnZSwgc2VuZGVyKS50aGVuKHNlbmRSZXNwb25zZSwgKCkgPT4gc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ9Cn0LXRgNC90L7QstC40Log0L3QtSDQv9C+0LTRgtCy0LXRgNC20LTRkdC9LiDQndC1INC30LDQutGA0YvQstCw0LnRgtC1INC/0LDQvdC10LvRjC4nIH0pKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChtZXNzYWdlPy50eXBlID09PSAnbWVtY2hhdDpvcmRlcnMtdGVzdC1zb3VuZCcpIHtcbiAgICAgICAgaWYgKCEodHJ1c3RlZENvbnRlbnRTZW5kZXIoc2VuZGVyKSB8fCB0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSkgeyBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiAn0JfQsNC/0YDQvtGBINGA0LDRgdGI0LjRgNC10L3QuNGPINC+0YLQutC70L7QvdGR0L0nIH0pOyByZXR1cm4gZmFsc2U7IH1cbiAgICAgICAgb3JkZXJQbGF5QXVkaW8oKS50aGVuKCgpID0+IHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pLCAoKSA9PiBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiAn0JfQstGD0Log0YDQsNGB0YjQuNGA0LXQvdC40Y8g0L3QtdC00L7RgdGC0YPQv9C10L0nIH0pKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChbJ21lbWNoYXQ6c3RvcmFnZS1pbml0JywgJ21lbWNoYXQ6c3RvcmFnZS13cml0ZScsICdtZW1jaGF0OnN0b3JhZ2UtcmVzdG9yZScsICdtZW1jaGF0OnN0b3JhZ2UtcHJ1bmUnLCAnbWVtY2hhdDpzZXR0aW5ncy1zZXQnXS5pbmNsdWRlcyhtZXNzYWdlPy50eXBlKSkge1xuICAgICAgICBpZiAoISh0cnVzdGVkQ29udGVudFNlbmRlcihzZW5kZXIpIHx8IHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikpKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICfQl9Cw0L/RgNC+0YEg0YXRgNCw0L3QuNC70LjRidCwINC+0YLQutC70L7QvdGR0L0nIH0pOyByZXR1cm4gZmFsc2U7IH1cbiAgICAgICAgcHJpdmF0ZVN0b3JhZ2VNZXNzYWdlKG1lc3NhZ2UsIHNlbmRlcikudGhlbihzZW5kUmVzcG9uc2UsXG4gICAgICAgICAgICAoKSA9PiBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiAn0JTQsNC90L3Ri9C1INC90LUg0L/QvtC00YLQstC10YDQttC00LXQvdGLINGF0YDQsNC90LjQu9C40YnQtdC8LiDQndC1INC30LDQutGA0YvQstCw0LnRgtC1INC4INC90LUg0L/QtdGA0LXQt9Cw0LPRgNGD0LbQsNC50YLQtSDQstC60LvQsNC00LrRgy4nIH0pKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChbJ21lbWNoYXQ6b3JkZXJzLWNvbmZpZ3VyZScsICdtZW1jaGF0Om9yZGVycy1wb2xsJywgJ21lbWNoYXQ6b3JkZXJzLXN0b3AnXS5pbmNsdWRlcyhtZXNzYWdlPy50eXBlKSkge1xuICAgICAgICBpZiAoISh0cnVzdGVkQ29udGVudFNlbmRlcihzZW5kZXIpIHx8IHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikpKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICfQl9Cw0L/RgNC+0YEg0YDQsNGB0YjQuNGA0LXQvdC40Y8g0L7RgtC60LvQvtC90ZHQvScgfSk7IHJldHVybiBmYWxzZTsgfVxuICAgICAgICBjb25zdCB3b3JrID0gYXN5bmMgKCkgPT4ge1xuICAgICAgICAgICAgYXdhaXQgb3JkZXJSZWFkeTtcbiAgICAgICAgICAgIGlmICh0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpICYmIG1lc3NhZ2UudHlwZSAhPT0gJ21lbWNoYXQ6b3JkZXJzLXN0b3AnXG4gICAgICAgICAgICAgICAgJiYgIWF3YWl0IHByaXZhdGVTdG9yYWdlQ3JlZGVudGlhbEN1cnJlbnQoc2VuZGVyLCAnQmVhcmVyICcgKyBtZXNzYWdlLnRva2VuKSkgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ9Cj0YfRkdGC0L3Ri9C1INC00LDQvdC90YvQtSDQuNC30LzQtdC90LXQvdGLLiDQn9C+0LTRgtCy0LXRgNC00LjRgtC1INC60LvRjtGHLicgfTtcbiAgICAgICAgICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdtZW1jaGF0Om9yZGVycy1jb25maWd1cmUnKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgb3JkZXJNdXRhdGUoKCkgPT4gY29uZmlndXJlT3JkZXJzKG1lc3NhZ2UsIHNlbmRlcikpO1xuICAgICAgICAgICAgICAgIGNvbnN0IG5hdGl2ZSA9IG5hdGl2ZVJ1bnRpbWVJZGVudGl0aWVzLmdldChzZW5kZXIpO1xuICAgICAgICAgICAgICAgIGlmIChuYXRpdmUgJiYgcmVzdWx0Lm9rKSB7IG5hdGl2ZS5vcmRlclRva2VuID0gbWVzc2FnZS50b2tlbjsgbmF0aXZlLm9yZGVyUmV2aXNpb24gPSByZXN1bHQucmV2aXNpb247IH1cbiAgICAgICAgICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ21lbWNoYXQ6b3JkZXJzLXN0b3AnKSByZXR1cm4gb3JkZXJNdXRhdGUoYXN5bmMgKCkgPT4ge1xuICAgICAgICAgICAgICAgIGlmICghb3JkZXJDb25maWcgfHwgbWVzc2FnZS50b2tlbiAhPT0gb3JkZXJDb25maWcudG9rZW4pIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICdCZWFyZXIg0L3QtSDRgdC+0LLQv9Cw0LTQsNC10YIg0YEg0YTQvtC90L7QstGL0Lwg0L7Qv9GA0L7RgdC+0LwnIH07XG4gICAgICAgICAgICAgICAgb3JkZXJDb250cm9sbGVyPy5hYm9ydCgpO1xuICAgICAgICAgICAgICAgIG9yZGVyQ29uZmlnLnNldHRpbmdzLmVuYWJsZWQgPSBmYWxzZTtcbiAgICAgICAgICAgICAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IFtPUkRFUl9TRVNTSU9OX0tFWV06IHsgY29uZmlnOiBvcmRlckNvbmZpZywgcmV2aXNpb246ICsrb3JkZXJSZXZpc2lvbiwgc3Vic2NyaWJlcnM6IFsuLi5vcmRlclN1YnNjcmliZXJzXSB9IH0pO1xuICAgICAgICAgICAgICAgIGF3YWl0IG9yZGVyU2V0QWxhcm0oKTtcbiAgICAgICAgICAgICAgICByZXR1cm4gb3JkZXJQdWJsaWNDb25maWcoKTtcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgYXdhaXQgb3JkZXJDb25maWdDaGFpbjtcbiAgICAgICAgICAgIGlmICghb3JkZXJDb25maWcgfHwgbWVzc2FnZS50b2tlbiAhPT0gb3JkZXJDb25maWcudG9rZW4pIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICdCZWFyZXIg0L3QtSDRgdC+0LLQv9Cw0LTQsNC10YIg0YEg0YTQvtC90L7QstGL0Lwg0L7Qv9GA0L7RgdC+0LwnIH07XG4gICAgICAgICAgICByZXR1cm4gcG9sbE9yZGVycygpO1xuICAgICAgICB9O1xuICAgICAgICB3b3JrKCkudGhlbihzZW5kUmVzcG9uc2UsICgpID0+IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICfQndC1INGD0LTQsNC70L7RgdGMINC90LDRgdGC0YDQvtC40YLRjCDRhNC+0L3QvtCy0YvQuSDQvtC/0YDQvtGBJyB9KSk7XG4gICAgICAgIHJldHVybiB0cnVlO1xuICAgIH1cbiAgICBpZiAobWVzc2FnZT8udHlwZSA9PT0gJ21lbWNoYXQ6cGFuZWwtY3NyZicpIHtcbiAgICAgICAgaWYgKCEodHJ1c3RlZENvbnRlbnRTZW5kZXIoc2VuZGVyKSB8fCB0cnVzdGVkTmF0aXZlUnVudGltZVNlbmRlcihzZW5kZXIpKSB8fCAobWVzc2FnZS5mb3JjZSAhPT0gdW5kZWZpbmVkICYmIHR5cGVvZiBtZXNzYWdlLmZvcmNlICE9PSAnYm9vbGVhbicpKSB7XG4gICAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiAn0JfQsNC/0YDQvtGBINGA0LDRgdGI0LjRgNC10L3QuNGPINC+0YLQutC70L7QvdGR0L0nIH0pO1xuICAgICAgICAgICAgcmV0dXJuIGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIGdldFBhbmVsU2Vzc2lvbihtZXNzYWdlLmZvcmNlID09PSB0cnVlKS50aGVuKHNlbmRSZXNwb25zZSxcbiAgICAgICAgICAgICgpID0+IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICdQYW5lbDog0YTQvtC90L7QstCw0Y8g0YHQtdGB0YHQuNGPINC90LXQtNC+0YHRgtGD0L/QvdCwLicgfSkpO1xuICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICB9XG4gICAgaWYgKCFbJ21lbWNoYXQ6aHR0cCcsICdtZW1jaGF0OmFib3J0J10uaW5jbHVkZXMobWVzc2FnZT8udHlwZSkpIHJldHVybiBmYWxzZTtcbiAgICBpZiAoISh0cnVzdGVkQ29udGVudFNlbmRlcihzZW5kZXIpIHx8IHRydXN0ZWROYXRpdmVSdW50aW1lU2VuZGVyKHNlbmRlcikpIHx8IHR5cGVvZiBtZXNzYWdlLmlkICE9PSAnc3RyaW5nJyB8fCAhL15bYS16QS1aMC05LV17MSw4MH0kLy50ZXN0KG1lc3NhZ2UuaWQpKSB7XG4gICAgICAgIHNlbmRSZXNwb25zZSh7IGV2ZW50OiAnZXJyb3InLCBlcnJvcjogJ9CX0LDQv9GA0L7RgSDRgNCw0YHRiNC40YDQtdC90LjRjyDQvtGC0LrQu9C+0L3RkdC9JyB9KTtcbiAgICAgICAgcmV0dXJuIGZhbHNlO1xuICAgIH1cbiAgICBpZiAobWVzc2FnZS50eXBlID09PSAnbWVtY2hhdDphYm9ydCcpIHtcbiAgICAgICAgY29uc3QgZW50cnkgPSBwZW5kaW5nUmVxdWVzdHMuZ2V0KHJlcXVlc3RLZXkoc2VuZGVyLCBtZXNzYWdlLmlkKSk7XG4gICAgICAgIGlmIChlbnRyeSkgeyBlbnRyeS5ldmVudCA9ICdhYm9ydCc7IGVudHJ5LmNvbnRyb2xsZXIuYWJvcnQoKTsgfVxuICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgcmV0dXJuIGZhbHNlO1xuICAgIH1cbiAgICBwZXJmb3JtUmVxdWVzdChtZXNzYWdlLCBzZW5kZXIpLnRoZW4ocmVzdWx0ID0+IHtcbiAgICAgICAgaWYgKHJlc3VsdC5ldmVudCA9PT0gJ2xvYWQnICYmIFs0MDEsIDQwMywgNDE5XS5pbmNsdWRlcyhyZXN1bHQucmVzcG9uc2U/LnN0YXR1cylcbiAgICAgICAgICAgICYmIG5ldyBVUkwobWVzc2FnZS5yZXF1ZXN0LnVybCkub3JpZ2luID09PSAnaHR0cHM6Ly9wYW5lbC5oYXRpa28ucnUnKSB7XG4gICAgICAgICAgICBjb25zdCBzZW50VG9rZW4gPSBuZXcgSGVhZGVycyhtZXNzYWdlLnJlcXVlc3QuaGVhZGVycyB8fCB7fSkuZ2V0KCd4LWNzcmYtdG9rZW4nKTtcbiAgICAgICAgICAgIGlmIChzZW50VG9rZW4gJiYgc2VudFRva2VuID09PSBwYW5lbFNlc3Npb24/LnRva2VuKSB7XG4gICAgICAgICAgICAgICAgcGFuZWxTZXNzaW9uID0gbnVsbDtcbiAgICAgICAgICAgICAgICByZXN1bHQucGFuZWxBdXRoTG9zdCA9IHRydWU7XG4gICAgICAgICAgICAgICAgbWVtY2hhdERlYnVnUmVjb3JkKHsgbGV2ZWw6ICdlcnJvcicsIHNjb3BlOiAncGFuZWwnLCBldmVudDogJ2F1dGgtbG9zdCcsXG4gICAgICAgICAgICAgICAgICAgIGRldGFpbDogeyBzdGF0dXM6IHJlc3VsdC5yZXNwb25zZT8uc3RhdHVzIH0gfSwgJ3dvcmtlcicpO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHNlbmRSZXNwb25zZShyZXN1bHQpO1xuICAgIH0sICgpID0+IHNlbmRSZXNwb25zZSh7IGV2ZW50OiAnZXJyb3InLCBlcnJvcjogJ9Cd0LXQtNC+0L/Rg9GB0YLQuNC80YvQuSDQt9Cw0L/RgNC+0YEg0YDQsNGB0YjQuNGA0LXQvdC40Y8nIH0pKTtcbiAgICByZXR1cm4gdHJ1ZTtcbn1cbmNocm9tZS5ydW50aW1lLm9uTWVzc2FnZS5hZGRMaXN0ZW5lcihleHRlbnNpb25IYW5kbGVNZXNzYWdlKTtcblxuLy8gUmVnaXN0ZXIgdG9vbGJhci9jb250ZXh0LW1lbnUgbGlzdGVuZXJzIHN5bmNocm9ub3VzbHkgb24gZXZlcnkgd29ya2VyIHdha2UuXG5pbXBvcnRTY3JpcHRzKCdjb250cm9scy5qcycpO1xuIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7OztBQUFBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTs7QUM3QkE7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBOztBQ2xQQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTs7QUNoSkE7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBOztBQy9MQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTs7QUNsS0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7O0FDckVBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBOztBQzlLQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTs7QUM5S0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBOztBQ3ZFQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBOztBQ3BTQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7O0FDbHpCQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTs7QUN4VEE7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0EifQ==
