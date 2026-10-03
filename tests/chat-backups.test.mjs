import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { IDBFactory } = require('fake-indexeddb');
import { ChatBackupStore, chatIdentity, captureChat, packSnapshot, unpackSnapshot,
    backupFileName, isCollapsedChat, RECENT_VERSIONS } from '../modules/chat-backup-store.js';
import { restoreSnapshot } from '../modules/chat-backup-restore.js';
import { initChatBackups } from '../modules/chat-backups.js';
import { initSettings } from '../modules/settings.js';
import { EventEmitter } from 'node:events';

function context(count = 10) {
    return {
        chatId: 'История', characterId: 0, characters: [{ name: 'Персонаж', avatar: 'char.png' }],
        chat: Array.from({ length: count }, (_, i) => ({ name: i % 2 ? 'User' : 'Bot', is_user: !!(i % 2),
            mes: `Сообщение ${i}: ` + 'Подробный текст с эмодзи 🌸. '.repeat(50),
            swipes: ['Вариант 1', 'Вариант 2'], extra: { reasoning: 'Мысли' } })),
        name1: 'User', chatMetadata: { integrity: 'old-id', custom: { nested: 'данные' } },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }),
    };
}
const capture = (c, reason = 'test') => captureChat(c, chatIdentity(c, 'account'), reason);

test('synchronous snapshot survives reused chat array; gzip is lossless', async () => {
    const c = context();
    const snapshot = capture(c);
    const original = await snapshot.blob.text();
    c.chat.splice(0);
    c.chatMetadata.custom.nested = 'changed';
    assert.equal(await snapshot.blob.text(), original);
    const packed = await packSnapshot(snapshot);
    assert.equal(packed.encoding, 'gzip');
    assert.ok(packed.storedBytes < packed.bytes / 2);
    assert.equal(await (await unpackSnapshot(packed)).text(), original);
    assert.match(backupFileName(snapshot), /Персонаж.*10 msg\.jsonl$/);
});

test('identity separates accounts, characters and groups; new/normal chats are not collapsed', () => {
    const c = context();
    const key = chatIdentity(c, 'account').key;
    assert.notEqual(chatIdentity(c, 'other').key, key);
    c.characters[0].avatar = 'other.png';
    assert.notEqual(chatIdentity(c, 'account').key, key);
    c.groupId = 'group';
    assert.notEqual(chatIdentity(c, 'account').key, key);
    assert.equal(isCollapsedChat([], 0), false);
    assert.equal(isCollapsedChat([], 10), true);
    assert.equal(isCollapsedChat([{ mes: 'greeting' }], 10), true);
    assert.equal(isCollapsedChat([{ mes: 'hello', is_user: true }], 10), false);
    assert.equal(isCollapsedChat([{ mes: 'hello', is_user: true }, { mes: '' }], 10), false);
});

test('rotation, deduplication, persistent reopen and repeated empty loads retain the full copy', async () => {
    const factory = new IDBFactory();
    const store = new ChatBackupStore(factory);
    const initial = capture(context(20));
    const first = await store.put(initial);
    assert.equal((await store.put(initial)).changed, false);
    for (let i = 0; i < 8; i++) {
        const c = context(5);
        c.chat[0].mes += String(i);
        await store.put(capture(c));
    }
    for (let i = 0; i < 8; i++) await store.put(capture(context(1)));
    await store.close();
    const reopened = new ChatBackupStore(factory);
    const head = await reopened.read('chats', initial.key);
    assert.equal(head.recent.length, RECENT_VERSIONS);
    assert.equal(head.peak.id, first.head.peak.id);
    assert.equal(head.recent[0].count, 5);
    const peak = await reopened.read('snapshots', head.peak.id);
    assert.equal(await (await unpackSnapshot(peak)).text(), await initial.blob.text());
    assert.equal((await reopened.list('other')).length, 0);
    assert.equal((await reopened.list('account')).length, 1);
    const db = await reopened.open();
    const storedCount = await new Promise(resolve => {
        const request = db.transaction('snapshots').objectStore('snapshots').count();
        request.onsuccess = () => resolve(request.result);
    });
    assert.equal(storedCount, RECENT_VERSIONS + 1);
    await reopened.remove(initial.key);
    assert.equal((await reopened.list('account')).length, 0);
    assert.equal(await reopened.read('snapshots', peak.id), undefined);
    await reopened.close();
});

