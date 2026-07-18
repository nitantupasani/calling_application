# LocalCall — local audio/video call demo

Express + Socket.IO signaling + WebRTC (peer-to-peer media). JWT login, seeded users, in-memory state.

## Run

```
npm install
npm start        # http://localhost:3000
```

## Seed accounts

| username | password |
|----------|-------------|
| alice | password123 |
| bob | password123 |
| carol | password123 |

## Test a call locally

1. Tab 1: log in as `alice`.
2. Tab 2 (same browser is fine — sessions are per-tab): log in as `bob`.
3. In Alice's tab, click 📹 (video) or 📞 (audio) next to Bob.
4. Bob's tab rings and shows an incoming-call modal with the caller's name and call type. Accept or Decline.
5. Use headphones, or mute one side, to avoid echo when both tabs run on one machine.

## Automated signaling test (no browser, no camera)

```
npm start        # terminal 1
npm test         # terminal 2
```

Covers: login, bad password, socket auth, video/audio invite with call-type in the notification, accept, offer/answer/ICE relay, busy, decline, hang-up, offline target.

## Notes / limitations

- Works over plain HTTP on `localhost` (browsers exempt localhost from the secure-context rule for camera/mic).
- Testing from another device on the LAN requires HTTPS for `getUserMedia`.
- 1:1 calls only; in-memory state (server restart drops sessions and calls).
- Dev JWT secret hardcoded; media is P2P so no TURN server needed on one machine. Internet deployment would need TURN + real secrets.
