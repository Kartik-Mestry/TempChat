const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);

// 16MB max buffer to accommodate 8MB raw files + base64 encoding overhead (~11MB) + envelope
const io = new Server(server, {
    maxHttpBufferSize: 16 * 1024 * 1024
});

const PORT = process.env.PORT || 3000;

// Maximum attachment storage retained in RAM per room (15MB)
const MAX_ROOM_ATTACHMENT_BYTES = 15 * 1024 * 1024;
// Maximum history payload sent on join_room (5MB)
const MAX_HISTORY_BYTES = 5 * 1024 * 1024;
const MAX_ROOM_MESSAGES = 100;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_VOICE_BYTES = 2 * 1024 * 1024;
// How long a dropped user keeps their place in the room before being removed
const RECONNECT_GRACE_MS = parseInt(process.env.RECONNECT_GRACE_MS, 10) || 30000;

// In-memory data store only - zero persistence for privacy
// Map<roomId, { id, hostId, hostName, createdAt, ttlMs, expiresAt, participants: Map<userId, user>, sessions: Map<userId, { token, socketId, graceTimer }>, messages: [], attachmentBytes: number }>
const rooms = new Map();

// Random Room ID generator with cryptographic randomness
const ADJECTIVES = ['silent', 'swift', 'amber', 'cosmic', 'hidden', 'neon', 'quiet', 'shadow', 'solar', 'velvet', 'wild', 'frost', 'ghost', 'mystic'];
const NOUNS = ['fox', 'haven', 'whisper', 'spark', 'echo', 'breeze', 'falcon', 'nebula', 'rift', 'orbit', 'pulse', 'beacon', 'ember', 'vortex'];

function generateRoomId() {
    let id;
    do {
        const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
        const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
        // 6 hex characters = 16.7 million combinations per word pair, making brute-force discovery practically impossible
        const token = crypto.randomBytes(3).toString('hex');
        id = `${adj}-${noun}-${token}`;
    } while (rooms.has(id));
    return id;
}

// Color and string sanitizers
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
function sanitizeColor(color, fallback = '#6366f1') {
    if (typeof color === 'string' && HEX_COLOR_REGEX.test(color)) {
        return color.toLowerCase();
    }
    return fallback;
}

function escapeHtml(str) {
    if (typeof str !== 'string') return '';
    return str.slice(0, 4000);
}

// Safe acknowledgment callback helper
function safeAck(callback, data) {
    if (typeof callback === 'function') {
        try {
            callback(data);
        } catch (err) {
            console.error('[Ack Error]', err.message);
        }
    }
}

// Validate a base64 data URL and measure its real decoded size. Returns null if malformed.
function measureDataUrl(dataUrl, requiredPrefix) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(requiredPrefix)) return null;
    const marker = ';base64,';
    const markerIdx = dataUrl.slice(0, 200).indexOf(marker);
    if (markerIdx === -1) return null;
    const base64 = dataUrl.slice(markerIdx + marker.length);
    if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
    const padding = base64.endsWith('==') ? 2 : (base64.endsWith('=') ? 1 : 0);
    return base64.length / 4 * 3 - padding;
}

function attachmentSize(msg) {
    return msg.fileSize || msg.audioSize || 0;
}

// Store a message, evicting old ones to respect the room's attachment and message limits
function storeMessage(room, msg) {
    const size = attachmentSize(msg);
    while (size > 0 && room.attachmentBytes + size > MAX_ROOM_ATTACHMENT_BYTES) {
        const oldestIdx = room.messages.findIndex(m => attachmentSize(m) > 0);
        if (oldestIdx === -1) break;
        const [oldest] = room.messages.splice(oldestIdx, 1);
        room.attachmentBytes -= attachmentSize(oldest);
    }
    room.messages.push(msg);
    room.attachmentBytes += size;
    if (room.messages.length > MAX_ROOM_MESSAGES) {
        room.attachmentBytes -= attachmentSize(room.messages.shift());
    }
}

// Most recent messages, bounded to prevent client DoS
function recentHistory(room) {
    const history = [];
    let historyBytes = 0;
    for (let i = room.messages.length - 1; i >= 0 && history.length < 50; i--) {
        const msg = room.messages[i];
        const msgBytes = (msg.fileData || msg.audioData || msg.text || '').length;
        if (historyBytes + msgBytes > MAX_HISTORY_BYTES) break;
        history.unshift(msg);
        historyBytes += msgBytes;
    }
    return history;
}