test('aborted write preserves earlier backup and rotation state', async () => {
    const store = new ChatBackupStore(new IDBFactory());
    const first = await store.put(capture(context(20)));
    const db = await store.open();
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
        const tx = transaction(...args);
        if (args[1] === 'readwrite') setTimeout(() => { try { tx.abort(); } catch {} }, 0);
        return tx;
    };
    await assert.rejects(store.put(capture(context(30))));
    db.transaction = transaction;
    const head = await store.read('chats', first.head.key);
    assert.deepEqual(head, first.head);
    assert.ok(await store.read('snapshots', head.peak.id));
    await store.close();
});

test('duplicate and collapsed snapshots skip gzip and write transactions', async t => {
    const store = new ChatBackupStore(new IDBFactory());
    const initial = capture(context());
    await store.put(initial);
    const db = await store.open();
    const transaction = db.transaction.bind(db);
    let writes = 0;
    t.mock.method(db, 'transaction', (...args) => {
        if (args[1] === 'readwrite') writes++;
        return transaction(...args);
    });
    t.mock.method(globalThis, 'CompressionStream', function () {
        assert.fail('Unchanged or collapsed snapshots must not be compressed');
    });
    assert.equal((await store.put(initial)).changed, false);
    assert.equal((await store.put(capture(context(1)))).changed, false);
    assert.equal(writes, 0);
    await store.close();
});

function server(c, { corrupt = false, switchChat = false, fail = false } = {}) {
    const calls = [];
    let saved;
    let active = true;
    const request = async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, body, headers: options.headers });
        if (fail) return { ok: false, status: 503 };
        if (url.endsWith('/save')) { saved = body.chat; if (switchChat) active = false; }
        const data = url.endsWith('/get') ? (corrupt ? [] : saved) :
            url === '/api/groups/all' ? structuredClone(c.groups) : { ok: true };
        return { ok: true, json: async () => data };
    };
    return { request, calls, current: () => active };
}

test('solo recovery creates and verifies a separate chat with fresh integrity', async () => {
    const c = context();
    const snapshot = await packSnapshot(capture(c));
    let opened;
    c.openCharacterChat = async name => { opened = name; };
    const s = server(c);
    const result = await restoreSnapshot(snapshot, c, s.current, s.request);
    assert.equal(result.opened, true);
    assert.equal(opened, s.calls[0].body.file_name);
    assert.notEqual(opened, snapshot.chatId);
    assert.ok(new TextEncoder().encode(opened + '.jsonl').length <= 255);
    assert.equal(s.calls[0].body.force, false);
    assert.notEqual(s.calls[0].body.chat[0].chat_metadata.integrity, 'old-id');
    assert.deepEqual(s.calls[0].body.chat.slice(1), c.chat);
    assert.equal(s.calls[0].headers['X-CSRF-Token'], 'test');
});

test('network/verification failures and chat switches do not open a recovered chat', async () => {
    for (const options of [{ corrupt: true }, { fail: true }, { switchChat: true }]) {
        const c = context();
        c.openCharacterChat = () => assert.fail('Must not switch chat');
        const snapshot = capture(c);
        const s = server(c, options);
        if (options.switchChat) assert.equal((await restoreSnapshot(snapshot, c, s.current, s.request)).opened, false);
        else await assert.rejects(restoreSnapshot(snapshot, c, s.current, s.request));
        assert.equal((await snapshot.blob.text()).includes('Сообщение'), true);
    }
});

