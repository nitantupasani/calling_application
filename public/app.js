/* LocalCall client: login, presence, call signaling, WebRTC media. */
const $ = (sel) => document.querySelector(sel);

const loginView = $('#login-view');
const mainView = $('#main-view');
const callView = $('#call-view');
const incomingModal = $('#incoming-modal');

const ICE_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const RING_TIMEOUT_MS = 30000;

let socket = null;
let me = null;
let contacts = [];
let onlineIds = new Set();

let call = null; // { callId, peer, callType, role: 'caller'|'callee', state }
let pc = null;
let localStream = null;
let pendingIce = [];
let inviting = false;
let ringTimer = null;
let callTimerInt = null;
let callStart = null;

/* ---------- helpers ---------- */
function showView(view) {
  [loginView, mainView, callView].forEach((v) => { v.hidden = v !== view; });
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function initials(name) {
  return name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
}

/* ---------- login ---------- */
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.hidden = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('#login-username').value.trim(),
        password: $('#login-password').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login failed');
    sessionStorage.setItem('token', data.token);
    sessionStorage.setItem('me', JSON.stringify(data.user));
    start(data.token, data.user);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

$('#logout-btn').addEventListener('click', () => {
  sessionStorage.clear();
  location.reload();
});

/* ---------- socket setup ---------- */
function start(token, user) {
  me = user;
  $('#me-name').textContent = user.name;
  showView(mainView);

  if ('Notification' in window && Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch { /* optional */ }
  }

  socket = io({ auth: { token } });

  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') {
      sessionStorage.clear();
      location.reload();
    }
  });

  socket.on('users', (list) => { contacts = list; renderUsers(); });
  socket.on('presence', ({ online }) => { onlineIds = new Set(online); renderUsers(); });

  socket.on('call:incoming', onIncoming);
  socket.on('call:cancelled', onCancelled);
  socket.on('call:accepted', onAccepted);
  socket.on('call:rejected', onRejected);
  socket.on('call:ended', onEnded);
  socket.on('rtc:offer', onOffer);
  socket.on('rtc:answer', onAnswer);
  socket.on('rtc:ice', onIce);
}

function renderUsers() {
  const ul = $('#user-list');
  ul.innerHTML = '';
  for (const u of contacts) {
    const online = onlineIds.has(u.id);
    const li = document.createElement('li');
    li.className = 'user-row';
    li.innerHTML = `
      <div class="avatar">${initials(u.name)}</div>
      <div class="user-info">
        <div class="user-name">${u.name}</div>
        <div class="user-status ${online ? 'on' : ''}">${online ? 'online' : 'offline'}</div>
      </div>
      <div class="user-actions">
        <button class="btn call-btn" data-type="audio" ${online ? '' : 'disabled'} title="Audio call">📞</button>
        <button class="btn call-btn" data-type="video" ${online ? '' : 'disabled'} title="Video call">📹</button>
      </div>`;
    li.querySelectorAll('.call-btn').forEach((btn) => {
      btn.addEventListener('click', () => startCall(u, btn.dataset.type));
    });
    ul.appendChild(li);
  }
}

/* ---------- outgoing call ---------- */
function getMedia(callType) {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: callType === 'video',
  });
}

async function startCall(user, callType) {
  if (call || inviting) return;
  inviting = true;
  let stream;
  try {
    stream = await getMedia(callType);
  } catch (err) {
    inviting = false;
    toast(`Mic/camera unavailable: ${err.name || err.message}`);
    return;
  }
  socket.emit('call:invite', { to: user.id, callType }, (resp) => {
    inviting = false;
    if (!resp || resp.error) {
      stream.getTracks().forEach((t) => t.stop());
      toast(resp && resp.error === 'busy' ? `${user.name} is busy` : `${user.name} is offline`);
      return;
    }
    localStream = stream;
    call = { callId: resp.callId, peer: user, callType, role: 'caller', state: 'outgoing' };
    openCallUI(`Calling ${user.name}…`);
    ringTimer = setTimeout(() => {
      if (call && call.state === 'outgoing') {
        socket.emit('call:cancel', { callId: call.callId });
        endLocal('No answer');
      }
    }, RING_TIMEOUT_MS);
  });
}