// Register a user in a room. The token is private to them and lets them resume after a drop.
function addParticipant(room, socket, user) {
    const token = crypto.randomBytes(24).toString('hex');
    room.participants.set(user.id, user);
    room.sessions.set(user.id, { token, socketId: socket.id, graceTimer: null });
    socket.join(room.id);
    return token;
}

// Client-generated id, echoed back so the sender can tell whether a message got through
function sanitizeClientId(clientId) {
    return typeof clientId === 'string' ? clientId.slice(0, 64) : undefined;
}

// Room destruction helper with explicit channel removal
function destroyRoom(roomId, eventName = 'room_expired', payload = {}) {
    const room = rooms.get(roomId);
    if (!room) return;

    io.to(roomId).emit(eventName, payload);
    // Explicitly unsubscribe all sockets from the Socket.IO channel
    io.in(roomId).socketsLeave(roomId);
    for (const session of room.sessions.values()) clearTimeout(session.graceTimer);
    rooms.delete(roomId);
    console.log(`[Room Event] Room destroyed (${eventName}).`);
}

// Real-time room expiration check
function isRoomActive(room) {
    if (!room) return false;
    if (room.expiresAt && Date.now() > room.expiresAt) {
        destroyRoom(room.id, 'room_expired', { message: 'This temporary room has reached its time limit and expired.' });
        return false;
    }
    return true;
}

// Serve static assets with no-cache headers to prevent stale CSS/JS
app.use(express.static(path.join(__dirname, 'public'), {
    etag: false,
    maxAge: 0,
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
}));

// Check if a room exists (strict against expired rooms)
app.get('/api/room/:roomId', (req, res) => {
    const roomId = (req.params.roomId || '').trim().toLowerCase();
    const room = rooms.get(roomId);
    if (!room || !isRoomActive(room)) {
        return res.status(404).json({ exists: false, message: 'Room not found or expired.' });
    }
    return res.json({
        exists: true,
        participantCount: room.participants.size,
        createdAt: room.createdAt,
        expiresAt: room.expiresAt
    });
});

// Periodic garbage collection for expired rooms
setInterval(() => {
    const now = Date.now();
    for (const [roomId, room] of rooms.entries()) {
        if (room.expiresAt && now > room.expiresAt) {
            destroyRoom(roomId, 'room_expired', { message: 'This temporary room has reached its time limit and expired.' });
        }
    }
}, 15000);

