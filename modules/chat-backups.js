import { LOG_PREFIX } from './constants.js';
import { t } from './i18n.js';
import { getSettings, save } from './settings.js';
import { ChatBackupStore, chatIdentity, captureChat, backupFileName, unpackSnapshot, isCollapsedChat, preservesPeak } from './chat-backup-store.js';
import { restoreSnapshot } from './chat-backup-restore.js';

async function loadAccount() {
    // ST accounts share an origin; use the actual account, never the persona name.
    const users = await import('/scripts/user.js');
    return users.getCurrentUserHandle();
}

export function initChatBackups(context, accountLoader = loadAccount) {
    const store = new ChatBackupStore();
    const bindings = [];
    const pending = new Map();
    const warned = new Set();
    let account = null;
    let disposed = false;
    let running = false;
    let timer = null;
    let renderToken = 0;
    let lastError = '';
    let status = 'backup.waiting';
    let statusParams;
    let starting = false;
    let generating = false;
    let recoveryTimer = null;
    let recoveryKey = null;
    let recovering = false;
    let nextRecovery = 0;
    let revision = 0;
    let dirty = true;
    let lastProbe = null;
    let lastCapture = 0;
    let listDirty = true;
    let panelVisible = false;
    let panelObserver = null;
    const ctx = () => SillyTavern.getContext();
    const identity = () => account ? chatIdentity(ctx(), account) : null;
    const enabled = () => getSettings().chatBackups;

    const streaming = () => generating || (ctx().streamingProcessor && !ctx().streamingProcessor.isFinished);

    // Constant-time check for the usual in-place streaming/appending changes.
    // A full audit once a minute also catches silent edits by other extensions
    // to older messages, swipes or metadata that emit no ST event.
    function probe(current) {
        const c = ctx();
        const last = c.chat?.[c.chat.length - 1];
        return [current?.key, c.chat, c.chat?.length, last, last?.mes,
            last?.swipe_id, last?.extra?.reasoning, c.chatMetadata];
    }

    function refreshIfVisible() {
        if (panelVisible && listDirty) void refresh();
    }

    function armRecovery() {
        recoveryKey = identity()?.key || null;
        nextRecovery = 0;
        clearTimeout(recoveryTimer);
        recoveryTimer = setTimeout(() => void recover(), 2000);
    }

    async function recover() {
        if (disposed || !enabled() || !getSettings().chatAutoRestore || recovering || generating ||
            !recoveryKey || Date.now() < nextRecovery) return;
        const key = recoveryKey;
        const version = revision;
        const stillCurrent = () => !disposed && enabled() && getSettings().chatAutoRestore &&
            !generating && revision === version && identity()?.key === key &&
            !(ctx().streamingProcessor && !ctx().streamingProcessor.isFinished) &&
            isCollapsedChat(ctx().chat, 2);
        if (!stillCurrent()) return;
        recovering = true;
        nextRecovery = Date.now() + 30000;
        try {
            const head = await store.read('chats', key);
            if (!head || !isCollapsedChat(ctx().chat, head.peak.count) || !stillCurrent()) return;
            // Prefer the newest usable edit, not an older high-water mark.
            const best = head.recent.find(item => item.count >= 2) || head.peak;
            const snapshot = await store.read('snapshots', best.id);
            if (!snapshot || !stillCurrent()) return;
            showStatus('backup.restoring');
            const result = await restoreSnapshot(snapshot, ctx(), stillCurrent);
            if (!result || disposed) return;
            if (recoveryKey === key) recoveryKey = null;
            notify(result.opened ? 'backup.restored' : 'backup.restoredBackground', 'success', { name: result.name });
            showStatus('backup.restored', { name: result.name });
        } catch (error) {
            console.error(`${LOG_PREFIX} Chat recovery failed`, error);
            if (!disposed) {
                showStatus('backup.restoreFailed');
                if (lastError !== 'restore') notify('backup.restoreFailed', 'warning');
                lastError = 'restore';
            }
        } finally { recovering = false; }
    }

    function notify(key, type = 'info', params) {
        globalThis.toastr?.[type]?.(t(key, params), 'ST-Guard', { timeOut: 8000 });
    }

    function showStatus(key, params) {
        status = key;
        statusParams = params;
        const element = document.getElementById('stg_backup_status');
        if (element) element.textContent = t(enabled() ? status : 'backup.disabled', statusParams);
    }

    function fail(error) {
        console.error(`${LOG_PREFIX} Chat backup failed`, error);
        showStatus('backup.failed');
        if (lastError !== String(error)) notify('backup.failed', 'error');
        lastError = String(error);
    }

    function checkLoss(head, count) {
        if (!head?.peak || head.peak.count < 5 || count >= head.peak.count / 2 || warned.has(head.key)) return;
        warned.add(head.key);
        notify('backup.loss', 'warning', { n: head.peak.count });
    }

    async function drain() {
        if (running) return;
        running = true;
        try {
            while (pending.size && !disposed) {
                const [key, queued] = pending.entries().next().value;
                pending.delete(key);
                try {
                    if (queued.peak !== queued.latest) await store.put(queued.peak);
                    const snapshot = queued.latest;
                    const result = await store.put(snapshot);
                    if (disposed) break;
                    if (lastError !== 'restore') lastError = '';
                    const saved = result.head.recent[0];
                    if (!recovering && lastError !== 'restore') showStatus('backup.saved', { name: saved.name, n: saved.count,
                        time: new Date(saved.created).toLocaleTimeString() });
                    if (identity()?.key === key) checkLoss(result.head, snapshot.count);
                    if (result.changed) {
                        listDirty = true;
                        refreshIfVisible();
                    }
                } catch (error) {
                    dirty = true;
                    if (!disposed) fail(error);
                }
            }
        } finally {
            running = false;
            if (disposed) void store.close().catch(() => {});
        }
    }

    function capture(reason = 'event', force = false) {
        clearTimeout(timer);
        timer = null;
        if (disposed || !enabled() || !account) return;
        try {
            const current = identity();
            const state = probe(current);
            if (!force && !dirty && lastProbe?.every((value, index) => value === state[index]) &&
                Date.now() - lastCapture < 60000) return;
            const snapshot = captureChat(ctx(), current, reason);
            lastProbe = state;
            lastCapture = Date.now();
            dirty = false;
            if (snapshot) {
                const previous = pending.get(snapshot.key);
                pending.set(snapshot.key, { latest: snapshot,
                    peak: preservesPeak(snapshot, previous?.peak) ? snapshot : previous.peak });
                void drain();
            } else if (current) {
                void store.read('chats', current.key).then(head => {
                    if (!disposed && identity()?.key === current.key) checkLoss(head, 0);
                }).catch(fail);
            }
        } catch (error) { dirty = true; fail(error); }
    }

    function schedule(reason = 'event') {
        if (disposed || !enabled()) return;
        dirty = true;
        // Streaming is checkpointed by the 15-second timer. Render/update
        // events must not serialize a long conversation for every token.
        if (streaming()) return;
        // Bound the delay rather than resetting it on every event.
        if (!timer) timer = setTimeout(() => capture(reason), 750);
    }

    async function download(snapshot) {
        const blob = await unpackSnapshot(snapshot);
        // Keep the suggested .jsonl extension rather than letting the browser infer .txt.
        const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = backupFileName(snapshot);
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    async function refresh() {
        const token = ++renderToken;
        const list = document.getElementById('stg_backup_list');
        if (!list || !account || disposed) return;
        listDirty = false;
        try {
            const heads = await store.list(account);
            if (disposed || token !== renderToken || !list.isConnected) return;
            list.replaceChildren();
            if (!heads.length) { list.textContent = t('backup.empty'); return; }
            for (const head of heads) {
                const latest = head.recent[0];
                const row = document.createElement('div');
                row.className = 'stg-backup-row';
                const title = document.createElement('strong');
                title.textContent = `${latest.name} — ${latest.chatId}`;
                const select = document.createElement('select');
                select.className = 'text_pole';
                select.setAttribute('aria-label', t('backup.version'));
                const versions = [...head.recent];
                if (!versions.some(item => item.id === head.peak.id)) versions.push(head.peak);
                for (const version of versions) {
                    const option = document.createElement('option');
                    option.value = version.id;
                    option.textContent = t('backup.versionLabel', { n: version.count,
                        date: new Date(version.created).toLocaleString() })
                        + ` · ${((version.storedBytes ?? version.bytes) / 1024).toFixed(1)} KiB`
                        + (version.id === head.peak.id ? ` · ${t('backup.peak')}` : '');
                    select.append(option);
                }
                const actions = document.createElement('div');
                actions.className = 'stg-actions';
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'stg-btn';
                button.textContent = t('backup.download');
                button.addEventListener('click', async () => {
                    try {
                        const snapshot = await store.read('snapshots', select.value);
                        if (!snapshot) { notify('backup.missing', 'warning'); await refresh(); return; }
                        await download(snapshot);
                    } catch (error) { fail(error); }
                });
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'stg-btn stg-btn-danger';
                remove.textContent = t('backup.delete');
                remove.addEventListener('click', async () => {
                    if (!window.confirm(t('backup.deleteConfirm', { name: `${latest.name} — ${latest.chatId}` }))) return;
                    try { await store.remove(head.key); await refresh(); }
                    catch (error) { fail(error); }
                });
                actions.append(button, remove);
                row.append(title, select, actions);
                list.append(row);
            }
        } catch (error) { listDirty = true; if (!disposed) fail(error); }
    }

    function wirePanel() {
        const checkbox = document.getElementById('stg_chat_backups');
        if (!checkbox || checkbox.dataset.wired) return;
        checkbox.dataset.wired = 'true';
        checkbox.checked = enabled();
        checkbox.addEventListener('change', () => {
            getSettings().chatBackups = checkbox.checked;
            save();
            if (enabled()) { capture('enabled', true); armRecovery(); }
            else { pending.clear(); clearTimeout(timer); timer = null; }
            showStatus(status, statusParams);
        });
        const autoRestore = document.getElementById('stg_chat_auto_restore');
        autoRestore.checked = getSettings().chatAutoRestore;
        autoRestore.addEventListener('change', () => {
            getSettings().chatAutoRestore = autoRestore.checked;
            save();
            if (autoRestore.checked) armRecovery();
        });
        document.getElementById('stg_backup_now').addEventListener('click', async () => {
            try {
                // Works even if IndexedDB is full or unavailable, and without the server.
                const snapshot = captureChat(ctx(), identity(), 'manual');
                if (!snapshot) { notify('backup.noChat', 'warning'); return; }
                await download(snapshot);
                capture('manual', true);
            } catch (error) { fail(error); }
        });
        document.getElementById('stg_backup_refresh').addEventListener('click', refresh);
        document.getElementById('stg_backup_persist').addEventListener('click', async () => {
            try {
                const granted = await navigator.storage?.persist?.();
                notify(granted ? 'backup.persisted' : 'backup.notPersisted', granted ? 'success' : 'info');
            } catch (error) { fail(error); }
        });
        showStatus(status, statusParams);
        const page = document.getElementById('stg_backup_list').closest('[data-page="backups"]');
        if (typeof IntersectionObserver === 'function' && page) {
            panelObserver = new IntersectionObserver(entries => {
                panelVisible = entries.some(entry => entry.isIntersecting);
                refreshIfVisible();
            });
            panelObserver.observe(page);
        }
    }

    const events = context.eventTypes || context.event_types || {};
    function on(name, handler) {
        if (!events[name] || !context.eventSource?.on) return;
        context.eventSource.on(events[name], handler);
        bindings.push([events[name], handler]);
    }
    async function start() {
        if (disposed || account || starting) return;
        starting = true;
        try {
            const handle = await accountLoader();
            if (disposed) return;
            account = handle;
            capture('startup');
            armRecovery();
            refreshIfVisible();
        } catch (error) { if (!disposed) fail(error); }
        finally { starting = false; }
    }
    on('APP_READY', start);
    on('CHAT_CHANGED', () => {
        revision++;
        if (!account) void start();
        else { capture('chat-open', true); armRecovery(); }
    });
    on('GENERATION_STARTED', () => { generating = true; revision++; recoveryKey = null; capture('generation-start'); });
    ['GENERATION_ENDED', 'GENERATION_STOPPED'].forEach(name => on(name, () => {
        generating = false;
        dirty = true;
        // ST may not have cleared its streaming processor yet. Always queue
        // the final snapshot and coalesce ENDED/STOPPED/RECEIVED notifications.
        if (!timer) timer = setTimeout(() => capture(name), 750);
    }));
    on('MESSAGE_SENT', () => { revision++; recoveryKey = null; capture('message-sent', true); });
    ['MESSAGE_RECEIVED', 'MESSAGE_UPDATED',
        'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED',
        'MESSAGE_REASONING_EDITED', 'MESSAGE_REASONING_DELETED', 'MESSAGE_FILE_EMBEDDED']
        .forEach(name => on(name, () => {
            revision++;
            // An intentional edit/deletion in an already opened chat must not
            // undo the user's action by bringing the old conversation back.
            recoveryKey = null;
            schedule(name);
        }));
    ['CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED'].forEach(name => on(name, () => schedule(name)));
    on('CHAT_LOADED', armRecovery);
    const onHidden = () => { if (document.visibilityState === 'hidden') capture('background', true); };
    const onPageHide = () => capture('pagehide', true);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    const interval = setInterval(() => {
        if (document.visibilityState !== 'hidden') capture('interval');
        void recover();
    }, 15000);
    // Hot reload into an already loaded chat may not emit APP_READY again.
    if (context.chat?.length && (context.getCurrentChatId?.() ?? context.chatId)) void start();

    return {
        wirePanel,
        dispose() {
            disposed = true;
            clearTimeout(timer);
            clearInterval(interval);
            clearTimeout(recoveryTimer);
            panelObserver?.disconnect();
            pending.clear();
            lastProbe = null;
            bindings.forEach(([event, handler]) => context.eventSource.removeListener(event, handler));
            document.removeEventListener('visibilitychange', onHidden);
            window.removeEventListener('pagehide', onPageHide);
            if (!running) void store.close().catch(() => {});
        },
    };
}