/* ---------- incoming call ---------- */
function onIncoming({ callId, from, callType }) {
  if (call) {
    socket.emit('call:reject', { callId, reason: 'busy' });
    return;
  }
  call = { callId, peer: from, callType, role: 'callee', state: 'incoming' };
  $('#incoming-name').textContent = from.name;
  $('#incoming-type').textContent = callType === 'video' ? 'Incoming video call' : 'Incoming audio call';
  $('#incoming-icon').textContent = callType === 'video' ? '📹' : '📞';
  incomingModal.hidden = false;
  startRingtone();
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(`${from.name} — incoming ${callType} call`); } catch { /* optional */ }
  }
}

$('#accept-btn').addEventListener('click', async () => {
  if (!call || call.state !== 'incoming') return;
  stopRingtone();
  incomingModal.hidden = true;
  try {
    localStream = await getMedia(call.callType);
  } catch (err) {
    socket.emit('call:reject', { callId: call.callId, reason: 'media-failed' });
    resetCallState();
    toast(`Mic/camera unavailable: ${err.name || err.message}`);
    return;
  }
  createPeer();
  call.state = 'connecting';
  socket.emit('call:accept', { callId: call.callId });
  openCallUI('Connecting…');
});

$('#decline-btn').addEventListener('click', () => {
  if (!call || call.state !== 'incoming') return;
  stopRingtone();
  incomingModal.hidden = true;
  socket.emit('call:reject', { callId: call.callId, reason: 'declined' });
  resetCallState();
});

/* ---------- signaling events ---------- */
function onCancelled({ callId }) {
  if (!call || call.callId !== callId) return;
  const name = call.peer.name;
  endLocal(call.state === 'incoming' ? `Missed call from ${name}` : 'Call ended');
}

function onRejected({ callId, reason }) {
  if (!call || call.callId !== callId) return;
  const name = call.peer.name;
  endLocal(
    reason === 'busy' ? `${name} is busy`
      : reason === 'timeout' ? 'No answer'
      : `${name} declined`
  );
}

function onEnded({ callId }) {
  if (!call || call.callId !== callId) return;
  endLocal('Call ended');
}

async function onAccepted({ callId }) {
  if (!call || call.callId !== callId || call.role !== 'caller') return;
  clearTimeout(ringTimer);
  ringTimer = null;
  call.state = 'connecting';
  setCallStatus('Connecting…');
  createPeer();
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('rtc:offer', { callId, sdp: offer });
}

/* ---------- WebRTC ---------- */
function createPeer() {
  pc = new RTCPeerConnection(ICE_CONFIG);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.onicecandidate = (e) => {
    if (e.candidate && call) socket.emit('rtc:ice', { callId: call.callId, candidate: e.candidate });
  };
  pc.ontrack = (e) => {
    const remote = $('#remote-media');
    if (remote.srcObject !== e.streams[0]) remote.srcObject = e.streams[0];
    if (call && call.state !== 'active') {
      call.state = 'active';
      startCallTimer();
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc && pc.connectionState === 'failed' && call) {
      socket.emit('call:end', { callId: call.callId });
      endLocal('Connection failed');
    }
  };
}

async function onOffer({ callId, sdp }) {
  if (!call || call.callId !== callId || !pc) return;
  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  await flushPendingIce();
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  socket.emit('rtc:answer', { callId, sdp: answer });
}

async function onAnswer({ callId, sdp }) {
  if (!call || call.callId !== callId || !pc) return;
  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  await flushPendingIce();
}

async function onIce({ callId, candidate }) {
  if (!call || call.callId !== callId) return;
  if (pc && pc.remoteDescription) {
    try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch { /* stale */ }
  } else {
    pendingIce.push(candidate);
  }
}

async function flushPendingIce() {
  for (const c of pendingIce) {
    try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch { /* stale */ }
  }
  pendingIce = [];
}

