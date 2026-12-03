import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import pg from "pg";
import { WebSocket } from "ws";
import { createApplication } from "./app.js";
import { loadConfig, loadEnvironment } from "./config.js";
import { episodeKey } from "./discovery.js";
import { SYNC_TICK_MS, SYNC_IDLE_TICK_MS, SYNC_PROTOCOL, SYNC_LEASE_MS, SYNC_ISSUE_GRACE_MS, MAX_SYNC_RTT_MS, MEMBER_STATUS_UPDATE_MS } from "../shared/sync.js";

loadEnvironment();
const logger = { info() {}, warn() {}, error() {} };

async function fixture(context, env = {}, legacy = []) {
  const directory = mkdtempSync(join(tmpdir(), "watch-version-"));
  writeFileSync(join(directory, "catalog.json"), JSON.stringify(legacy));
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const config = { ...loadConfig({ SERVE_STATIC: "false", ADMIN_TOKEN: "test-admin", DATA_DIR: directory, ...env }),
    databaseUrl: process.env.DATABASE_URL, databaseSchema: schema, port: 0, host: "127.0.0.1" };
  let app = createApplication(config, logger);
  let address = await app.listen();
  context.after(async () => {
    await app.close();
    const pool = new pg.Pool({ connectionString: config.databaseUrl });
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    schema,
    get base() { return `http://127.0.0.1:${address.port}`; },
    get ws() { return `ws://127.0.0.1:${address.port}/ws`; },
    async restart() { await app.close(); app = createApplication(config, logger); address = await app.listen(); },
  };
}

async function request(server, path, { cookie = "", admin = false, method = "GET", body } = {}) {
  const response = await fetch(`${server.base}${path}`, { method, headers: {
    ...(cookie ? { Cookie: cookie } : {}), ...(admin ? { Authorization: "Bearer test-admin" } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, headers: response.headers, data: await response.json() };
}

async function register(server) {
  const username = `user_${randomUUID().slice(0, 8)}`;
  const response = await request(server, "/api/auth/register", { method: "POST", body: { username, password: "Test-password-2026" } });
  assert.equal(response.status, 201);
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  assert.ok(!JSON.stringify(response.data).includes("password"));
  return { username, user: response.data.user, cookie: response.headers.get("set-cookie").split(";")[0] };
}

function message(socket, type, matches = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off("message", handler); reject(new Error(`Missing ${type} message`)); }, 5000);
    const handler = (data) => {
      const value = JSON.parse(data);
      if (value.type === type && matches(value)) { clearTimeout(timer); socket.off("message", handler); resolve(value); }
    };
    socket.on("message", handler);
  });
}

async function enter(server, cookie, selection, type = "joined") {
  const socket = new WebSocket(server.ws, { headers: { Cookie: cookie } });
  await once(socket, "open");
  const response = message(socket, type);
  socket.send(JSON.stringify({ type: "join", syncProtocol: SYNC_PROTOCOL, name: "Viewer", ...selection }));
  return { socket, response: await response };
}

function clockPong(socket) {
  const response = message(socket, "clock-pong");
  socket.send(JSON.stringify({ type: "clock-ping" }));
  return response;
}

function setVoice({ socket, response: joined }, enabled, muted = false) {
  const response = message(socket, "voice-state", (update) => update.peerId === joined.clientId);
  socket.send(JSON.stringify({ type: "voice-state", enabled, muted }));
  return response;
}

function requestIceServers(socket, requestId) {
  const response = message(socket, "ice-servers", (update) => update.requestId === requestId);
  socket.send(JSON.stringify({ type: "ice-servers", requestId }));
  return response;
}

test("PostgreSQL preserves migrated resources, sessions, rooms and private viewing progress after restart", async (context) => {
  const legacy = { id: randomUUID(), title: "Legacy", url: "https://media.example.com/legacy.mp4", poster: "https://images.example.com/cover.jpg", enabled: true };
  const server = await fixture(context, {}, [legacy]);
  assert.equal((await request(server, "/api/resources")).data.resources.length, 1);
  const added = await request(server, "/api/admin/resources", { admin: true, method: "POST", body: { title: "New movie", url: "https://media.example.com/new.mp4" } });
  await Promise.all([1, 2].map((index) => request(server, "/api/admin/resources", { admin: true, method: "POST", body: { title: `Parallel ${index}`, url: `https://media.example.com/parallel-${index}.mp4` } })));
  assert.equal((await request(server, "/api/resources")).data.resources.length, 4);
  const owner = await register(server);
  const other = await register(server);
  assert.equal((await request(server, "/api/history")).status, 401);
  assert.equal((await request(server, "/api/auth/login", { method: "POST", body: { username: owner.username, password: "Incorrect-password" } })).status, 401);
  const anonymous = await enter(server, "", { roomId: "ANON" }, "join-error");
  assert.equal(anonymous.response.code, 401); anonymous.socket.close();
  const viewer = await enter(server, owner.cookie, { roomId: "HISTORY", resourceId: added.data.resource.id });
  const command = message(viewer.socket, "sync-command");
  viewer.socket.send(JSON.stringify({ type: "sync-command", command: { id: randomUUID(), sequence: 1, paused: true, position: 27, executeAt: Date.now(), mediaUrl: added.data.resource.url, mediaTitle: added.data.resource.title, playlistIndex: -1 } }));
  await command;
  viewer.socket.send(JSON.stringify({ type: "member-status", playback: { mediaUrl: added.data.resource.url, position: 27, duration: 60, ready: true } }));
  const closed = once(viewer.socket, "close"); viewer.socket.close(); await closed;
  const history = (await request(server, "/api/history", { cookie: owner.cookie })).data.history;
  assert.equal(history.length, 1); assert.equal(history[0].position, 27); assert.equal(history[0].duration, 60);
  assert.deepEqual((await request(server, "/api/history", { cookie: other.cookie })).data.history, []);
  assert.equal((await request(server, "/api/history/resume", { cookie: other.cookie, method: "POST", body: { key: history[0].key } })).status, 404);
  await server.restart();
  assert.equal((await request(server, "/api/resources")).data.resources.length, 4);
  assert.equal((await request(server, "/api/account", { cookie: owner.cookie })).data.user.id, owner.user.id);
  assert.equal((await request(server, "/api/history", { cookie: owner.cookie })).data.history[0].position, 27);
  const restored = await enter(server, owner.cookie, { roomId: "HISTORY", reconnect: true });
  assert.equal(restored.response.state.position, 27);
  assert.equal(restored.response.state.mediaUrl, added.data.resource.url);
  const signedOut = message(restored.socket, "account-logout");
  await request(server, "/api/auth/logout", { cookie: owner.cookie, method: "POST" });
  await signedOut;
  assert.equal((await request(server, "/api/account", { cookie: owner.cookie })).data.user, null);
});

