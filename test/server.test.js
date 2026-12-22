const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { io } = require('socket.io-client');

const PORT = 3987;
const GRACE_MS = 600;
const MB = 1024 * 1024;

let serverProcess;
let clients = [];

before(async () => {
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(PORT), RECONNECT_GRACE_MS: String(GRACE_MS) }
    });
    await new Promise((resolve, reject) => {
        serverProcess.stdout.on('data', (d) => String(d).includes('live on') && resolve());
        serverProcess.on('exit', () => reject(new Error('server exited early')));
    });
});

after(() => serverProcess.kill());

afterEach(() => {
    clients.forEach(c => c.disconnect());
    clients = [];
});

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const ask = (socket, event, payload) => socket.timeout(5000).emitWithAck(event, payload);
const roomExists = async (id) => (await fetch(`http://localhost:${PORT}/api/room/${id}`)).status === 200;

async function connect() {
    const socket = io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true, reconnection: false });
    clients.push(socket);
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
    });
    return socket;
}

async function createRoom() {
    const host = await connect();
    const created = await ask(host, 'create_room', { username: 'Host', ttlMinutes: 60 });
    return { host, created };
}

const join = (socket, roomId, username = 'Guest') => ask(socket, 'join_room', { roomId, username });
const resume = (socket, session, lastMessageId) => ask(socket, 'resume_room', {
    roomId: session.roomId, userId: session.user.id, token: session.token, lastMessageId
});
// Abrupt connection loss, as opposed to a deliberate disconnect()
const drop = (socket) => socket.io.engine.close();

const fileOf = (bytes, claimed = bytes) => ({
    fileName: 'f.bin', fileType: 'application/octet-stream', fileSize: claimed,
    fileData: 'data:application/octet-stream;base64,' + Buffer.alloc(bytes).toString('base64')
});
const voiceOf = (bytes) => ({
    duration: 3, audioData: 'data:audio/webm;codecs=opus;base64,' + Buffer.alloc(bytes).toString('base64')
});

test('a dropped lone host can resume the room, stay host and send', async () => {
    const { host, created } = await createRoom();
    drop(host);
    await wait(100);
    assert.equal(await roomExists(created.roomId), true);

    const back = await connect();
    const resumed = await resume(back, created);
    assert.equal(resumed.success, true);
    assert.equal(resumed.user.id, created.user.id);
    assert.equal(resumed.user.isHost, true);
    assert.equal((await ask(back, 'send_message', { text: 'hi' })).success, true);

    // The grace timer must have been cancelled by the resume
    await wait(GRACE_MS + 200);
    assert.equal(await roomExists(created.roomId), true);
});

test('resume returns only missed messages, and the current reactions', async () => {
    const { host, created } = await createRoom();
    const guest = await connect();
    const guestSession = await join(guest, created.roomId);
    const first = await ask(host, 'send_message', { text: 'seen' });
    drop(guest);
    await wait(50);
    await ask(host, 'send_message', { text: 'missed', clientId: 'c1' });
    await ask(host, 'toggle_reaction', { messageId: first.messageId, emoji: '👍' });

    const resumed = await resume(await connect(), guestSession, first.messageId);
    assert.deepEqual(resumed.messages.map(m => [m.text, m.clientId]), [['missed', 'c1']]);
    assert.deepEqual(resumed.reactions[first.messageId], { '👍': ['Host'] });
    assert.equal(resumed.participants.length, 2);
});

test('resume works while the server still thinks the old connection is alive', async () => {
    const { host, created } = await createRoom();
    const back = await connect();
    assert.equal((await resume(back, created)).success, true);
    await wait(GRACE_MS + 200);
    assert.equal(host.connected, false);
    assert.equal((await ask(back, 'send_message', { text: 'still here' })).success, true);
});

test('resume is refused without the right token, and tokens are never shared', async () => {
    const { created } = await createRoom();
    const guest = await connect();
    const joined = await join(guest, created.roomId);
    assert.equal(JSON.stringify(joined).includes(created.token), false);
    const refused = await resume(guest, { ...created, token: joined.token });
    assert.equal(refused.success, false);
    assert.equal((await resume(guest, { ...created, token: undefined })).success, false);
});

test('someone who never returns is removed after the grace period and host moves on', async () => {
    const { host, created } = await createRoom();
    const guest = await connect();
    await join(guest, created.roomId);
    let left = 0;
    guest.on('user_left', () => left++);
    const hostChanged = new Promise(r => guest.once('host_changed', r));
    drop(host);
    await wait(100);
    assert.equal(left, 0);
    assert.equal((await hostChanged).newHost.username, 'Guest');
    assert.equal(left, 1);
});

test('leaving on purpose is immediate', async () => {
    const { host, created } = await createRoom();
    host.emit('leave_room');
    await wait(100);
    assert.equal(await roomExists(created.roomId), false);
});

test('the real file size is measured, not the claimed one', async () => {
    const { host } = await createRoom();
    const received = new Promise(r => host.once('new_message', r));
    assert.equal((await ask(host, 'send_file', fileOf(1000, 1))).success, true);
    assert.equal((await received).fileSize, 1000);
    assert.equal((await ask(host, 'send_file', fileOf(8 * MB))).success, true);
    assert.equal((await ask(host, 'send_file', fileOf(8 * MB + 1, 1))).success, false);
    const padded = { ...fileOf(10), fileData: 'data:' + 'x'.repeat(MB) + ';base64,AAAA' };
    assert.equal((await ask(host, 'send_file', padded)).success, false);
});

// Everything a returning user missed is sent, so this shows what the server retains
async function retained(roomId, sendAll) {
    const guest = await connect();
    const session = await join(guest, roomId);
    const marker = await ask(guest, 'send_message', { text: 'marker' });
    await sendAll();
    // Drop only now: slow uploads could outlast the short grace period
    drop(guest);
    return (await resume(await connect(), session, marker.messageId)).messages;
}

test('files evict old voice notes to stay within the room budget', async () => {
    const { host, created } = await createRoom();
    const messages = await retained(created.roomId, async () => {
        for (let i = 0; i < 6; i++) await ask(host, 'send_voice', voiceOf(1.9 * MB | 0));
        await ask(host, 'send_file', fileOf(7 * MB));
    });
    const total = messages.reduce((n, m) => n + (m.fileSize || m.audioSize || 0), 0);
    assert.ok(total <= 15 * MB, `retained ${total}`);
    assert.equal(messages.at(-1).type, 'file');
});

test('voice notes pushed out by files are released from the budget', async () => {
    const { host, created } = await createRoom();
    for (let i = 0; i < 7; i++) await ask(host, 'send_voice', voiceOf(1.9 * MB | 0));
    // Tiny files push all the voice notes past the 100-message cap
    for (let i = 0; i < 100; i++) await ask(host, 'send_file', fileOf(1));
    const messages = await retained(created.roomId, async () => {
        await ask(host, 'send_file', fileOf(6 * MB));
        await ask(host, 'send_file', fileOf(6 * MB));
    });
    assert.equal(messages.length, 2);
});

test('voice notes count towards the join history limit', async () => {
    const { host, created } = await createRoom();
    for (let i = 0; i < 5; i++) await ask(host, 'send_voice', voiceOf(1.5 * MB | 0));
    const joined = await join(await connect(), created.roomId);
    const bytes = joined.messages.reduce((n, m) => n + m.audioData.length, 0);
    assert.ok(joined.messages.length > 0 && bytes <= 5 * MB, `history was ${bytes}`);
});