test('group recovery registers a verified copy and opens it in the same group', async () => {
    const c = context();
    c.groupId = 'group';
    c.groups = [{ id: 'group', name: 'Группа', chats: ['original'], chat_id: 'original' }];
    let opened;
    c.openGroupChat = async (...args) => { opened = args; };
    const s = server(c);
    const result = await restoreSnapshot(capture(c), c, s.current, s.request);
    assert.deepEqual(opened, ['group', result.name]);
    assert.deepEqual(s.calls.map(call => call.url), [
        '/api/chats/group/save', '/api/chats/group/get', '/api/groups/all', '/api/groups/edit',
    ]);
    assert.deepEqual(c.groups[0].chats, ['original', result.name]);
});

test('all chat UI strings have Russian and English translations', async () => {
    const ru = JSON.parse(await readFile(new URL('../i18n/ru.json', import.meta.url), 'utf8'));
    const en = JSON.parse(await readFile(new URL('../i18n/en.json', import.meta.url), 'utf8'));
    const sources = await Promise.all(['../modules/chat-backups.js', '../settings.html'].map(file =>
        readFile(new URL(file, import.meta.url), 'utf8')));
    for (const key of sources.join('\n').match(/backup\.[A-Za-z]+/g)) {
        assert.ok(ru[key], `Missing ru: ${key}`);
        assert.ok(en[key], `Missing en: ${key}`);
    }
});

test('event integration: empty reopened chat restores, intentional deletion does not, disposal removes listeners', async () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<body></body>', { url: 'http://localhost:8000' });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.indexedDB = new IDBFactory();
    const c = context();
    c.extensionSettings = {};
    c.eventSource = new EventEmitter();
    c.eventTypes = Object.fromEntries(['APP_READY', 'CHAT_CHANGED', 'CHAT_LOADED', 'MESSAGE_DELETED',
        'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED'].map(name => [name, name]));
    globalThis.SillyTavern = { getContext: () => c };
    const originalFetch = globalThis.fetch;
    const s = server(c);
    globalThis.fetch = s.request;
    let opened = 0;
    c.openCharacterChat = async name => { opened++; c.chatId = name; };
    initSettings(c);
    const backups = initChatBackups(c, async () => 'account');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
        const store = new ChatBackupStore();
        for (let i = 0; i < 100 && !(await store.list('account')).length; i++) await wait(20);
        assert.equal((await store.list('account')).length, 1);
        // Same chat, explicit deletion: old history stays available, but is not reopened.
        c.chat.splice(0, c.chat.length, { mes: 'Greeting', is_user: false });
        c.eventSource.emit('MESSAGE_DELETED');
        await wait(2200);
        assert.equal(opened, 0);
        assert.equal(s.calls.length, 0);
        // Loading that now-empty chat is eligible for recovery.
        c.eventSource.emit('CHAT_CHANGED');
        c.eventSource.emit('CHAT_LOADED');
        await wait(2300);
        assert.equal(opened, 1);
        assert.equal(s.calls[0].body.chat.length, 11);
        await store.close();
    } finally {
        backups.dispose();
        assert.equal(c.eventSource.eventNames().length, 0);
        globalThis.fetch = originalFetch;
        dom.window.close();
        delete globalThis.window;
        delete globalThis.document;
        delete globalThis.SillyTavern;
        delete globalThis.indexedDB;
    }
});