test("a short WebSocket reconnect preserves the host, voice state and peer signaling", async (context) => {
  const server = await fixture(context, {
    TURN_URLS: "turn:turn.example.com:3478?transport=udp",
    TURN_SHARED_SECRET: randomUUID(),
  });
  const owner = await register(server);
  const guest = await register(server);
  const roomId = "REJOIN";
  const host = await enter(server, owner.cookie, { roomId });
  const peerJoined = message(host.socket, "peer-joined");
  const follower = await enter(server, guest.cookie, { roomId });
  const { clientId, resumeToken } = host.response;
  assert.ok(resumeToken);
  const peer = await peerJoined;
  assert.equal(peer.peer.id, follower.response.clientId);
  assert.equal(peer.iceServers, undefined);
  assert.ok(follower.response.members.every((member) => !Object.hasOwn(member, "resumeToken")));

  const voice = await setVoice(host, true, true);
  await setVoice(follower, true);
  assert.ok(voice.voiceId);

  const peerChanges = [];
  follower.socket.on("message", (data) => {
    const payload = JSON.parse(data);
    if (["peer-left", "peer-joined", "host-changed"].includes(payload.type)) peerChanges.push(payload.type);
  });
  const closed = once(host.socket, "close");
  host.socket.close();
  await closed;

  const data = { candidate: { candidate: "resume-test" } };
  follower.socket.send(JSON.stringify({ type: "signal", target: clientId, data }));
  await clockPong(follower.socket);

  const resumedSocket = new WebSocket(server.ws, { headers: { Cookie: owner.cookie } });
  await once(resumedSocket, "open");
  const joined = message(resumedSocket, "joined");
  const bufferedSignal = message(resumedSocket, "signal");
  resumedSocket.send(JSON.stringify({ type: "join", syncProtocol: SYNC_PROTOCOL, roomId, reconnect: true, resumeToken }));
  const [resumed, queuedSignal] = await Promise.all([joined, bufferedSignal]);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.clientId, clientId);
  assert.equal(resumed.hostId, clientId);
  assert.equal(resumed.members.length, 2);
  const member = resumed.members.find((entry) => entry.id === clientId);
  assert.equal(member.voiceEnabled, true);
  assert.equal(member.voiceMuted, true);
  assert.equal(member.voiceId, voice.voiceId);
  assert.deepEqual(queuedSignal, { type: "signal", from: follower.response.clientId, data });

  const signal = message(follower.socket, "signal");
  resumedSocket.send(JSON.stringify({ type: "signal", target: follower.response.clientId, data }));
  assert.deepEqual(await signal, { type: "signal", from: clientId, data });
  assert.deepEqual(peerChanges, []);

  const initialTurn = resumed.iceServers.find((entry) => entry.credential);
  assert.ok(initialTurn);
  const now = Date.now();
  const clock = context.mock.method(Date, "now", () => now + 3000);
  const issued = message(resumedSocket, "ice-servers");
  resumedSocket.send(JSON.stringify({ type: "ice-servers", requestId: "refresh-turn" }));
  const refreshed = await issued;
  clock.mock.restore();
  assert.equal(refreshed.requestId, "refresh-turn");
  const newTurn = refreshed.iceServers.find((entry) => entry.credential);
  assert.ok(newTurn);
  assert.deepEqual(newTurn.urls, initialTurn.urls);
  assert.equal(newTurn.username.split(":")[1], clientId);
  assert.ok(Number(newTurn.username.split(":")[0]) > Number(initialTurn.username.split(":")[0]));
  assert.notEqual(newTurn.credential, initialTurn.credential);

  const replaced = once(resumedSocket, "close");
  const replacement = await enter(server, owner.cookie, { roomId, reconnect: true, resumeToken: resumed.resumeToken });
  await replaced;
  assert.equal(replacement.response.clientId, clientId);
  assert.equal(replacement.response.hostId, clientId);
  const relayed = message(replacement.socket, "signal");
  follower.socket.send(JSON.stringify({ type: "signal", target: clientId, data }));
  assert.deepEqual(await relayed, { type: "signal", from: follower.response.clientId, data });
  assert.deepEqual(peerChanges, []);
});

