import assert from "node:assert/strict";
import test from "node:test";
import Hls, { Fragment } from "hls.js";
import { createRenderer } from "vue";
import { useWatchRoom } from "./composables/useWatchRoom.js";
import { clearMediaFailure, markMediaAvailable } from "./media-availability.js";

class RoomSocket extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  static latest = null;
  readyState = 0;
  sent = [];

  constructor() {
    super();
    RoomSocket.latest = this;
  }

  send(data) {
    const message = JSON.parse(data);
    this.sent.push(message);
    if (message.type === "clock-ping") this.receive({ ...message, type: "clock-pong", serverAt: Date.now() });
  }

  close() { this.readyState = RoomSocket.CLOSED; this.dispatchEvent(new Event("close")); }
  open() { this.readyState = RoomSocket.OPEN; this.dispatchEvent(new Event("open")); }
  receive(message) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
}

class PeerConnection extends EventTarget {
  static instances = [];
  connectionState = "new";
  iceConnectionState = "new";
  signalingState = "stable";
  senders = [];
  restarts = [];
  candidates = [];

  constructor(config) {
    super();
    this.config = config;
    PeerConnection.instances.push(this);
  }

  getSenders() { return this.senders; }
  addTrack(track) { this.senders.push({ track }); }
  async addIceCandidate(candidate) { this.candidates.push(candidate); }
  async setLocalDescription() {
    const type = this.signalingState === "have-remote-offer" ? "answer" : "offer";
    this.localDescription = { type, sdp: "v=0\r\n" };
    this.signalingState = type === "offer" ? "have-local-offer" : "stable";
  }
  async setRemoteDescription(description) {
    this.remoteDescription = description;
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
  }

  setState(state) {
    this.connectionState = state;
    this.iceConnectionState = state;
    this.dispatchEvent(new Event("iceconnectionstatechange"));
    this.dispatchEvent(new Event("connectionstatechange"));
  }

  close() { this.setState("closed"); }
  getStats() { return Promise.resolve(new Map()); }
  getConfiguration() { return this.config; }
  setConfiguration(config) { this.config = config; }
  restartIce() { this.restarts.push(this.config.iceServers); }
}

function testAudioStream() {
  const track = { id: crypto.randomUUID(), kind: "audio", stop() {}, applyConstraints: async () => {} };
  return { getTracks: () => [track], getAudioTracks: () => [track] };
}

class AudioContextMock {
  async resume() {}
  async close() {}
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createGain() { return { connect() {}, disconnect() {}, gain: { value: 1 } }; }
  createMediaStreamDestination() { return { stream: testAudioStream() }; }
}

function mountRoom(context, { origin = "https://watch.example.com", cryptoApi = globalThis.crypto } = {}) {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  RoomSocket.latest = null;
  PeerConnection.instances = [];
  const globals = {
    crypto: cryptoApi,
    document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
    window: new EventTarget(),
    location: new URL("/?room=ROOM", origin),
    navigator: { onLine: true, mediaDevices: { getUserMedia: async () => testAudioStream() } },
    history: { replaceState() {} },
    localStorage: { getItem: (key) => key === "watch-noise-suppression" ? "false" : null, setItem() {} },
    WebSocket: RoomSocket,
    HTMLMediaElement: { HAVE_FUTURE_DATA: 3 },
    AudioContext: AudioContextMock,
    RTCPeerConnection: PeerConnection,
  };
  const originals = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  let room;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
  const app = renderer.createApp({ setup() { room = useWatchRoom(); return () => null; } });
  app.mount({});
  context.after(() => {
    app.unmount();
    for (const [key, original] of Object.entries(originals)) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  });

  room.joinName.value = "Alice";
  return room;
}

async function joinTestRoom(room, clientId = "alice", options = {}) {
  await room.joinRoom();
  const socket = RoomSocket.latest;
  socket.open();
  acceptTestJoin(socket, false, clientId, options);
  return socket;
}

function acceptTestJoin(socket, resumed = false, clientId = "alice", options = {}) {
  const now = Date.now();
  socket.receive({
    type: "joined", clientId, hostId: "bob", roomId: "ROOM", resumeToken: "room-resume", resumed,
    members: [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }],
    state: { mediaUrl: "", paused: true, sequence: 0, serverTime: now, executeAt: now }, messages: [], ...options,
  });
}

