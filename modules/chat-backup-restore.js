import { unpackSnapshot, backupFileName } from './chat-backup-store.js';

/** Restore into a new, readable chat name. Never force-write the damaged file. */
export async function restoreSnapshot(snapshot, context, stillCurrent, request = fetch) {
    const blob = await unpackSnapshot(snapshot);
    const data = (await blob.text()).trim().split('\n').map(line => JSON.parse(line));
    if (!data[0]?.chat_metadata || data.length !== snapshot.count + 1 ||
        data.slice(1).some(message => typeof message.mes !== 'string')) throw new Error('Invalid backup');
    if (!stillCurrent()) return null;
    const uuid = crypto.randomUUID();
    let label = backupFileName(snapshot).replace(/\.jsonl$/, '');
    while (new TextEncoder().encode(label).length > 170) label = label.slice(0, -1);
    const name = `${label} — restored ${uuid}`;
    data[0].chat_metadata.integrity = uuid;
    // A restored copy must not keep links that jump back into the damaged chat.
    delete data[0].chat_metadata.main_chat;
    const post = async (url, body) => {
        const response = await request(url, {
            method: 'POST', headers: context.getRequestHeaders(), body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`Restore failed: ${response.status}`);
        const result = await response.json();
        if (result?.error) throw new Error('Server rejected restored chat');
        return result;
    };
    const group = snapshot.group;
    const saveBody = group ? { id: name, chat: data, force: false } : {
        ch_name: snapshot.name, file_name: name, avatar_url: snapshot.owner, chat: data, force: false,
    };
    await post(group ? '/api/chats/group/save' : '/api/chats/save', saveBody);
    const saved = await post(group ? '/api/chats/group/get' : '/api/chats/get', group
        ? { id: name } : { ch_name: snapshot.name, file_name: name, avatar_url: snapshot.owner });
    if (!Array.isArray(saved) || JSON.stringify(saved) !== JSON.stringify(data)) {
        throw new Error('Restored chat verification failed');
    }
    if (group) {
        // Read current server state rather than overwriting it with a stale
        // group object captured before the network operation.
        const groups = await post('/api/groups/all', {});
        const serverGroup = groups.find(item => String(item.id) === snapshot.owner);
        if (!serverGroup) throw new Error('Group no longer exists');
        serverGroup.chats = [...new Set([...(serverGroup.chats || []), name])];
        await post('/api/groups/edit', serverGroup);
        const localGroup = context.groups.find(item => String(item.id) === snapshot.owner);
        if (localGroup && !localGroup.chats.includes(name)) localGroup.chats.push(name);
    }
    // An edit, generation or chat switch during I/O cancels automatic opening.
    if (!stillCurrent()) return { name, opened: false };
    if (group) await context.openGroupChat(snapshot.owner, name);
    else await context.openCharacterChat(name);
    return { name, opened: true };
}