test("Cloudflare TURN credentials are issued on demand and cached separately for each voice member", async (context) => {
  const originalFetch = globalThis.fetch;
  const ttl = 300;
  const token = randomUUID();
  let calls = 0;
  let blocked = null;
  let upstreamFailure = false;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    if (new URL(input).hostname !== "rtc.live.cloudflare.com") return originalFetch(input, options);
    const request = ++calls;
    if (blocked) await blocked;
    if (upstreamFailure) return new Response(token, { status: 502 });
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { ttl });
    return Response.json({ iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478"] },
      { urls: ["turns:turn.cloudflare.com:443?transport=tcp"], username: `temporary-${request}`, credential: `pass-${request}` },
    ] }, { status: 201 });
  });

  const server = await fixture(context, {
    TURN_PROVIDER: "cloudflare",
    CLOUDFLARE_TURN_KEY_ID: "test-key",
    CLOUDFLARE_TURN_API_TOKEN: token,
    TURN_CREDENTIAL_TTL_SECONDS: String(ttl),
  });
  const readiness = (await request(server, "/readyz")).data;
  assert.equal(readiness.turnConfigured, true);
  assert.equal(readiness.turnProvider, "cloudflare");
  assert.ok(!JSON.stringify(readiness).includes(token));
  assert.equal(calls, 0);

  const owner = await register(server);
  const guest = await register(server);
  const roomId = "CLOUDF";
  const host = await enter(server, owner.cookie, { roomId });
  const follower = await enter(server, guest.cookie, { roomId });
  const anonymous = await enter(server, "", { roomId }, "join-error");
  assert.equal(anonymous.response.code, 401);
  for (const { response } of [host, follower]) {
    assert.equal(response.turnProvider, "cloudflare");
    assert.equal(response.iceServersExpiresAt, 0);
    assert.ok(response.iceServers.length);
    assert.ok(response.iceServers.every((entry) => entry.urls.every((url) => url.startsWith("stun:") && url.includes("stun.cloudflare.com"))));
  }
  for (const { socket } of [anonymous, follower]) {
    const denied = await requestIceServers(socket, "denied");
    assert.ok(denied.error);
    assert.equal(denied.iceServers, undefined);
  }
  assert.equal(calls, 0);

  await setVoice(host, true);
  assert.equal(calls, 0);
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  let release;
  blocked = new Promise((resolve) => { release = resolve; });
  const concurrent = Promise.all([requestIceServers(host.socket, "first"), requestIceServers(host.socket, "second")]);
  await clockPong(host.socket);
  release();
  blocked = null;
  const [first, second] = await concurrent;
  assert.equal(calls, 1);
  assert.deepEqual(first.iceServers.find((entry) => entry.credential), {
    urls: ["turns:turn.cloudflare.com:443?transport=tcp"], username: "temporary-1", credential: "pass-1",
  });
  assert.deepEqual(first.iceServers, second.iceServers);
  assert.equal(first.iceServersExpiresAt, now + ttl * 1000);
  assert.equal(second.iceServersExpiresAt, first.iceServersExpiresAt);

  const cached = await requestIceServers(host.socket, "cached");
  assert.deepEqual(cached.iceServers, first.iceServers);
  assert.equal(cached.iceServersExpiresAt, first.iceServersExpiresAt);
  assert.equal(calls, 1);
  await setVoice(follower, true);
  const separate = await requestIceServers(follower.socket, "separate");
  assert.equal(calls, 2);
  assert.notDeepEqual(separate.iceServers, first.iceServers);

  now = first.iceServersExpiresAt - 59000;
  const refreshed = await requestIceServers(host.socket, "refresh");
  assert.equal(calls, 3);
  assert.notDeepEqual(refreshed.iceServers, first.iceServers);
  assert.equal(refreshed.iceServersExpiresAt, now + ttl * 1000);

  now = separate.iceServersExpiresAt + 1;
  upstreamFailure = true;
  const failed = await requestIceServers(follower.socket, "upstream-failure");
  assert.equal(calls, 4);
  assert.ok(failed.error);
  assert.ok(!JSON.stringify(failed).includes(token));
  const delivered = message(follower.socket, "chat", ({ message: chat }) => chat.text === "Room still connected");
  host.socket.send(JSON.stringify({ type: "chat", text: "Room still connected" }));
  assert.equal((await delivered).message.senderId, host.response.clientId);
});