// Socket handling
io.on('connection', (socket) => {
    let currentRoomId = null;
    let currentUser = null;

    // Create Room
    socket.on('create_room', (payload, callback) => {
        try {
            if (!payload || typeof payload !== 'object') {
                return safeAck(callback, { success: false, message: 'Invalid payload' });
            }

            // Clean up any previous active room session for this socket
            if (currentRoomId) {
                handleUserExit(currentRoomId, currentUser);
                currentRoomId = null;
                currentUser = null;
            }

            const cleanName = (typeof payload.username === 'string' ? payload.username : 'Host').trim().slice(0, 24) || 'Host';
            const safeColor = sanitizeColor(payload.avatarColor, '#ff6b35');
            const ttl = parseInt(payload.ttlMinutes, 10) || 60;
            const ttlMs = Math.min(Math.max(ttl, 5), 1440) * 60 * 1000;
            const roomId = generateRoomId();

            const userId = crypto.randomUUID();
            const room = {
                id: roomId,
                hostId: userId,
                hostName: cleanName,
                createdAt: Date.now(),
                ttlMs: ttlMs,
                expiresAt: Date.now() + ttlMs,
                participants: new Map(),
                sessions: new Map(),
                messages: [],
                attachmentBytes: 0
            };

            const user = {
                id: userId,
                username: cleanName,
                avatarColor: safeColor,
                isHost: true,
                joinedAt: Date.now()
            };

            rooms.set(roomId, room);
            const token = addParticipant(room, socket, user);

            currentRoomId = roomId;
            currentUser = user;

            console.log('[Room Event] New room created');

            safeAck(callback, {
                success: true,
                roomId: roomId,
                user: user,
                token: token,
                expiresAt: room.expiresAt,
                participants: Array.from(room.participants.values())
            });
        } catch (err) {
            console.error('[Create Room Error]', err.message);
            safeAck(callback, { success: false, message: 'Could not create room' });
        }
    });

    // Join Room
    socket.on('join_room', (payload, callback) => {
        try {
            if (!payload || typeof payload !== 'object') {
                return safeAck(callback, { success: false, message: 'Invalid payload' });
            }

            // Clean up any previous active room session for this socket
            if (currentRoomId) {
                handleUserExit(currentRoomId, currentUser);
                currentRoomId = null;
                currentUser = null;
            }

            const cleanRoomId = (typeof payload.roomId === 'string' ? payload.roomId : '').trim().toLowerCase();
            const cleanName = (typeof payload.username === 'string' ? payload.username : 'Guest').trim().slice(0, 24) || 'Guest';
            const safeColor = sanitizeColor(payload.avatarColor, '#ffffff');

            const room = rooms.get(cleanRoomId);
            if (!room || !isRoomActive(room)) {
                return safeAck(callback, { success: false, message: 'Room not found or has already expired.' });
            }

            const user = {
                id: crypto.randomUUID(),
                username: cleanName,
                avatarColor: safeColor,
                isHost: false,
                joinedAt: Date.now()
            };

            const token = addParticipant(room, socket, user);
            currentRoomId = cleanRoomId;
            currentUser = user;

            // Notify everyone else in the room
            socket.to(cleanRoomId).emit('user_joined', {
                user: user,
                message: `${user.username} joined the chat.`,
                participants: Array.from(room.participants.values())
            });

            console.log('[Room Event] User joined room');

            safeAck(callback, {
                success: true,
                roomId: room.id,
                user: user,
                token: token,
                expiresAt: room.expiresAt,
                participants: Array.from(room.participants.values()),
                messages: recentHistory(room)
            });
        } catch (err) {
            console.error('[Join Room Error]', err.message);
            safeAck(callback, { success: false, message: 'Could not join room' });
        }
    });

    // Resume a session after the connection dropped
    socket.on('resume_room', (payload, callback) => {
        const { roomId, userId, token, lastMessageId } = payload && typeof payload === 'object' ? payload : {};
        const room = rooms.get(roomId);
        const session = room && isRoomActive(room) ? room.sessions.get(userId) : null;
        if (!session || session.token !== token) {
            return safeAck(callback, { success: false, message: 'This room is no longer available.' });
        }

        if (currentRoomId && currentUser.id !== userId) {
            handleUserExit(currentRoomId, currentUser);
        }

        clearTimeout(session.graceTimer);
        session.graceTimer = null;
        const oldSocketId = session.socketId;
        session.socketId = socket.id;
        currentRoomId = room.id;
        currentUser = room.participants.get(userId);
        socket.join(room.id);
        // The old connection may be dead without the server having noticed yet
        if (oldSocketId !== socket.id) io.sockets.sockets.get(oldSocketId)?.disconnect(true);

        const lastSeenIdx = room.messages.findIndex(m => m.id === lastMessageId);
        safeAck(callback, {
            success: true,
            user: currentUser,
            expiresAt: room.expiresAt,
            participants: Array.from(room.participants.values()),
            messages: lastSeenIdx === -1 ? recentHistory(room) : room.messages.slice(lastSeenIdx + 1),
            reactions: Object.fromEntries(room.messages.map(m => [m.id, m.reactions]))
        });
    });

    // Send Message
    socket.on('send_message', (payload, callback) => {
        if (!payload || typeof payload !== 'object') {
            return safeAck(callback, { success: false, message: 'Invalid payload' });
        }

        if (!currentRoomId || !currentUser) {
            return safeAck(callback, { success: false, message: 'Not in a room' });
        }

        const room = rooms.get(currentRoomId);
        if (!room || !isRoomActive(room)) {
            return safeAck(callback, { success: false, message: 'Room does not exist or expired' });
        }

        const safeText = escapeHtml(payload.text).trim();
        if (!safeText) {
            return safeAck(callback, { success: false, message: 'Empty message' });
        }

        let safeReplyTo = null;
        if (payload.replyTo && typeof payload.replyTo === 'object') {
            safeReplyTo = {
                id: String(payload.replyTo.id || '').slice(0, 100),
                senderName: escapeHtml(String(payload.replyTo.senderName || '')).slice(0, 24),
                text: escapeHtml(String(payload.replyTo.text || '')).slice(0, 120)
            };
        }

        const messageData = {
            id: crypto.randomUUID(),
            clientId: sanitizeClientId(payload.clientId),
            type: 'text',
            sender: {
                id: currentUser.id,
                username: currentUser.username,
                avatarColor: currentUser.avatarColor,
                isHost: currentUser.isHost
            },
            text: safeText,
            replyTo: safeReplyTo,
            reactions: {},
            timestamp: Date.now()
        };

        storeMessage(room, messageData);

        io.to(currentRoomId).emit('new_message', messageData);
        safeAck(callback, { success: true, messageId: messageData.id });
    });

    // Send Voice Note (Push-to-Talk)
    socket.on('send_voice', (payload, callback) => {
        if (!payload || typeof payload !== 'object') {
            return safeAck(callback, { success: false, message: 'Invalid payload' });
        }

        if (!currentRoomId || !currentUser) {
            return safeAck(callback, { success: false, message: 'Not in a room' });
        }

        const room = rooms.get(currentRoomId);
        if (!room || !isRoomActive(room)) {
            return safeAck(callback, { success: false, message: 'Room does not exist or expired' });
        }

        const audioData = payload.audioData;
        const audioSize = measureDataUrl(audioData, 'data:audio/');
        if (audioSize === null) {
            return safeAck(callback, { success: false, message: 'Invalid audio format' });
        }
        if (audioSize <= 0 || audioSize > MAX_VOICE_BYTES) {
            return safeAck(callback, { success: false, message: 'Audio must be under 2MB' });
        }

        const duration = Math.min(Math.max(parseFloat(payload.duration) || 0, 0.5), 35);

        let safeReplyTo = null;
        if (payload.replyTo && typeof payload.replyTo === 'object') {
            safeReplyTo = {
                id: String(payload.replyTo.id || '').slice(0, 100),
                senderName: escapeHtml(String(payload.replyTo.senderName || '')).slice(0, 24),
                text: escapeHtml(String(payload.replyTo.text || '')).slice(0, 120)
            };
        }

        const messageData = {
            id: crypto.randomUUID(),
            clientId: sanitizeClientId(payload.clientId),
            type: 'voice',
            sender: {
                id: currentUser.id,
                username: currentUser.username,
                avatarColor: currentUser.avatarColor,
                isHost: currentUser.isHost
            },
            audioData: audioData,
            duration: duration,
            audioSize: audioSize,
            replyTo: safeReplyTo,
            reactions: {},
            timestamp: Date.now()
        };

        storeMessage(room, messageData);

        io.to(currentRoomId).emit('new_message', messageData);
        safeAck(callback, { success: true, messageId: messageData.id });
    });

    // Toggle Reaction on a message
    const ALLOWED_EMOJIS = ['🔥', '👍', '❤️', '😂'];
    socket.on('toggle_reaction', (payload, callback) => {
        if (!payload || typeof payload !== 'object' || !currentRoomId || !currentUser) return;
        const room = rooms.get(currentRoomId);
        if (!room || !isRoomActive(room)) return;

        const messageId = String(payload.messageId || '');
        const emoji = String(payload.emoji || '');
        if (!ALLOWED_EMOJIS.includes(emoji)) return;

        const targetMsg = room.messages.find(m => m.id === messageId);
        if (!targetMsg) return;

        if (!targetMsg.reactions) targetMsg.reactions = {};
        if (!Array.isArray(targetMsg.reactions[emoji])) {
            targetMsg.reactions[emoji] = [];
        }

        const userIdx = targetMsg.reactions[emoji].indexOf(currentUser.username);
        if (userIdx > -1) {
            targetMsg.reactions[emoji].splice(userIdx, 1);
            if (targetMsg.reactions[emoji].length === 0) {
                delete targetMsg.reactions[emoji];
            }
        } else {
            targetMsg.reactions[emoji].push(currentUser.username);
        }

        io.to(currentRoomId).emit('reaction_updated', {
            messageId: messageId,
            reactions: targetMsg.reactions
        });

        safeAck(callback, { success: true, reactions: targetMsg.reactions });
    });

    // Send File / Image
    socket.on('send_file', (payload, callback) => {
        if (!payload || typeof payload !== 'object') {
            return safeAck(callback, { success: false, message: 'Invalid payload' });
        }

        if (!currentRoomId || !currentUser) {
            return safeAck(callback, { success: false, message: 'Not in a room' });
        }

        const room = rooms.get(currentRoomId);
        if (!room || !isRoomActive(room)) {
            return safeAck(callback, { success: false, message: 'Room does not exist or expired' });
        }

        const fileData = payload.fileData;
        const fileSize = measureDataUrl(fileData, 'data:');
        if (fileSize === null) {
            return safeAck(callback, { success: false, message: 'Invalid file data format' });
        }
        if (fileSize <= 0 || fileSize > MAX_FILE_BYTES) {
            return safeAck(callback, { success: false, message: 'File must be between 1 byte and 8MB' });
        }

        const rawFileType = typeof payload.fileType === 'string' ? payload.fileType.toLowerCase() : 'application/octet-stream';
        // Sanitize MIME type
        const safeFileType = /^[a-z0-9\-\.\/]+$/.test(rawFileType) ? rawFileType.slice(0, 50) : 'application/octet-stream';
        const safeFileName = escapeHtml(payload.fileName).slice(0, 100) || 'attachment';

        let safeReplyTo = null;
        if (payload.replyTo && typeof payload.replyTo === 'object') {
            safeReplyTo = {
                id: String(payload.replyTo.id || '').slice(0, 100),
                senderName: escapeHtml(String(payload.replyTo.senderName || '')).slice(0, 24),
                text: escapeHtml(String(payload.replyTo.text || '')).slice(0, 120)
            };
        }

        const messageData = {
            id: crypto.randomUUID(),
            clientId: sanitizeClientId(payload.clientId),
            type: 'file',
            sender: {
                id: currentUser.id,
                username: currentUser.username,
                avatarColor: currentUser.avatarColor,
                isHost: currentUser.isHost
            },
            fileName: safeFileName,
            fileType: safeFileType,
            fileData: fileData,
            fileSize: fileSize,
            replyTo: safeReplyTo,
            reactions: {},
            timestamp: Date.now()
        };

        storeMessage(room, messageData);

        io.to(currentRoomId).emit('new_message', messageData);
        safeAck(callback, { success: true, messageId: messageData.id });
    });

    // Typing status
    socket.on('typing', (payload) => {
        if (!payload || typeof payload !== 'object' || !currentRoomId || !currentUser) return;
        socket.to(currentRoomId).emit('user_typing', {
            userId: currentUser.id,
            username: currentUser.username,
            isTyping: !!payload.isTyping
        });
    });

    // Host manually burns / deletes room
    socket.on('burn_room', (callback) => {
        if (!currentRoomId || !currentUser || !currentUser.isHost) {
            return safeAck(callback, { success: false, message: 'Only host can destroy this room.' });
        }

        destroyRoom(currentRoomId, 'room_burned', {
            message: 'The host has burned and destroyed this room. All data has been wiped.'
        });

        currentRoomId = null;
        currentUser = null;

        safeAck(callback, { success: true });
    });

    // Leave room
    socket.on('leave_room', () => {
        handleUserExit(currentRoomId, currentUser);
        currentRoomId = null;
        currentUser = null;
    });

    // Disconnect
    socket.on('disconnect', (reason) => {
        const roomId = currentRoomId;
        const user = currentUser;
        currentRoomId = null;
        currentUser = null;

        const session = rooms.get(roomId)?.sessions.get(user?.id);
        // Nothing to do if they left, or already resumed on a newer connection
        if (!session || session.socketId !== socket.id) return;

        if (reason === 'client namespace disconnect') {
            return handleUserExit(roomId, user);
        }

        // Connection lost: hold their place so they can resume
        io.to(roomId).emit('user_typing', { userId: user.id, username: user.username, isTyping: false });
        session.graceTimer = setTimeout(() => handleUserExit(roomId, user), RECONNECT_GRACE_MS);
    });
});