function reportVoice(socket, peerId, voiceId, muted = false) {
  socket.receive({ type: "voice-state", peerId, enabled: Boolean(voiceId), muted, voiceId });
}

const cloudflareStun = { urls: ["stun:stun.cloudflare.com:3478"] };
async function joinPlaybackRoom(context, mediaUrl) {
  const room = mountRoom(context);
  const video = {
    currentTime: 0, duration: 30, paused: true, readyState: 3, bufferEnd: 0.5,
    get buffered() { return { length: 1, start: () => 0, end: () => this.bufferEnd }; },
    pause() { this.paused = true; },
    canPlayType() { return ""; },
    load() {},
    removeAttribute() {},
  };
  room.videoElement.value = video;
  const now = Date.now();
  const socket = await joinTestRoom(room, "bob", {
    members: [{ id: "bob", name: "Bob" }],
    state: { mediaUrl, paused: true, position: 0, sequence: 0, serverTime: now, executeAt: now },
  });
  const commands = () => socket.sent.filter(({ type }) => type === "sync-command").map(({ command }) => command);
  return { room, video, socket, commands };
}

test("a recovered HLS fragment resumes the playback request without a browser readiness event", async (context) => {
  const url = "https://media.example.com/recover.m3u8";
  markMediaAvailable(url);
  context.after(() => clearMediaFailure(url));
  let onAttach;
  const attached = new Promise((resolve) => { onAttach = resolve; });
  context.mock.method(Hls, "isSupported", () => true);
  context.mock.method(Hls.prototype, "loadSource", () => {});
  context.mock.method(Hls.prototype, "attachMedia", function () { onAttach(this); });
  const { room, video, socket, commands } = await joinPlaybackRoom(context, url);
  const controller = await attached;
  const frag = new Fragment("main", url);
  controller.trigger(Hls.Events.ERROR, { type: Hls.ErrorTypes.NETWORK_ERROR, fatal: false, url, error: new Error("Blocked by CORS") });
  assert.equal(room.toastVisible.value, false);

  room.togglePlay();
  assert.equal(room.waitingForPeers.value, true);
  socket.receive({ type: "sync-command", command: commands()[0] });
  controller.trigger(Hls.Events.FRAG_BUFFERED, { frag });
  assert.deepEqual(commands().map(({ paused }) => paused), [true]);

  video.bufferEnd = 5;
  controller.trigger(Hls.Events.FRAG_BUFFERED, { frag });
  assert.deepEqual(commands().map(({ paused }) => paused), [true, false]);
  assert.equal(room.waitingForPeers.value, false);
});

test("the host can retry playback from the current position while waiting for alignment", async (context) => {
  const { room, video, socket, commands } = await joinPlaybackRoom(context, "https://media.example.com/clip.mp4");
  room.togglePlay();
  room.togglePlay();
  assert.equal(commands().length, 1);
  socket.receive({ type: "sync-command", command: commands()[0] });
  video.currentTime = 2;
  video.bufferEnd = 5;
  room.handlePlaybackReady();
  assert.equal(room.waitingForPeers.value, true);

  room.togglePlay();
  assert.deepEqual(commands().map(({ paused, position }) => [paused, position]), [[true, 0], [false, 2]]);
  assert.equal(room.waitingForPeers.value, false);
});

const cloudflareIce = (username) => [cloudflareStun, { urls: ["turns:turn.cloudflare.com:443?transport=tcp"], username, credential: "temporary" }];

test("the first Cloudflare voice offers share a credential refresh and advertise expiry", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room, "alice", {
    turnProvider: "cloudflare", iceServersExpiresAt: Date.now() + 1000, iceServers: cloudflareIce("old"),
  });
  const requests = () => socket.sent.filter(({ type }) => type === "ice-servers");
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  assert.equal(requests().length, 0);
  reportVoice(socket, "bob", "bob-first");
  socket.receive({ type: "peer-joined", peer: { id: "charlie", name: "Charlie" } });
  reportVoice(socket, "charlie", "charlie-first");
  for (const peer of PeerConnection.instances) peer.dispatchEvent(new Event("negotiationneeded"));
  assert.equal(requests().length, 1);
  assert.equal(socket.sent.some(({ data }) => data?.description), false);

  const expiresAt = Date.now() + 3600000;
  const fresh = cloudflareIce("fresh");
  socket.receive({ type: "ice-servers", requestId: requests()[0].requestId, iceServers: fresh, iceServersExpiresAt: expiresAt });
  await new Promise(setImmediate);
  const offers = socket.sent.filter(({ data }) => data?.description?.type === "offer");
  assert.equal(offers.length, 2);
  assert.ok(offers.every(({ data }) => data.iceServersExpiresAt === expiresAt));
  assert.ok(PeerConnection.instances.every(({ config }) => config.iceServers[1].username === "fresh"));
});