test("admin TURN settings are masked, survive restart and switch providers without disrupting active voice", async (context) => {
  const originalFetch = globalThis.fetch;
  const deploymentSecret = randomUUID();
  const savedSharedSecret = randomUUID();
  const cloudflareSecret = randomUUID();
  const turnUrl = "turn:turn.example.com:3478?transport=udp";
  const managedUrl = "turns:turn.cloudflare.com:443?transport=tcp";
  let upstreamCalls = 0;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    if (new URL(input).hostname !== "rtc.live.cloudflare.com") return originalFetch(input, options);
    assert.equal(options.headers.Authorization, `Bearer ${cloudflareSecret}`);
    upstreamCalls += 1;
    return Response.json({ iceServers: [{ urls: [managedUrl], username: `temporary-${upstreamCalls}`, credential: "temporary-password" }] });
  });
  const server = await fixture(context, { TURN_URLS: turnUrl, TURN_SHARED_SECRET: deploymentSecret });
  const settingsPath = "/api/admin/turn-settings";
  const owner = await register(server);
  const guest = await register(server);
  assert.equal((await request(server, settingsPath, { cookie: owner.cookie })).status, 401);
  assert.equal((await request(server, settingsPath, { method: "PUT", body: { turnProvider: "cloudflare" } })).status, 401);
  const initial = await request(server, settingsPath, { admin: true });
  assert.equal(initial.status, 200);
  assert.equal(initial.data.settings.turnProvider, "coturn");
  assert.equal(initial.data.settings.hasTurnSharedSecret, true);

  let activeHost = await enter(server, owner.cookie, { roomId: "ACTIVE" });
  const activeGuest = await enter(server, guest.cookie, { roomId: "ACTIVE" });
  await setVoice(activeHost, true);
  await setVoice(activeGuest, true);
  const waitingHost = await enter(server, owner.cookie, { roomId: "WAITING" });
  const waitingGuest = await enter(server, guest.cookie, { roomId: "WAITING" });
  const spectator = await enter(server, owner.cookie, { roomId: "WAITING" });
  await setVoice(waitingHost, true);

  const saved = await request(server, settingsPath, { admin: true, method: "PUT", body: {
    turnProvider: "cloudflare", cloudflareTurnKeyId: "managed-key", cloudflareTurnApiToken: cloudflareSecret,
    turnSharedSecret: savedSharedSecret,
  } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.turnProvider, "cloudflare");
  assert.equal(saved.data.settings.hasCloudflareTurnApiToken, true);
  assert.equal(saved.data.settings.hasTurnSharedSecret, true);
  const retained = await request(server, settingsPath, { admin: true, method: "PUT", body: { cloudflareTurnApiToken: "", turnSharedSecret: "" } });
  assert.equal(retained.status, 200);
  assert.deepEqual(retained.data.settings, saved.data.settings);

  const fresh = await enter(server, owner.cookie, { roomId: "FRESH" });
  const health = await request(server, "/readyz");
  const publicSettings = await request(server, "/api/settings");
  assert.equal(fresh.response.turnProvider, "cloudflare");
  assert.equal(health.data.turnProvider, "cloudflare");
  const exposed = JSON.stringify([initial.data, saved.data, retained.data, fresh.response, health.data, publicSettings.data]);
  for (const secret of [deploymentSecret, savedSharedSecret, cloudflareSecret]) assert.ok(!exposed.includes(secret));
  for (const field of ["turnSharedSecret", "cloudflareTurnApiToken"]) assert.ok(!Object.hasOwn(saved.data.settings, field));

  const replacedConnection = once(activeHost.socket, "close");
  activeHost = await enter(server, owner.cookie, { roomId: "ACTIVE", reconnect: true, resumeToken: activeHost.response.resumeToken });
  await replacedConnection;
  assert.equal(activeHost.response.resumed, true);
  assert.equal(activeHost.response.turnProvider, "coturn");
  const pinned = await requestIceServers(activeHost.socket, "pinned");
  const local = pinned.iceServers.find((entry) => entry.credential);
  assert.deepEqual(local.urls, [turnUrl]);
  assert.equal(local.credential, createHmac("sha1", deploymentSecret).update(local.username).digest("base64"));
  assert.equal(upstreamCalls, 0);

  const invitedId = waitingGuest.response.clientId;
  const observers = [waitingHost.socket, waitingGuest.socket, spectator.socket].map((socket) => {
    const packets = [];
    const receive = (data) => {
      const value = JSON.parse(data);
      if (value.type === "turn-settings" || (value.type === "voice-state" && value.peerId === invitedId)) packets.push(value);
    };
    socket.on("message", receive);
    return { socket, packets, receive };
  });
  try {
    const notices = [waitingHost.socket, spectator.socket].map((socket) => message(socket, "voice-state", ({ peerId }) => peerId === invitedId));
    await Promise.all([...notices, setVoice(waitingGuest, true)]);
    for (const { packets } of observers.slice(0, 2)) {
      assert.deepEqual(packets.map(({ type }) => type), ["turn-settings", "voice-state"]);
      assert.equal(packets[0].turnProvider, "cloudflare");
      assert.ok(packets[0].iceServers.length);
      assert.ok(packets[0].turnRevision);
    }
    assert.equal(observers[0].packets[0].turnRevision, observers[1].packets[0].turnRevision);
    assert.deepEqual(observers[2].packets.map(({ type }) => type), ["voice-state"]);
  } finally {
    for (const { socket, receive } of observers) socket.off("message", receive);
  }
  const managed = await requestIceServers(waitingGuest.socket, "managed");
  assert.deepEqual(managed.iceServers.find((entry) => entry.credential).urls, [managedUrl]);

  await setVoice(activeGuest, false);
  const released = await requestIceServers(activeHost.socket, "released");
  assert.deepEqual(released.iceServers.find((entry) => entry.credential).urls, [managedUrl]);
  assert.equal(upstreamCalls, 2);

  await server.restart();
  const restored = await request(server, settingsPath, { admin: true });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data.settings, retained.data.settings);
  const fromDisk = await enter(server, owner.cookie, { roomId: "RELOADED" });
  const reloadedGuest = await enter(server, guest.cookie, { roomId: "RELOADED" });
  assert.equal(fromDisk.response.turnProvider, "cloudflare");
  await setVoice(fromDisk, true);
  await setVoice(reloadedGuest, true);
  const persisted = await requestIceServers(fromDisk.socket, "persisted");
  assert.deepEqual(persisted.iceServers.find((entry) => entry.credential).urls, [managedUrl]);
  assert.equal(upstreamCalls, 3);

  const switchedBack = await request(server, settingsPath, { admin: true, method: "PUT", body: { turnProvider: "coturn", turnSharedSecret: "" } });
  assert.equal(switchedBack.status, 200);
  assert.equal(switchedBack.data.settings.hasCloudflareTurnApiToken, true);
  const left = message(fromDisk.socket, "peer-left");
  reloadedGuest.socket.send(JSON.stringify({ type: "leave" }));
  assert.equal((await left).peerId, reloadedGuest.response.clientId);
  const releasedOnLeave = await requestIceServers(fromDisk.socket, "leave-release");
  assert.deepEqual(releasedOnLeave.iceServers.find((entry) => entry.credential).urls, [turnUrl]);
  const back = await enter(server, owner.cookie, { roomId: "BACK" });
  const savedLocal = back.response.iceServers.find((entry) => entry.credential);
  assert.equal(back.response.turnProvider, "coturn");
  assert.equal(savedLocal.credential, createHmac("sha1", savedSharedSecret).update(savedLocal.username).digest("base64"));
});

test("voice signals only pass between enabled participants and voice IDs change after rejoining", async (context) => {
  const server = await fixture(context);
  const owner = await register(server);
  const guest = await register(server);
  const roomId = "VOICE";
  const host = await enter(server, owner.cookie, { roomId });
  const follower = await enter(server, guest.cookie, { roomId });
  const sockets = [host.socket, follower.socket];
  const received = [];
  for (const socket of sockets) {
    socket.on("message", (data) => {
      const value = JSON.parse(data);
      if (value.type === "signal") received.push(value);
    });
  }

  const hostVoice = await setVoice(host, true);
  assert.ok(hostVoice.voiceId);
  assert.equal((await setVoice(host, true, true)).voiceId, hostVoice.voiceId);
  const data = { candidate: { candidate: "voice-test" } };
  for (const [sender, receiver] of [[host, follower], [follower, host]]) {
    sender.socket.send(JSON.stringify({ type: "signal", target: receiver.response.clientId, data }));
    await clockPong(sender.socket);
    await clockPong(receiver.socket);
  }
  assert.deepEqual(received, []);

  const remoteUpdate = message(host.socket, "voice-state");
  const followerVoice = await setVoice(follower, true);
  assert.ok(followerVoice.voiceId);
  assert.deepEqual(await remoteUpdate, followerVoice);
  const delivered = message(follower.socket, "signal");
  host.socket.send(JSON.stringify({ type: "signal", target: follower.response.clientId, data }));
  assert.deepEqual(await delivered, { type: "signal", from: host.response.clientId, data });

  assert.equal((await setVoice(follower, false)).voiceId, null);
  assert.notEqual((await setVoice(follower, true)).voiceId, followerVoice.voiceId);
});

test("WebSocket reconnect needs the original account session and resume token to keep a member ID", async (context) => {
  const server = await fixture(context);
  const owner = await register(server);
  const other = await register(server);
  const roomId = "TOKEN";
  const host = await enter(server, owner.cookie, { roomId });
  const { clientId, resumeToken } = host.response;
  const closed = once(host.socket, "close");
  host.socket.terminate();
  await closed;

  const wrongAccount = await enter(server, other.cookie, { roomId, reconnect: true, resumeToken });
  const wrongToken = await enter(server, owner.cookie, { roomId, reconnect: true, resumeToken: randomUUID() });
  for (const attempted of [wrongAccount, wrongToken]) {
    assert.notEqual(attempted.response.clientId, clientId);
    assert.equal(attempted.response.hostId, clientId);
    assert.notEqual(attempted.response.resumed, true);
  }

  const resumed = await enter(server, owner.cookie, { roomId, reconnect: true, resumeToken });
  assert.equal(resumed.response.clientId, clientId);
  assert.equal(resumed.response.hostId, clientId);
});