function handleUserExit(roomId, user) {
    const room = rooms.get(roomId);
    const session = room?.sessions.get(user?.id);
    if (!session) return;

    clearTimeout(session.graceTimer);
    room.sessions.delete(user.id);
    room.participants.delete(user.id);
    io.in(session.socketId).socketsLeave(roomId);

    io.to(roomId).emit('user_left', {
        userId: user.id,
        username: user.username,
        message: `${user.username} left the chat.`,
        participants: Array.from(room.participants.values())
    });

    if (room.participants.size === 0) {
        destroyRoom(roomId, 'room_expired', { message: 'All participants left. Room closed.' });
    } else if (room.hostId === user.id) {
        const nextHost = room.participants.values().next().value;
        if (nextHost) {
            nextHost.isHost = true;
            room.hostId = nextHost.id;
            room.hostName = nextHost.username;
            io.to(roomId).emit('host_changed', {
                newHost: nextHost,
                participants: Array.from(room.participants.values())
            });
            console.log('[Room Event] Host transferred to next participant');
        }
    }
}

server.listen(PORT, () => {
    console.log(`===============================================`);
    console.log(` TempChat server is live on http://localhost:${PORT}`);
    console.log(` Zero-persistence ephemeral chat engine running.`);
    console.log(`===============================================`);
});
