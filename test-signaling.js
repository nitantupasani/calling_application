/* Automated backend test: two fake clients run the full call handshake (no media). */
const { io } = require('socket.io-client');

const BASE = 'http://localhost:3000';

async function login(username, password) {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`login ${username} failed: ${res.status}`);
  return res.json();
}

function connect(token) {
  return new Promise((resolve, reject) => {
    const s = io(BASE, { auth: { token } });
    const t = setTimeout(() => reject(new Error('socket connect timeout')), 5000);
    s.on('connect', () => { clearTimeout(t); resolve(s); });
    s.on('connect_error', (err) => { clearTimeout(t); reject(err); });
  });
}

function waitFor(socket, event, ms = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    socket.once(event, (payload) => { clearTimeout(t); resolve(payload); });
  });
}

(async () => {
  // static frontend served
  const page = await fetch(BASE);
  if (!page.ok || !(await page.text()).includes('LocalCall')) throw new Error('frontend not served');
  console.log('frontend served at /');

  // auth
  const a = await login('alice', 'password123');
  const b = await login('bob', 'password123');
  console.log('login ok:', a.user.username, '+', b.user.username);

  const bad = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'wrong' }),
  });
  if (bad.status !== 401) throw new Error('bad password not rejected');
  console.log('bad password rejected (401)');

  const sa = await connect(a.token);
  const sb = await connect(b.token);
  console.log('sockets authenticated + connected');

  // unauthenticated socket rejected
  await connect('garbage-token').then(
    () => { throw new Error('unauthenticated socket was accepted'); },
    () => console.log('unauthenticated socket rejected')
  );

  // video call: invite -> incoming notification with type
  const incomingP = waitFor(sb, 'call:incoming');
  const inviteAck = await new Promise((r) => sa.emit('call:invite', { to: b.user.id, callType: 'video' }, r));
  if (!inviteAck.callId) throw new Error('invite failed: ' + JSON.stringify(inviteAck));
  const incoming = await incomingP;
  if (incoming.callType !== 'video' || incoming.from.username !== 'alice') {
    throw new Error('bad incoming payload: ' + JSON.stringify(incoming));
  }
  console.log('bob received call:incoming from alice, type =', incoming.callType);

  // accept
  const acceptedP = waitFor(sa, 'call:accepted');
  sb.emit('call:accept', { callId: incoming.callId });
  await acceptedP;
  console.log('alice received call:accepted');

  // offer / answer / ICE relay
  const offerP = waitFor(sb, 'rtc:offer');
  sa.emit('rtc:offer', { callId: incoming.callId, sdp: { type: 'offer', sdp: 'fake-offer' } });
  if ((await offerP).sdp.sdp !== 'fake-offer') throw new Error('offer not relayed');

  const answerP = waitFor(sa, 'rtc:answer');
  sb.emit('rtc:answer', { callId: incoming.callId, sdp: { type: 'answer', sdp: 'fake-answer' } });
  if ((await answerP).sdp.sdp !== 'fake-answer') throw new Error('answer not relayed');

  const iceP = waitFor(sb, 'rtc:ice');
  sa.emit('rtc:ice', { callId: incoming.callId, candidate: { candidate: 'fake-cand' } });
  await iceP;
  console.log('offer/answer/ICE relayed');

  // busy while in call
  const busyAck = await new Promise((r) => sa.emit('call:invite', { to: b.user.id, callType: 'audio' }, r));
  if (busyAck.error !== 'busy') throw new Error('busy check failed: ' + JSON.stringify(busyAck));
  console.log('busy rejection works');

  // hang up
  const endedP = waitFor(sb, 'call:ended');
  sa.emit('call:end', { callId: incoming.callId });
  await endedP;
  console.log('call:ended relayed');

  // audio call + decline
  const incoming2P = waitFor(sb, 'call:incoming');
  const inv2 = await new Promise((r) => sa.emit('call:invite', { to: b.user.id, callType: 'audio' }, r));
  const inc2 = await incoming2P;
  if (inc2.callType !== 'audio') throw new Error('audio call type not preserved');
  console.log('audio call type preserved in notification');

  const rejectedP = waitFor(sa, 'call:rejected');
  sb.emit('call:reject', { callId: inv2.callId, reason: 'declined' });
  const rej = await rejectedP;
  console.log('decline relayed, reason =', rej.reason);

  // offline target
  const offAck = await new Promise((r) => sa.emit('call:invite', { to: 3, callType: 'video' }, r));
  if (offAck.error !== 'offline') throw new Error('offline check failed');
  console.log('offline target rejected');

  console.log('\nALL SIGNALING TESTS PASSED');
  sa.close();
  sb.close();
  process.exit(0);
})().catch((err) => {
  console.error('TEST FAILED:', err.message);
  process.exit(1);
});