test("a disconnected WebSocket member leaves after the reconnect window", async (context) => {
  const server = await fixture(context, { RECONNECT_GRACE_MS: "1000" });
  const owner = await register(server);
  const guest = await register(server);
  const roomId = "EXPIRE";
  const host = await enter(server, owner.cookie, { roomId });
  const follower = await enter(server, guest.cookie, { roomId });
  const departed = message(follower.socket, "peer-left");
  const promoted = message(follower.socket, "host-changed");
  const disconnectedAt = performance.now();
  host.socket.terminate();

  const [left, nextHost] = await Promise.all([departed, promoted]);
  assert.equal(left.peerId, host.response.clientId);
  assert.equal(nextHost.hostId, follower.response.clientId);
  assert.ok(performance.now() - disconnectedAt >= 900);
});

test("merged resources hide provider identities; series line switching keeps episode, progress and host-only controls", async (context) => {
  const originalFetch = globalThis.fetch;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (!["one.example", "two.example"].includes(url.hostname)) return originalFetch(input, options);
    const second = url.hostname === "two.example";
    const item = { vod_id: second ? 2 : 1, vod_name: second ? "Alpha2026" : "Alpha", vod_year: "2026", vod_douban_id: 501,
      vod_pic: "https://images.example.com/cover.jpg", vod_play_from: "private-player-name" };
    if (url.searchParams.get("ac") === "detail") item.vod_play_url = [1, 2].map((episode) => `${second ? `第${episode}集` : `第0${episode}集`}$https://media.example.com/${second ? 'b' : 'a'}-${episode}.mp4`).join("#");
    return new Response(JSON.stringify({ page: 1, pagecount: 1, list: [item] }));
  });
  const server = await fixture(context, { MACCMS_SOURCES: "Secret One|https://one.example/api.php/provide/vod/,Secret Two|https://two.example/api.php/provide/vod/" });
  const search = (await request(server, "/api/discover?keyword=Alpha")).data;
  assert.equal(search.list.length, 1); assert.equal(search.list[0].lineCount, 2);
  assert.equal(search.list[0].poster, "https://images.example.com/cover.jpg");
  assert.ok(!JSON.stringify(search).includes("Secret"));
  const detail = (await request(server, `/api/discover?id=${search.list[0].key}`)).data.list[0];
  assert.equal(detail.lines.length, 2);
  assert.ok(!JSON.stringify(detail).includes("private-player-name"));
  const owner = await register(server); const guest = await register(server);
  const outdated = await enter(server, owner.cookie, { roomId: "OLD", syncProtocol: SYNC_PROTOCOL - 1 }, "join-error");
  assert.equal(outdated.response.code, 426); outdated.socket.close();
  const host = await enter(server, owner.cookie, { roomId: "LINES", selectionId: detail.playlists[0].selectionId, playlistIndex: 1 });
  const follower = await enter(server, guest.cookie, { roomId: "LINES" });
  const synced = message(host.socket, "sync-command");
  host.socket.send(JSON.stringify({ type: "sync-command", command: { id: randomUUID(), sequence: 1, playlistIndex: 1, paused: true, position: 19, autoAdvance: false, executeAt: Date.now() } }));
  await synced;
  const available = message(host.socket, "available-lines"); host.socket.send(JSON.stringify({ type: "request-lines" }));
  const lines = (await available).lines;
  follower.socket.send(JSON.stringify({ type: "switch-line", id: lines[1].id, position: 99 }));
  const canonical = message(follower.socket, "room-state");
  follower.socket.send(JSON.stringify({ type: "sync-command", command: { sequence: 999, paused: false, position: 99, playlistIndex: 0 } }));
  assert.equal((await canonical).state.mediaUrl, "https://media.example.com/a-2.mp4");
  const switched = message(host.socket, "sync-command");
  host.socket.send(JSON.stringify({ type: "switch-line", id: lines[1].id, position: 19 }));
  const changed = (await switched).command;
  assert.equal(changed.mediaUrl, "https://media.example.com/b-2.mp4");
  assert.equal(changed.position, 19); assert.equal(changed.playlistIndex, 1);
  const promoted = message(follower.socket, "host-changed");
  host.socket.send(JSON.stringify({ type: "leave" }));
  host.socket.close();
  const nextHost = await promoted;
  assert.equal(nextHost.hostId, follower.response.clientId);
  assert.equal(nextHost.state.autoAdvance, false); assert.equal(nextHost.state.playlistIndex, 1);
  follower.socket.close();
});

test("episode matching distinguishes dated episodes and normalizes numbered episodes across lines", () => {
  assert.equal(episodeKey("第01集"), episodeKey("第1集"));
  assert.equal(episodeKey("2026-10-02期"), episodeKey("20261002期"));
  assert.notEqual(episodeKey("20261001期"), episodeKey("20261002期"));
});

test("member status fanout publishes important changes immediately and limits routine updates", async (context) => {
  const server = await fixture(context);
  const owner = await register(server);
  const guest = await register(server);
  const host = await enter(server, owner.cookie, { roomId: "STATUS" });
  const follower = await enter(server, guest.cookie, { roomId: "STATUS" });
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const playbackUpdates = [];
  follower.socket.on("message", (data) => {
    const update = JSON.parse(data);
    if (update.type === "member-status") playbackUpdates.push(update.playback);
  });

  async function report(position, buffering) {
    host.socket.send(JSON.stringify({ type: "member-status", playback: { position, buffering, ready: !buffering, sampledAt: now, syncRttMs: 10 } }));
    for (const socket of [host.socket, follower.socket]) {
      const pong = message(socket, "clock-pong");
      socket.send(JSON.stringify({ type: "clock-ping" }));
      await pong;
    }
  }

  await report(1, false);
  now += SYNC_TICK_MS;
  await report(2, false);
  await report(3, true);
  now += MEMBER_STATUS_UPDATE_MS + 1;
  await report(4, true);
  assert.deepEqual(playbackUpdates.map(({ position, buffering }) => [position, buffering]), [[1, false], [3, true], [4, true]]);
});