test("a new TURN revision clears pending credentials and the retry delay for the next call", async (context) => {
  context.mock.method(console, "warn", () => {});
  const room = mountRoom(context);
  const settings = { turnProvider: "cloudflare", iceServers: [cloudflareStun], turnRevision: 1 };
  const socket = await joinTestRoom(room, "alice", settings);
  const requests = () => socket.sent.filter(({ type }) => type === "ice-servers");
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  reportVoice(socket, "bob", "bob-first");
  PeerConnection.instances.at(-1).dispatchEvent(new Event("negotiationneeded"));
  assert.equal(requests().length, 1);

  reportVoice(socket, "bob", null);
  socket.receive({ type: "turn-settings", ...settings, turnRevision: 2 });
  reportVoice(socket, "bob", "bob-second");
  const second = PeerConnection.instances.at(-1);
  second.dispatchEvent(new Event("negotiationneeded"));
  assert.equal(requests().length, 2);
  socket.receive({ type: "ice-servers", requestId: requests()[0].requestId, iceServers: cloudflareIce("obsolete"), iceServersExpiresAt: Date.now() + 3600000 });
  await new Promise(setImmediate);
  assert.equal(second.localDescription, undefined);
  assert.deepEqual(second.config.iceServers, [cloudflareStun]);
  socket.receive({ type: "ice-servers", requestId: requests()[1].requestId, error: "TURN unavailable" });
  await new Promise(setImmediate);
  assert.equal(second.localDescription.type, "offer");

  reportVoice(socket, "bob", null);
  socket.receive({ type: "turn-settings", ...settings, turnRevision: 3 });
  reportVoice(socket, "bob", "bob-third");
  const third = PeerConnection.instances.at(-1);
  third.dispatchEvent(new Event("negotiationneeded"));
  assert.equal(requests().length, 3);
  const fresh = cloudflareIce("current");
  socket.receive({ type: "ice-servers", requestId: requests()[2].requestId, iceServers: fresh, iceServersExpiresAt: Date.now() + 3600000 });
  await new Promise(setImmediate);
  assert.deepEqual(third.config.iceServers, fresh);
});

test("room resume keeps the Cloudflare lease only for an unchanged TURN revision", async (context) => {
  const room = mountRoom(context);
  const settings = { turnProvider: "cloudflare", iceServers: [cloudflareStun], turnRevision: 1 };
  const cached = cloudflareIce("cached");
  let socket = await joinTestRoom(room, "alice", { ...settings, iceServers: cached, iceServersExpiresAt: Date.now() + 3600000 });
  await room.toggleVoice();
  const resume = (delay, turnRevision) => {
    socket.close();
    context.mock.timers.tick(delay);
    socket = RoomSocket.latest;
    socket.open();
    acceptTestJoin(socket, true, "alice", { ...settings, turnRevision });
    reportVoice(socket, "alice", "alice-first");
    reportVoice(socket, "bob", "bob-first");
    return PeerConnection.instances.at(-1);
  };

  assert.deepEqual(resume(1000, 1).config.iceServers, cached);
  assert.deepEqual(resume(2000, 2).config.iceServers, [cloudflareStun]);
});