test('backup scheduling coalesces bursts, checkpoints streaming and audits silent edits', async t => {
    const { JSDOM } = require('jsdom');
    const html = await readFile(new URL('../settings.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.indexedDB = new IDBFactory();
    const c = context();
    c.extensionSettings = {};
    c.eventSource = new EventEmitter();
    c.eventTypes = Object.fromEntries(['CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_UPDATED',
        'MESSAGE_EDITED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED',
        'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED'].map(name => [name, name]));
    globalThis.SillyTavern = { getContext: () => c };
    let visibility;
    let disconnected = false;
    globalThis.IntersectionObserver = class {
        constructor(callback) { visibility = callback; }
        observe() {}
        disconnect() { disconnected = true; }
    };
    initSettings(c);
    let serializations = 0;
    c.chat[0].toJSON = function () { serializations++; return { mes: this.mes, is_user: this.is_user }; };
    const snapshots = [];
    let listReads = 0;
    t.mock.method(ChatBackupStore.prototype, 'list', async () => { listReads++; return []; });
    t.mock.method(ChatBackupStore.prototype, 'put', async snapshot => {
        snapshots.push(snapshot);
        return { changed: true, head: { key: snapshot.key, recent: [snapshot], peak: snapshot } };
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const backups = initChatBackups(c, async () => 'account');
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    try {
        backups.wirePanel();
        await flush();
        assert.equal(serializations, 1);
        assert.equal(listReads, 0, 'Hidden backup panel must not read/rebuild the list');
        for (let i = 0; i < 3; i++) {
            t.mock.timers.tick(15000);
            await flush();
        }
        assert.equal(serializations, 1, 'Idle 15-second checks must not serialize history');
        // An extension silently edits an older message and nested metadata.
        c.chat[0].mes = 'Silent older edit';
        c.chatMetadata.custom.nested = 'silent metadata';
        t.mock.timers.tick(15000);
        await flush();
        assert.equal(serializations, 2);
        assert.match(await snapshots.at(-1).blob.text(), /silent metadata/);
        assert.match(await snapshots.at(-1).blob.text(), /Silent older edit/);

        c.eventSource.emit('GENERATION_STARTED');
        for (let i = 0; i < 100; i++) {
            c.chat.at(-1).mes += ' token';
            c.eventSource.emit('MESSAGE_UPDATED');
            c.eventSource.emit('CHARACTER_MESSAGE_RENDERED');
        }
        t.mock.timers.tick(750);
        await flush();
        assert.equal(serializations, 2, 'Token bursts must wait for a checkpoint');
        t.mock.timers.tick(14250);
        await flush();
        assert.equal(serializations, 3);
        assert.match(await snapshots.at(-1).blob.text(), / token/);
        c.chat.at(-1).mes += ' finished';
        c.eventSource.emit('GENERATION_ENDED');
        c.eventSource.emit('GENERATION_STOPPED');
        c.eventSource.emit('MESSAGE_RECEIVED');
        c.eventSource.emit('CHARACTER_MESSAGE_RENDERED');
        t.mock.timers.tick(750);
        await flush();
        assert.equal(serializations, 4, 'Completion burst needs just one snapshot');
        assert.match(await snapshots.at(-1).blob.text(), /finished/);
        assert.equal(listReads, 0);
        visibility([{ isIntersecting: true }]);
        await flush();
        assert.equal(listReads, 1, 'Opening the panel renders deferred changes');

        c.chat[0].mes = 'Explicit edit';
        c.eventSource.emit('MESSAGE_EDITED');
        t.mock.timers.tick(750);
        await flush();
        assert.equal(serializations, 5);
        assert.equal(listReads, 2, 'Visible panel updates after a changed backup');
        visibility([{ isIntersecting: false }]);
        // A chat switch must capture synchronously, even while writes are queued.
        c.chatId = 'Another chat';
        c.eventSource.emit('CHAT_CHANGED');
        c.chat.splice(0);
        await flush();
        assert.equal(snapshots.at(-1).chatId, 'Another chat');
        assert.match(await snapshots.at(-1).blob.text(), /Explicit edit/);
        assert.equal(serializations, 6);
        assert.equal(listReads, 2);
    } finally {
        backups.dispose();
        assert.equal(disconnected, true);
        dom.window.close();
        delete globalThis.window;
        delete globalThis.document;
        delete globalThis.indexedDB;
        delete globalThis.SillyTavern;
        delete globalThis.IntersectionObserver;
    }
});