test("paused rooms use the idle snapshot interval and accelerate during playback or sync waiting", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const server = await fixture(context);
  const owner = await register(server);
  const mediaUrl = "https://media.example.com/cadence.mp4";
  const host = await enter(server, owner.cookie, { roomId: "CADENCE", media: { title: "Sync", url: mediaUrl } });
  const snapshots = [];
  host.socket.on("message", (data) => {
    const update = JSON.parse(data);
    if (update.type === "sync-state") snapshots.push(update.state);
  });

  async function advance(duration) {
    for (let elapsed = 0; elapsed < duration; elapsed += SYNC_TICK_MS) context.mock.timers.tick(SYNC_TICK_MS);
    await clockPong(host.socket);
  }

  await advance(SYNC_IDLE_TICK_MS - SYNC_TICK_MS);
  assert.equal(snapshots.length, 0);
  await advance(SYNC_TICK_MS);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].validUntil - snapshots[0].serverTime, SYNC_LEASE_MS);

  host.socket.send(JSON.stringify({ type: "member-status", playback: {
    mediaUrl, position: 0, ready: true, paused: true, sequence: 0, sampledAt: Date.now(), syncRttMs: 10,
  } }));
  const started = message(host.socket, "sync-command");
  host.socket.send(JSON.stringify({ type: "sync-command", command: { sequence: 1, paused: false, position: 0, executeAt: Date.now() } }));
  assert.equal((await started).command.paused, false);
  await advance(SYNC_TICK_MS);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.at(-1).paused, false);

  const holding = message(host.socket, "sync-state");
  host.socket.send(JSON.stringify({ type: "sync-hold" }));
  assert.equal((await holding).state.syncWaiting, true);
  assert.equal(snapshots.length, 3);
  await advance(SYNC_TICK_MS);
  assert.equal(snapshots.length, 4);
  assert.equal(snapshots.at(-1).syncWaiting, true);
});

test("server sync tolerates brief playback faults and pauses both clients when a fault persists", async (context) => {
  const server = await fixture(context);
  const owner = await register(server); const guest = await register(server);
  const host = await enter(server, owner.cookie, { roomId: "STRICT", media: { title: "Sync", url: "https://media.example.com/sync.mp4" } });
  const follower = await enter(server, guest.cookie, { roomId: "STRICT" });
  let state = host.response.state;
  let guestFault = {};
  let guestSilent = false;
  const receive = (data) => { const payload = JSON.parse(data); if (payload.type === "sync-state") state = payload.state; };
  host.socket.on("message", receive);
  const report = (socket, patch = {}) => socket.send(JSON.stringify({ type: "member-status", playback: {
    mediaUrl: state.mediaUrl, position: state.position + (state.paused ? 0 : Math.max(0, Date.now() - state.executeAt) / 1000), duration: 60,
    ready: true, buffering: false, paused: state.paused, sequence: state.sequence, sampledAt: Date.now(), syncRttMs: 10, ...patch,
  } }));
  const reports = setInterval(() => { report(host.socket); if (!guestSilent) report(follower.socket, guestFault); }, SYNC_TICK_MS);
  context.after(() => { clearInterval(reports); host.socket.close(); follower.socket.close(); });
  async function start() {
    guestFault = {}; guestSilent = false;
    const clocks = [host.socket, follower.socket].map((socket) => {
      const pong = message(socket, "clock-pong");
      report(socket);
      socket.send(JSON.stringify({ type: "clock-ping" }));
      return pong;
    });
    await Promise.all(clocks);
    const commanded = message(host.socket, "sync-command");
    host.socket.send(JSON.stringify({ type: "sync-command", command: { id: randomUUID(), sequence: state.sequence + 1, paused: false, position: state.position, executeAt: Date.now() + 100 } }));
    const command = (await commanded).command;
    assert.equal(command.paused, false);
    state = { ...command, serverTime: Date.now() };
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(state.paused, false);
  }

  async function assertPlayingFor(duration) {
    const deadline = performance.now() + duration;
    do {
      const update = await message(host.socket, "sync-state");
      assert.equal(update.state.paused, false);
    } while (performance.now() < deadline);
  }

  await start();
  guestFault = { buffering: true, ready: false, paused: true };
  report(follower.socket, guestFault);
  await assertPlayingFor(2 * SYNC_TICK_MS);
  guestFault = { syncRttMs: 500 };
  report(follower.socket, guestFault);
  await assertPlayingFor(SYNC_ISSUE_GRACE_MS + SYNC_TICK_MS);

  guestSilent = true;
  await assertPlayingFor(2 * SYNC_TICK_MS);
  guestSilent = false;
  guestFault = {};
  report(follower.socket);
  await assertPlayingFor(SYNC_ISSUE_GRACE_MS + SYNC_TICK_MS);

  for (const [fault, reason] of [
    [{ buffering: true, ready: false, paused: true }, "等待缓冲"],
    [{ position: 30 }, "播放进度偏差"],
    [{ sequence: -1 }, "等待进度确认"],
    [{ syncRttMs: MAX_SYNC_RTT_MS + 1 }, "同步信号延迟"],
    [null, "同步信号延迟"],
  ]) {
    if (state.paused) await start();
    const stoppedHost = message(host.socket, "sync-command");
    const stoppedGuest = message(follower.socket, "sync-command");
    const began = performance.now();
    guestFault = fault || {}; guestSilent = fault === null;
    if (!guestSilent) report(follower.socket, guestFault);
    const [a, b] = await Promise.all([stoppedHost, stoppedGuest]);
    assert.equal(a.command.paused, true); assert.equal(b.command.paused, true);
    assert.equal(a.command.position, b.command.position);
    assert.equal(a.command.syncReason, reason);
    assert.equal(b.command.syncReason, reason);
    const elapsed = performance.now() - began;
    assert.ok(elapsed >= SYNC_ISSUE_GRACE_MS - 50);
    assert.ok(elapsed < SYNC_LEASE_MS + SYNC_ISSUE_GRACE_MS + 6 * SYNC_TICK_MS);
    state = { ...a.command, serverTime: Date.now() };
  }
  await start();
  const held = message(host.socket, "sync-command");
  follower.socket.send(JSON.stringify({ type: "sync-hold" }));
  const hold = (await held).command;
  assert.equal(hold.paused, true);
  assert.equal(hold.syncReason, "等待全员同步");
  state = { ...hold, serverTime: Date.now() };

  await start();
  const departed = message(host.socket, "sync-command");
  follower.socket.send(JSON.stringify({ type: "leave" }));
  follower.socket.close();
  const stopped = (await departed).command;
  assert.equal(stopped.paused, true); assert.equal(stopped.requireHostResume, true);
});