test("Cloudflare credential failure and rejected ICE configuration do not discard an incoming offer", async (context) => {
  context.mock.method(console, "warn", () => {});
  const room = mountRoom(context);
  const socket = await joinTestRoom(room, "bob", {
    turnProvider: "cloudflare", iceServersExpiresAt: 0, iceServers: [cloudflareStun],
  });
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  reportVoice(socket, "bob", "bob-first");
  socket.receive({ type: "peer-joined", peer: { id: "aaron", name: "Aaron" } });
  reportVoice(socket, "aaron", "aaron-first");
  const [first, second] = PeerConnection.instances;
  const requests = () => socket.sent.filter(({ type }) => type === "ice-servers");
  const offer = (from) => socket.receive({ type: "signal", from, data: {
    voicePair: `${from}-first/bob-first`, description: { type: "offer", sdp: "v=0\r\n" },
  } });
  offer("alice");
  offer("aaron");
  await new Promise(setImmediate);
  assert.equal(requests().length, 1);
  socket.receive({ type: "ice-servers", requestId: requests()[0].requestId, error: "TURN unavailable" });
  await new Promise(setImmediate);
  assert.equal(first.localDescription.type, "answer");
  assert.equal(second.localDescription.type, "answer");
  assert.deepEqual(first.config.iceServers, [cloudflareStun]);
  assert.equal(socket.sent.filter(({ data }) => data?.description?.type === "answer").length, 2);

  const currentTime = Date.now() + 16000;
  context.mock.method(Date, "now", () => currentTime);
  context.mock.method(first, "setConfiguration", () => { throw new Error("configuration rejected"); });
  socket.receive({ type: "signal", from: "alice", data: {
    voicePair: "alice-first/bob-first", description: { type: "offer", sdp: "v=0\r\n" }, restart: true,
  } });
  await new Promise(setImmediate);
  assert.equal(requests().length, 2);
  socket.receive({ type: "ice-servers", requestId: requests()[1].requestId, iceServers: cloudflareIce("fresh"), iceServersExpiresAt: currentTime + 3600000 });
  await new Promise(setImmediate);
  assert.equal(socket.sent.filter(({ data }) => data?.description?.type === "answer").length, 3);
  assert.deepEqual(first.config.iceServers, [cloudflareStun]);
});

test("a live Cloudflare voice pair renews against either deadline with bounded retries", async (context) => {
  let currentTime = Date.now();
  context.mock.method(Date, "now", () => currentTime);
  const room = mountRoom(context);
  const expiry = currentTime + 120000;
  const socket = await joinTestRoom(room, "alice", {
    turnProvider: "cloudflare", iceServersExpiresAt: expiry, iceServers: cloudflareIce("old"),
  });
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  reportVoice(socket, "bob", "bob-first");
  const [peer] = PeerConnection.instances;
  peer.dispatchEvent(new Event("negotiationneeded"));
  await new Promise(setImmediate);
  const answer = (expiresAt) => socket.receive({ type: "signal", from: "bob", data: {
    voicePair: "alice-first/bob-first", description: { type: "answer", sdp: "v=0\r\n" }, iceServersExpiresAt: expiresAt,
  } });
  const remoteExpiry = currentTime + 90000;
  answer(remoteExpiry);
  await new Promise(setImmediate);
  peer.setState("connected");
  const requests = () => socket.sent.filter(({ type }) => type === "ice-servers");
  assert.equal(requests().length, 0);

  currentTime += 31000;
  context.mock.timers.tick(2000);
  await new Promise(setImmediate);
  assert.deepEqual(peer.restarts, [cloudflareIce("old")]);
  assert.equal(requests().length, 0);
  peer.dispatchEvent(new Event("negotiationneeded"));
  await new Promise(setImmediate);
  answer(remoteExpiry);
  await new Promise(setImmediate);
  context.mock.timers.tick(2000);
  assert.equal(peer.restarts.length, 1);

  currentTime += 30000;
  context.mock.timers.tick(2000);
  assert.equal(requests().length, 1);
  assert.equal(peer.restarts.length, 1);
  const nextExpiry = currentTime + 3600000;
  const fresh = cloudflareIce("fresh");
  socket.receive({ type: "ice-servers", requestId: requests()[0].requestId, iceServers: fresh, iceServersExpiresAt: nextExpiry });
  await new Promise(setImmediate);
  assert.deepEqual(peer.restarts, [cloudflareIce("old"), fresh]);
  peer.dispatchEvent(new Event("negotiationneeded"));
  await new Promise(setImmediate);
  const offer = socket.sent.findLast(({ data }) => data?.description?.type === "offer");
  assert.equal(offer.data.iceServersExpiresAt, nextExpiry);
  assert.equal(offer.data.restart, true);
  answer(nextExpiry);
  await new Promise(setImmediate);
  context.mock.timers.tick(4000);
  assert.equal(requests().length, 1);
  assert.equal(peer.restarts.length, 2);
  assert.equal(PeerConnection.instances.length, 1);
});

