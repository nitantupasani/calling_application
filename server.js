const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Server } = require('socket.io');
const { loadUsers } = require('./seed');

// Dev-only secret; replace via env for anything beyond local testing.
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-do-not-use-in-prod';
const PORT = process.env.PORT || 3000;

const users = loadUsers();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = users.find((u) => u.username === username);
  if (!user || !bcrypt.compareSync(password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const token = jwt.sign(
    { sub: user.id, username: user.username, name: user.name },
    JWT_SECRET,
    { expiresIn: '12h' }
  );
  res.json({ token, user: { id: user.id, username: user.username, name: user.name } });
});

const server = http.createServer(app);
const io = new Server(server);

// userId -> Set<socketId>
const onlineSockets = new Map();
// callId -> { callId, callerId, callerSocket, calleeId, calleeSocket, callType, state }
const calls = new Map();

io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth && socket.handshake.auth.token, JWT_SECRET);
    socket.user = { id: payload.sub, username: payload.username, name: payload.name };
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name });

function broadcastPresence() {
  io.emit('presence', { online: [...onlineSockets.keys()] });
}

function socketsOf(userId) {
  return [...(onlineSockets.get(userId) || [])]
    .map((id) => io.sockets.sockets.get(id))
    .filter(Boolean);
}

function userBusy(userId) {
  for (const c of calls.values()) {
    if (c.callerId === userId || c.calleeId === userId) return true;
  }
  return false;
}

io.on('connection', (socket) => {
  const uid = socket.user.id;
  if (!onlineSockets.has(uid)) onlineSockets.set(uid, new Set());
  onlineSockets.get(uid).add(socket.id);

  socket.emit('users', users.map(publicUser).filter((u) => u.id !== uid));
  broadcastPresence();

  socket.on('call:invite', ({ to, callType } = {}, ack) => {
    if (to === uid) return ack && ack({ error: 'offline' });
    const targetSockets = socketsOf(to);
    if (!users.some((u) => u.id === to) || targetSockets.length === 0) {
      return ack && ack({ error: 'offline' });
    }
    if (userBusy(to) || userBusy(uid)) return ack && ack({ error: 'busy' });

    const callId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const call = {
      callId,
      callerId: uid,
      callerSocket: socket.id,
      calleeId: to,
      calleeSocket: null,
      callType: callType === 'video' ? 'video' : 'audio',
      state: 'ringing',
    };
    calls.set(callId, call);
    targetSockets.forEach((s) =>
      s.emit('call:incoming', { callId, from: publicUser(socket.user), callType: call.callType })
    );
    ack && ack({ callId });

    // Safety cleanup if caller never cancels and callee never answers.
    setTimeout(() => {
      const c = calls.get(callId);
      if (c && c.state === 'ringing') {
        calls.delete(callId);
        socketsOf(c.calleeId).forEach((s) => s.emit('call:cancelled', { callId }));
        const cs = io.sockets.sockets.get(c.callerSocket);
        if (cs) cs.emit('call:rejected', { callId, reason: 'timeout' });
      }
    }, 45000);
  });

  socket.on('call:accept', ({ callId } = {}) => {
    const c = calls.get(callId);
    if (!c || c.calleeId !== uid || c.state !== 'ringing') return;
    c.state = 'active';
    c.calleeSocket = socket.id;
    // Other tabs of the callee stop ringing.
    socketsOf(uid).forEach((s) => {
      if (s.id !== socket.id) s.emit('call:cancelled', { callId });
    });
    const cs = io.sockets.sockets.get(c.callerSocket);
    if (cs) cs.emit('call:accepted', { callId });
  });

  socket.on('call:reject', ({ callId, reason } = {}) => {
    const c = calls.get(callId);
    if (!c || c.calleeId !== uid || c.state !== 'ringing') return;
    calls.delete(callId);
    socketsOf(uid).forEach((s) => {
      if (s.id !== socket.id) s.emit('call:cancelled', { callId });
    });
    const cs = io.sockets.sockets.get(c.callerSocket);
    if (cs) cs.emit('call:rejected', { callId, reason: reason || 'declined' });
  });

  socket.on('call:cancel', ({ callId } = {}) => {
    const c = calls.get(callId);
    if (!c || c.callerId !== uid) return;
    calls.delete(callId);
    socketsOf(c.calleeId).forEach((s) => s.emit('call:cancelled', { callId }));
  });

  socket.on('call:end', ({ callId } = {}) => {
    const c = calls.get(callId);
    if (!c || (c.callerId !== uid && c.calleeId !== uid)) return;
    calls.delete(callId);
    const otherSocketId = uid === c.callerId ? c.calleeSocket : c.callerSocket;
    const os = io.sockets.sockets.get(otherSocketId);
    if (os) os.emit('call:ended', { callId });
  });

  // Relay WebRTC signaling between the two pinned sockets of a call.
  for (const event of ['rtc:offer', 'rtc:answer', 'rtc:ice']) {
    socket.on(event, (payload) => {
      const c = payload && calls.get(payload.callId);
      if (!c) return;
      let targetSocketId = null;
      if (socket.id === c.callerSocket) targetSocketId = c.calleeSocket;
      else if (socket.id === c.calleeSocket) targetSocketId = c.callerSocket;
      const ts = io.sockets.sockets.get(targetSocketId);
      if (ts) ts.emit(event, payload);
    });
  }

  socket.on('disconnect', () => {
    const set = onlineSockets.get(uid);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) onlineSockets.delete(uid);
    }
    broadcastPresence();

    for (const [callId, c] of [...calls]) {
      if (c.callerSocket === socket.id || c.calleeSocket === socket.id) {
        calls.delete(callId);
        if (c.state === 'ringing' && c.callerSocket === socket.id) {
          socketsOf(c.calleeId).forEach((s) => s.emit('call:cancelled', { callId }));
        } else {
          const otherId = c.callerSocket === socket.id ? c.calleeSocket : c.callerSocket;
          const os = io.sockets.sockets.get(otherId);
          if (os) os.emit('call:ended', { callId });
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`LocalCall running at http://localhost:${PORT}`);
  console.log('Seed users: alice / bob / carol — password: password123');
});