test("application branding is public to read, admin-only to change and survives a PostgreSQL restart", async (context) => {
  const server = await fixture(context);
  const defaults = (await request(server, "/api/settings")).data.settings;
  assert.equal(defaults.name, "同频放映室");
  assert.equal(defaults.icon, "/couple-tv-icon.png");
  const icon = `data:image/png;base64,${readFileSync(new URL("../public/couple-tv-icon.png", import.meta.url)).toString("base64")}`;
  const settings = { name: "我们的放映室", icon };
  assert.equal((await request(server, "/api/admin/settings", { method: "PUT", body: settings })).status, 401);
  const changed = await request(server, "/api/admin/settings", { admin: true, method: "PUT", body: settings });
  assert.equal(changed.status, 200);
  assert.deepEqual((await request(server, "/api/settings")).data.settings, settings);
  await server.restart();
  assert.deepEqual((await request(server, "/api/settings")).data.settings, settings);
  for (const invalid of [{ name: "", icon }, { name: "Test", icon: "javascript:alert(1)" }, { name: "Test", icon: `data:image/png;base64,${Buffer.alloc(512 * 1024 + 1).toString("base64")}` }]) {
    assert.equal((await request(server, "/api/admin/settings", { admin: true, method: "PUT", body: invalid })).status, 400);
  }
  assert.deepEqual((await request(server, "/api/settings")).data.settings, settings);
});

test("viewing history deletion and cleanup are private and preserve network resources outside the library", async (context) => {
  const originalFetch = globalThis.fetch;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.hostname !== "history.example") return originalFetch(input, options);
    return new Response(JSON.stringify({ page: 1, pagecount: 1, list: [{ vod_id: 1, vod_name: "Network movie", vod_year: "2026",
      vod_play_from: "m3u8", vod_play_url: "正片$https://media.example.com/network.mp4" }] }));
  });
  const server = await fixture(context, { MACCMS_SOURCES: "Network|https://history.example/api.php/provide/vod/" });
  const owner = await register(server); const other = await register(server);
  const resources = [];
  for (const title of ["Available", "Removed"]) {
    const added = await request(server, "/api/admin/resources", { admin: true, method: "POST", body: { title, url: `https://media.example.com/${title}.mp4` } });
    resources.push(added.data.resource);
  }
  const search = (await request(server, "/api/discover")).data.list[0];
  const detail = (await request(server, `/api/discover?id=${search.key}`)).data.list[0];
  const selections = [{ resourceId: resources[0].id }, { resourceId: resources[1].id }, { selectionId: detail.playlists[0].selectionId }];
  for (const [index, selection] of selections.entries()) {
    const viewer = await enter(server, owner.cookie, { roomId: `DELETE${index}`, ...selection });
    const closed = once(viewer.socket, "close"); viewer.socket.close(); await closed;
  }
  const otherViewer = await enter(server, other.cookie, { roomId: "OTHER", resourceId: resources[1].id });
  const closed = once(otherViewer.socket, "close"); otherViewer.socket.close(); await closed;
  await request(server, `/api/admin/resources/${resources[1].id}`, { admin: true, method: "DELETE" });
  let history = (await request(server, "/api/history", { cookie: owner.cookie })).data.history;
  assert.equal(history.find((item) => item.title === "Removed").available, false);
  assert.equal(history.find((item) => item.title === "Available").available, true);
  assert.equal(history.find((item) => item.title === "Network movie").available, true);
  const availableKey = history.find((item) => item.title === "Available").key;
  assert.equal((await request(server, `/api/history/${availableKey}`, { method: "DELETE" })).status, 401);
  assert.equal((await request(server, "/api/history/cleanup", { method: "POST" })).status, 401);
  assert.equal((await request(server, `/api/history/${availableKey}`, { cookie: other.cookie, method: "DELETE" })).status, 404);
  const cleanup = await request(server, "/api/history/cleanup", { cookie: owner.cookie, method: "POST" });
  assert.equal(cleanup.data.deleted, 1);
  assert.equal((await request(server, "/api/history", { cookie: other.cookie })).data.history.length, 1);
  assert.equal((await request(server, `/api/history/${availableKey}`, { cookie: owner.cookie, method: "DELETE" })).status, 200);
  await server.restart();
  history = (await request(server, "/api/history", { cookie: owner.cookie })).data.history;
  assert.equal(history.length, 1); assert.equal(history[0].title, "Network movie");
  const source = (await request(server, "/api/admin/sources", { admin: true })).data.sources[0];
  await request(server, `/api/admin/sources/${source.id}`, { admin: true, method: "PUT", body: { ...source, enabled: false } });
  assert.equal((await request(server, "/api/history", { cookie: owner.cookie })).data.history[0].available, false);
  assert.equal((await request(server, "/api/history/cleanup", { cookie: owner.cookie, method: "POST" })).data.deleted, 1);
  assert.deepEqual((await request(server, "/api/history", { cookie: owner.cookie })).data.history, []);
});

test("completed series history starts the next episode and replays after the final episode", async (context) => {
  const server = await fixture(context);
  const owner = await register(server);
  const resources = [];
  for (const episode of [1, 2]) {
    const added = await request(server, "/api/admin/resources", { admin: true, method: "POST", body: {
      title: `Episode ${episode}`, seriesTitle: "Finished series", episodeLabel: `第${episode}集`, episodeCount: 2, url: `https://media.example.com/completed-${episode}.mp4`,
    } });
    resources.push(added.data.resource);
  }
  const series = (await request(server, "/api/resources")).data.groups[0];
  for (const index of [0, 1]) {
    const viewer = await enter(server, owner.cookie, { roomId: `END${index}`, libraryGroupId: series.id, collectionResourceId: resources[index].id });
    viewer.socket.send(JSON.stringify({ type: "member-status", playback: { mediaUrl: resources[index].url, position: 60, duration: 60, ready: true } }));
    const closed = once(viewer.socket, "close"); viewer.socket.close(); await closed;
    const history = (await request(server, "/api/history", { cookie: owner.cookie })).data.history;
    assert.equal(history.length, 1);
    assert.equal(history[0].completed, true);
    const resume = await request(server, "/api/history/resume", { cookie: owner.cookie, method: "POST", body: { key: history[0].key } });
    assert.equal(resume.status, 200);
    assert.equal(resume.data.selection.collectionResourceId, resources[index === 0 ? 1 : 0].id);
    assert.equal(resume.data.selection.resumePosition, 0);
  }
});