/* ---------- call UI ---------- */
function openCallUI(status) {
  const isVideo = call.callType === 'video';
  $('#call-peer-name').textContent = call.peer.name;
  setCallStatus(status);
  $('#peer-avatar').textContent = initials(call.peer.name);
  $('#audio-card').hidden = isVideo;
  $('#local-media').hidden = !isVideo;
  $('#remote-media').classList.toggle('audio-only', !isVideo);
  $('#cam-btn').hidden = !isVideo;
  $('#mute-btn').textContent = '🎤';
  $('#mute-btn').classList.remove('off');
  $('#cam-btn').textContent = '📹';
  $('#cam-btn').classList.remove('off');
  $('#local-media').srcObject = isVideo ? localStream : null;
  showView(callView);
}

function setCallStatus(text) {
  $('#call-status').textContent = text;
}

function startCallTimer() {
  callStart = Date.now();
  clearInterval(callTimerInt);
  setCallStatus('00:00');
  callTimerInt = setInterval(() => {
    const s = Math.floor((Date.now() - callStart) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    setCallStatus(`${mm}:${ss}`);
  }, 1000);
}

$('#mute-btn').addEventListener('click', () => {
  if (!localStream) return;
  const tracks = localStream.getAudioTracks();
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  tracks.forEach((t) => { t.enabled = enabled; });
  $('#mute-btn').textContent = enabled ? '🎤' : '🔇';
  $('#mute-btn').classList.toggle('off', !enabled);
});

$('#cam-btn').addEventListener('click', () => {
  if (!localStream) return;
  const tracks = localStream.getVideoTracks();
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  tracks.forEach((t) => { t.enabled = enabled; });
  $('#cam-btn').textContent = enabled ? '📹' : '🚫';
  $('#cam-btn').classList.toggle('off', !enabled);
});

$('#hangup-btn').addEventListener('click', () => {
  if (!call) return;
  if (call.role === 'caller' && call.state === 'outgoing') {
    socket.emit('call:cancel', { callId: call.callId });
    endLocal('Call cancelled');
  } else {
    socket.emit('call:end', { callId: call.callId });
    endLocal('Call ended');
  }
});

/* ---------- teardown ---------- */
function resetCallState() {
  clearTimeout(ringTimer);
  ringTimer = null;
  clearInterval(callTimerInt);
  callTimerInt = null;
  callStart = null;
  pendingIce = [];
  if (pc) {
    try { pc.close(); } catch { /* already closed */ }
    pc = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  call = null;
}

function endLocal(msg) {
  stopRingtone();
  incomingModal.hidden = true;
  $('#remote-media').srcObject = null;
  $('#local-media').srcObject = null;
  resetCallState();
  showView(mainView);
  if (msg) toast(msg);
}

/* ---------- ringtone (WebAudio, no asset files) ---------- */
let ringCtx = null;
let ringInterval = null;
function startRingtone() {
  try {
    ringCtx = new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => {
      if (!ringCtx) return;
      const t = ringCtx.currentTime;
      [0, 0.45].forEach((offset) => {
        const o = ringCtx.createOscillator();
        const g = ringCtx.createGain();
        o.type = 'sine';
        o.frequency.value = 620;
        g.gain.setValueAtTime(0.0001, t + offset);
        g.gain.exponentialRampToValueAtTime(0.15, t + offset + 0.03);
        g.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.35);
        o.connect(g).connect(ringCtx.destination);
        o.start(t + offset);
        o.stop(t + offset + 0.4);
      });
    };
    beep();
    ringInterval = setInterval(beep, 2000);
  } catch { /* audio optional */ }
}
function stopRingtone() {
  clearInterval(ringInterval);
  ringInterval = null;
  if (ringCtx) {
    ringCtx.close().catch(() => {});
    ringCtx = null;
  }
}

/* ---------- boot ---------- */
(function boot() {
  const token = sessionStorage.getItem('token');
  const saved = sessionStorage.getItem('me');
  if (token && saved) {
    start(token, JSON.parse(saved));
  } else {
    showView(loginView);
  }
})();
