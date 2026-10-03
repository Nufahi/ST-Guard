/* Browser-only storage. A failed write/rotation rolls back as one transaction. */
export const RECENT_VERSIONS = 3;
export const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;

export function chatIdentity(context, account) {
    const chatId = context.getCurrentChatId?.() ?? context.chatId;
    if (chatId == null || chatId === '') return null;
    const group = context.groupId != null && context.groupId !== '';
    const character = context.characters?.[context.characterId];
    const owner = group ? String(context.groupId) : character?.avatar;
    if (!owner) return null;
    return {
        key: JSON.stringify([account, group ? 'group' : 'character', owner, String(chatId)]),
        account, chatId: String(chatId), owner, group,
        name: group ? (context.groups?.find(g => String(g.id) === owner)?.name || owner) : character.name,
    };
}

// Capture synchronously: ST reuses its chat array when switching conversations.
export function captureChat(context, identity, reason, now = new Date()) {
    if (!identity || !Array.isArray(context.chat) || !context.chat.length) return null;
    let textLength = 0;
    const lines = context.chat.map(message => {
        if (!message || typeof message.mes !== 'string') throw new Error('Invalid chat message');
        textLength += message.mes.length;
        return JSON.stringify(message);
    });
    const header = {
        user_name: context.name1 || 'User',
        character_name: identity.name || 'Character',
        chat_metadata: context.chatMetadata || {},
    };
    const jsonl = [JSON.stringify(header), ...lines].join('\n') + '\n';
    const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' });
    if (blob.size > MAX_SNAPSHOT_BYTES) throw new Error('Snapshot exceeds 20 MiB');
    return { ...identity, created: now.toISOString(), count: lines.length, textLength,
        reason, bytes: blob.size, blob };
}

export function backupFileName(snapshot) {
    const clean = value => String(value || 'chat').replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, ' ')
        .replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 60) || 'chat';
    const date = snapshot.created.replace(/[:.]/g, '-');
    return `${clean(snapshot.name)} — ${clean(snapshot.chatId)} — ${date} — ${snapshot.count} msg.jsonl`;
}

export function preservesPeak(snapshot, peak) {
    return !peak || (snapshot.count >= peak.count && snapshot.textLength >= peak.textLength);
}

export function isCollapsedChat(messages, previousCount) {
    // A new greeting has no user messages. Never treat an ordinary empty AI
    // response at the end of a populated conversation as a lost chat.
    return previousCount >= 2 && Array.isArray(messages) &&
        (messages.length === 0 || (messages.length === 1 && !messages[0].is_user));
}

export async function packSnapshot(snapshot) {
    if (snapshot.encoding) return snapshot;
    if (typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
        const blob = await new Response(snapshot.blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
        if (blob.size < snapshot.blob.size) return { ...snapshot, blob, encoding: 'gzip', storedBytes: blob.size };
    }
    return { ...snapshot, encoding: 'plain', storedBytes: snapshot.blob.size };
}

export async function unpackSnapshot(snapshot) {
    if (snapshot.encoding !== 'gzip') return snapshot.blob;
    return new Response(snapshot.blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
}

export class ChatBackupStore {
    constructor(factory = globalThis.indexedDB, name = 'ST-Guard-chat-backups') {
        this.factory = factory;
        this.name = name;
        this.connection = null;
    }

    open() {
        if (this.connection) return this.connection;
        this.connection = new Promise((resolve, reject) => {
            if (!this.factory) { reject(new Error('IndexedDB unavailable')); return; }
            const request = this.factory.open(this.name, 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                db.createObjectStore('chats', { keyPath: 'key' }).createIndex('account', 'account');
                db.createObjectStore('snapshots', { keyPath: 'id' });
            };
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => { db.close(); this.connection = null; };
                resolve(db);
            };
            request.onerror = () => { this.connection = null; reject(request.error); };
            request.onblocked = () => { this.connection = null; reject(new Error('Backup database blocked by another tab')); };
        });
        return this.connection;
    }

    async put(snapshot) {
        // Digest only for deduplication. Without WebCrypto keep extra versions.
        const digest = globalThis.crypto?.subtle
            ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await snapshot.blob.arrayBuffer())))
                .map(byte => byte.toString(16).padStart(2, '0')).join('') : null;
        const unchanged = previous => previous && (
            (previous.peak?.count >= 2 && snapshot.count <= 1) ||
            (digest && previous.recent[0]?.digest === digest));
        // Most event bursts/reloads produce the same content. Avoid gzip and a
        // strict write transaction for those snapshots. Recheck inside the write
        // transaction below because another tab may update the head meanwhile.
        const previous = await this.read('chats', snapshot.key);
        if (unchanged(previous)) return { head: previous, changed: false };
        snapshot = await packSnapshot(snapshot);
        const db = await this.open();
        return new Promise((resolve, reject) => {
            let result;
            let tx;
            try { tx = db.transaction(['chats', 'snapshots'], 'readwrite', { durability: 'strict' }); }
            catch (_) { tx = db.transaction(['chats', 'snapshots'], 'readwrite'); }
            const chats = tx.objectStore('chats');
            const snapshots = tx.objectStore('snapshots');
            const request = chats.get(snapshot.key);
            request.onsuccess = () => {
                const previous = request.result;
                // Even repeated reloads of a broken chat must not rotate away
                // the last usable versions. A real single-user-message chat is
                // still retained by the protected peak if it is shortened.
                if (unchanged(previous)) {
                    result = { head: previous, changed: false };
                    return;
                }
                const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
                const { blob, ...meta } = snapshot;
                const version = { ...meta, id, digest };
                const recent = [version, ...(previous?.recent || [])].slice(0, RECENT_VERSIONS);
                const peak = preservesPeak(version, previous?.peak) ? version : previous.peak;
                const head = { key: snapshot.key, account: snapshot.account, recent, peak };
                const keep = new Set([...recent.map(item => item.id), peak.id]);
                const old = new Set([...(previous?.recent || []).map(item => item.id), previous?.peak?.id]);
                snapshots.put({ ...version, blob });
                chats.put(head);
                for (const oldId of old) if (oldId && !keep.has(oldId)) snapshots.delete(oldId);
                result = { head, changed: true };
            };
            tx.oncomplete = () => resolve(result);
            tx.onabort = () => reject(tx.error || new Error('Backup transaction aborted'));
            tx.onerror = () => {}; // onabort reports the final failure
        });
    }

    async read(store, key) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const request = db.transaction(store).objectStore(store).get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async list(account) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const request = db.transaction('chats').objectStore('chats').index('account').getAll(account);
            request.onsuccess = () => resolve(request.result.sort((a, b) => b.recent[0].created.localeCompare(a.recent[0].created)));
            request.onerror = () => reject(request.error);
        });
    }

    async remove(key) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['chats', 'snapshots'], 'readwrite');
            const request = tx.objectStore('chats').get(key);
            request.onsuccess = () => {
                const head = request.result;
                for (const id of new Set([...(head?.recent || []).map(item => item.id), head?.peak?.id])) {
                    if (id) tx.objectStore('snapshots').delete(id);
                }
                tx.objectStore('chats').delete(key);
            };
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || new Error('Delete transaction aborted'));
        });
    }

    async close() {
        if (this.connection) (await this.connection).close();
        this.connection = null;
    }
}