test("library series merge duplicate episodes, switch local lines and resume through another available resource", async (context) => {
  const server = await fixture(context);
  const owner = await register(server);
  const resources = [];
  for (const line of ["a", "b"]) for (const episode of [1, 2]) {
    const label = line === "a" ? `第0${episode}集` : `第${episode}集`;
    const response = await request(server, "/api/admin/resources", { admin: true, method: "POST", body: {
      title: `Alpha · ${label}`, seriesTitle: "Alpha", year: "2026", doubanId: 501, episodeCount: 2, episodeLabel: label,
      url: `https://media.example.com/${line}-${episode}.mp4`, poster: "https://images.example.com/cover.jpg", source: "manual",
    } });
    resources.push(response.data.resource);
  }
  assert.equal((await request(server, "/api/resources")).data.resources.length, 2);
  const library = (await request(server, "/api/resources")).data.groups;
  assert.equal(library.length, 1);
  assert.equal(library[0].items.length, 2);
  assert.equal(library[0].items[0].episodeLabel, "第1集");
  const series = library[0];
  const current = resources.find((resource) => resource.id === series.items[0].id);
  const alternate = resources.find((resource) => resource.episodeLabel.endsWith("1集") && resource.id !== current.id);
  assert.ok(series.items[0].alternatives.some(line => line.id === alternate.id && line.url === alternate.url));
  const fallback = await enter(server, owner.cookie, { roomId: "LIBALT", libraryGroupId: series.id, collectionResourceId: alternate.id });
  assert.equal(fallback.response.state.mediaUrl, alternate.url);
  assert.equal(fallback.response.state.playlistIndex, 0);
  assert.equal(fallback.response.playlist.length, 2);
  fallback.socket.close();
  const viewer = await enter(server, owner.cookie, { roomId: "SERIES", libraryGroupId: series.id, collectionResourceId: current.id });
  assert.equal(viewer.response.state.playlistIndex, 0);
  assert.equal(viewer.response.playlist[0].url, current.url);
  const available = message(viewer.socket, "available-lines"); viewer.socket.send(JSON.stringify({ type: "request-lines" }));
  const lines = (await available).lines;
  assert.equal(lines.length, 2);
  const switched = message(viewer.socket, "sync-command");
  viewer.socket.send(JSON.stringify({ type: "switch-line", id: lines[1].id, position: 11 }));
  assert.equal((await switched).command.mediaUrl, alternate.url);
  viewer.socket.send(JSON.stringify({ type: "member-status", playback: { mediaUrl: alternate.url, position: 11, duration: 60, ready: true } }));
  const closed = once(viewer.socket, "close"); viewer.socket.close(); await closed;
  await request(server, `/api/admin/resources/${current.id}`, { admin: true, method: "PUT", body: { ...current, enabled: false } });
  const history = (await request(server, "/api/history", { cookie: owner.cookie })).data.history;
  const resume = await request(server, "/api/history/resume", { cookie: owner.cookie, method: "POST", body: { key: history[0].key } });
  assert.equal(resume.status, 200); assert.equal(resume.data.selection.collectionResourceId, alternate.id);
  assert.equal(resume.data.selection.resumePosition, 11);
  await server.restart();
  assert.equal((await request(server, "/api/resources")).data.groups[0].id, series.id);
});


test("collection routes are retired and bulk episode import creates an ordinary library series", async (context) => {
  const server = await fixture(context);
  for (const path of ["/api/collections", "/api/admin/collections"]) assert.equal((await request(server, path, { admin: true })).status, 404);
  assert.equal((await request(server, "/api/admin/collections", { admin: true, method: "POST", body: { title: "Old feature" } })).status, 404);
  assert.equal((await request(server, "/api/admin/collections/import", { admin: true, method: "POST", body: { resources: [] } })).status, 404);
  const resources = [2, 1].map((episode) => ({ title: `Imported · 第${episode}集`, seriesTitle: "Imported", episodeCount: 2, episodeLabel: `第${episode}集`, url: `https://media.example.com/imported-${episode}.mp4` }));
  assert.equal((await request(server, "/api/admin/resources/import", { method: "POST", body: { resources } })).status, 401);
  const imported = await request(server, "/api/admin/resources/import", { admin: true, method: "POST", body: { resources } });
  assert.equal(imported.status, 201); assert.equal(imported.data.resources.length, 2);
  const invalid = await request(server, "/api/admin/resources/import", { admin: true, method: "POST", body: { resources: [...resources, { title: "Invalid", url: "javascript:alert(1)" }] } });
  assert.equal(invalid.status, 400);
  const series = (await request(server, "/api/resources")).data.groups[0];
  assert.equal(series.items.length, 2); assert.equal(series.items[0].episodeLabel, "第1集");
  const owner = await register(server);
  const rejected = await enter(server, owner.cookie, { roomId: "OLDLIST", collectionId: "old-collection" }, "join-error");
  rejected.socket.close();
  const legacyPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${server.schema},public` });
  try {
    await legacyPool.query("INSERT INTO watch_history(user_id,content_key,media) VALUES($1,$2,$3::jsonb)", [owner.user.id, "old-collection", JSON.stringify({ title: "Old collection", collectionId: "old-collection", url: resources[0].url })]);
  } finally { await legacyPool.end(); }
  assert.equal((await request(server, "/api/history", { cookie: owner.cookie })).data.history[0].available, false);
  assert.equal((await request(server, "/api/history/resume", { cookie: owner.cookie, method: "POST", body: { key: "old-collection" } })).status, 404);
  assert.equal((await request(server, `/api/history/old-collection`, { cookie: owner.cookie, method: "DELETE" })).status, 200);
  const viewer = await enter(server, owner.cookie, { roomId: "IMPORTED", libraryGroupId: series.id, collectionResourceId: series.items[1].id });
  assert.equal(viewer.response.state.playlistIndex, 1);
  viewer.socket.close();
});