test("all voice peers keep the same microphone track when noise suppression cannot load", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room);
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-voice");
  reportVoice(socket, "bob", "bob-voice");
  const [bob] = PeerConnection.instances;
  const track = bob.getSenders()[0].track;
  const stop = context.mock.method(track, "stop");
  const changing = room.toggleNoiseSuppression({ target: { checked: true } });
  socket.receive({ type: "peer-joined", peer: { id: "charlie", name: "Charlie" } });
  reportVoice(socket, "charlie", "charlie-voice");
  await changing;
  assert.equal(room.noiseSuppressionEnabled.value, false);
  assert.equal(stop.mock.callCount(), 0);
  for (const peer of PeerConnection.instances) assert.equal(peer.getSenders()[0].track, track);
  room.toggleVoice();
  assert.equal(stop.mock.callCount(), 1);
});

test("remote audio retry only clears the participants that started playing", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room);
  const audios = new Map();
  document.createElement = () => ({
    dataset: {}, remove() {}, allowed: false, attempts: 0,
    async play() {
      audios.set(this.dataset.peerId, this);
      this.attempts += 1;
      if (!this.allowed) throw new DOMException("Playback blocked", "NotAllowedError");
    },
  });
  socket.receive({ type: "peer-joined", peer: { id: "charlie", name: "Charlie" } });
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-voice");
  reportVoice(socket, "bob", "bob-voice");
  reportVoice(socket, "charlie", "charlie-voice");
  for (const peer of PeerConnection.instances) {
    peer.setState("connected");
    peer.dispatchEvent(Object.assign(new Event("track"), { streams: [testAudioStream()] }));
  }
  await new Promise(setImmediate);
  assert.equal(room.audioPlaybackBlocked.value, true);
  audios.get("bob").allowed = true;
  await room.resumeRemoteAudio();
  assert.equal(room.audioPlaybackBlocked.value, true);
  assert.equal(room.voiceStatus.value, "远端语音尚未播放");
  audios.get("charlie").allowed = true;
  await room.resumeRemoteAudio();
  assert.equal(room.audioPlaybackBlocked.value, false);
  assert.equal(audios.get("bob").attempts, 2);
  assert.equal(audios.get("charlie").attempts, 3);
});

test("member metrics use the actual local voice links and show partial failures in the room summary", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room);
  socket.receive({ type: "peer-joined", peer: { id: "charlie", name: "Charlie" } });
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-voice");
  reportVoice(socket, "bob", "bob-voice");
  reportVoice(socket, "charlie", "charlie-voice");
  const [bob, charlie] = PeerConnection.instances;
  const bobMember = room.memberList.value.find(({ id }) => id === "bob");
  const charlieMember = room.memberList.value.find(({ id }) => id === "charlie");
  const inbound = { id: "audio", type: "inbound-rtp", kind: "audio", packetsReceived: 100, packetsLost: 0 };
  const stats = [
    { id: "transport", type: "transport", selectedCandidatePairId: "pair" },
    { id: "pair", type: "candidate-pair", state: "succeeded", localCandidateId: "local", remoteCandidateId: "remote", currentRoundTripTime: 0.046 },
    { id: "local", type: "local-candidate", candidateType: "host", protocol: "udp" },
    { id: "remote", type: "remote-candidate", candidateType: "srflx", protocol: "udp" },
    inbound,
  ];
  context.mock.method(bob, "getStats", async () => new Map(stats.map((entry) => [entry.id, entry])));
  bob.setState("connected");
  await new Promise(setImmediate);
  inbound.packetsReceived = 195;
  inbound.packetsLost = 5;
  context.mock.timers.tick(2000);
  await new Promise(setImmediate);

  socket.receive({ type: "member-status", peerId: "bob", network: { connectionState: "failed", path: "relay", latencyMs: 400, packetLoss: 90 } });
  charlie.setState("failed");
  assert.equal(bobMember.network.connectionState, "failed");
  assert.deepEqual(room.getVoiceNetwork(bobMember), { connectionState: "connected", path: "direct", latencyMs: 46, packetLoss: 5 });
  assert.equal(room.networkLabel(bobMember), "P2P · 46 ms");
  assert.equal(room.networkTone(bobMember), "fair");
  assert.equal(room.networkLabel(charlieMember), "连接异常");
  assert.equal(room.voiceConnectionSummary.value.label, "部分语音连接异常");

  reportVoice(socket, "charlie", null);
  assert.equal(room.getVoiceNetwork(charlieMember), undefined);
  assert.equal(room.voiceConnectionSummary.value.label, "P2P · 46 ms");
});

test("an HTTP room stays joined when crypto.randomUUID is unavailable", async (context) => {
  const room = mountRoom(context, {
    origin: "http://192.168.0.2:4173",
    cryptoApi: { getRandomValues: crypto.getRandomValues.bind(crypto) },
  });
  const socket = await joinTestRoom(room);
  assert.equal(PeerConnection.instances.length, 0);
  assert.ok(socket.sent.some((message) => message.type === "clock-ping" && message.requestId));

  context.mock.timers.tick(7000);
  assert.equal(room.joined.value, true);
  assert.equal(room.connected.value, true);
  assert.equal(socket.readyState, RoomSocket.OPEN);
  assert.equal(RoomSocket.latest, socket);
  assert.equal(PeerConnection.instances.length, 0);
});

test("an unstable WebSocket stops retrying and can resume the room manually", async (context) => {
  const room = mountRoom(context);
  let socket = await joinTestRoom(room);
  socket.close();

  for (const delay of [1000, 2000, 4000, 8000]) {
    context.mock.timers.tick(delay - 1);
    assert.equal(RoomSocket.latest, socket);
    context.mock.timers.tick(1);
    assert.notEqual(RoomSocket.latest, socket);
    socket = RoomSocket.latest;
    socket.open();
    acceptTestJoin(socket, true);
    assert.equal(room.connected.value, true);
    socket.close();
  }

  assert.equal(room.joined.value, true);
  assert.equal(room.retryAvailable.value, true);
  context.mock.timers.tick(30000);
  assert.equal(RoomSocket.latest, socket);

  room.retryConnection();
  context.mock.timers.tick(1);
  assert.notEqual(RoomSocket.latest, socket);
  socket = RoomSocket.latest;
  socket.open();
  const request = socket.sent.find((message) => message.type === "join");
  assert.equal(request.roomId, "ROOM");
  assert.equal(request.resumeToken, "room-resume");
  acceptTestJoin(socket, true);
  assert.equal(room.connected.value, true);
  assert.equal(room.retryAvailable.value, false);
  assert.equal(PeerConnection.instances.length, 0);
});

test("only members who join voice create peers, and each voice session rejects old signals", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room);
  socket.receive({ type: "peer-joined", peer: { id: "charlie", name: "Charlie" } });
  room.chatText.value = "Hello";
  room.notifyTyping();
  assert.ok(socket.sent.some((message) => message.type === "typing" && message.active));
  reportVoice(socket, "bob", "bob-first");
  assert.equal(PeerConnection.instances.length, 0);

  await room.toggleVoice();
  assert.ok(socket.sent.some((message) => message.type === "voice-state" && message.enabled));
  assert.equal(PeerConnection.instances.length, 0);
  reportVoice(socket, "alice", "alice-first");
  const [first] = PeerConnection.instances;
  assert.equal(first.getSenders().length, 1);
  reportVoice(socket, "bob", "bob-first", true);
  assert.equal(PeerConnection.instances.length, 1);

  reportVoice(socket, "bob", null);
  assert.equal(first.connectionState, "closed");
  reportVoice(socket, "bob", "bob-second");
  const second = PeerConnection.instances[1];
  second.remoteDescription = { type: "answer" };
  socket.receive({ type: "signal", from: "bob", data: { voicePair: "alice-first/bob-first", candidate: { candidate: "old" } } });
  socket.receive({ type: "signal", from: "bob", data: { voicePair: "alice-first/bob-second", candidate: { candidate: "current" } } });
  await new Promise(setImmediate);
  assert.equal(PeerConnection.instances.length, 2);
  assert.deepEqual(second.candidates, [{ candidate: "current" }]);

  room.toggleVoice();
  assert.equal(second.connectionState, "closed");
  assert.equal(room.connected.value, true);
  assert.ok(socket.sent.some((message) => message.type === "voice-state" && !message.enabled));
});

test("WebRTC tolerates a brief disconnect and bounds recovery to an ICE restart and a peer rebuild", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room);
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  reportVoice(socket, "bob", "bob-first");
  const [peer] = PeerConnection.instances;
  assert.ok(peer);
  peer.setState("connected");

  const requests = () => socket.sent.filter((message) => message.type === "ice-servers");
  peer.setState("disconnected");
  context.mock.timers.tick(3000);
  peer.setState("connected");
  context.mock.timers.tick(2000);
  assert.equal(requests().length, 0);

  const refreshedServers = [{ urls: "turn:turn.example.com:3478", username: "fresh", credential: "temporary" }];
  const respondToIceRequest = async () => {
    socket.receive({ type: "ice-servers", requestId: requests().at(-1).requestId, iceServers: refreshedServers });
    await new Promise(setImmediate);
  };
  peer.setState("failed");
  context.mock.timers.tick(1);
  assert.equal(requests().length, 1);
  await respondToIceRequest();
  assert.deepEqual(peer.restarts, [refreshedServers]);
  assert.equal(PeerConnection.instances.length, 1);

  context.mock.timers.tick(15000);
  assert.equal(room.connected.value, true);
  assert.equal(requests().length, 2);
  await respondToIceRequest();
  assert.equal(peer.connectionState, "closed");
  assert.equal(PeerConnection.instances.length, 2);
  const replacement = PeerConnection.instances[1];
  assert.deepEqual(replacement.config.iceServers, refreshedServers);
  const signals = () => socket.sent.filter((message) => message.type === "signal");
  assert.ok(signals().some((message) => message.data.reset && message.data.generation));

  const signalCount = signals().length;
  peer.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { candidate: "stale" } }));
  assert.equal(signals().length, signalCount);
  replacement.setState("failed");
  context.mock.timers.tick(15000);
  assert.equal(requests().length, 2);
  assert.equal(room.voiceRetryAvailable.value, true);
  assert.match(room.voiceStatus.value, /重试/);
  context.mock.timers.tick(30000);
  assert.equal(PeerConnection.instances.length, 2);

  room.retryVoiceConnection();
  room.retryVoiceConnection();
  assert.equal(room.voiceRetryAvailable.value, false);
  context.mock.timers.tick(1);
  assert.equal(requests().length, 3);
  await respondToIceRequest();
  assert.equal(replacement.connectionState, "closed");
  assert.equal(PeerConnection.instances.length, 3);
  const recovered = PeerConnection.instances[2];
  assert.equal(recovered.getSenders()[0].track, peer.getSenders()[0].track);
  assert.equal(socket.sent.filter((message) => message.type === "voice-state" && message.enabled).length, 1);
  recovered.setState("connected");
  assert.equal(room.voiceRetryAvailable.value, false);
  assert.equal(room.voiceStatus.value, "语音中");
});

test("the voice responder can retry after a silent initiator and ignores an obsolete replacement", async (context) => {
  const room = mountRoom(context);
  const socket = await joinTestRoom(room, "bob");
  await room.toggleVoice();
  reportVoice(socket, "alice", "alice-first");
  reportVoice(socket, "bob", "bob-first");
  const [peer] = PeerConnection.instances;
  const track = peer.getSenders()[0].track;
  const signals = () => socket.sent.filter((message) => message.type === "signal");
  peer.setState("failed");
  context.mock.timers.tick(1);
  assert.equal(signals().at(-1).data.rebuild, true);
  assert.equal(room.voiceRetryAvailable.value, false);
  context.mock.timers.tick(15000);
  assert.equal(room.voiceRetryAvailable.value, true);
  assert.equal(signals().length, 1);

  room.retryVoiceConnection();
  const request = signals().at(-1).data;
  assert.ok(request.retryId);
  socket.receive({ type: "signal", from: "alice", data: {
    voicePair: request.voicePair, reset: true, generation: "obsolete", previousGeneration: "missing",
  } });
  assert.equal(PeerConnection.instances.length, 1);
  socket.receive({ type: "signal", from: "alice", data: {
    voicePair: request.voicePair, reset: true, generation: "retry", previousGeneration: "missing", retryId: request.retryId,
  } });
  assert.equal(peer.connectionState, "closed");
  assert.equal(PeerConnection.instances.length, 2);
  const replacement = PeerConnection.instances[1];
  assert.equal(replacement.getSenders()[0].track, track);

  context.mock.timers.tick(15000);
  assert.equal(room.voiceRetryAvailable.value, true);
  peer.setState("connected");
  assert.equal(room.voiceRetryAvailable.value, true);
  replacement.setState("connected");
  assert.equal(room.voiceRetryAvailable.value, false);
});
