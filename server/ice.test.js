import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createIceServerProvider } from "./ice.js";

test("createIceServerProvider signs temporary TURN credentials", () => {
  const config = {
    stunUrls: ["stun:turn.example.com:3478"],
    turnUrls: ["turn:turn.example.com:3478?transport=udp"],
    turnSharedSecret: "shared-secret",
    turnCredentialTtlSeconds: 3600,
  };
  const createIceServers = createIceServerProvider(config, () => 1_700_000_000_000);
  const iceServers = createIceServers("member-1");
  const username = "1700003600:member-1";

  assert.deepEqual(iceServers[0], { urls: config.stunUrls });
  assert.equal(iceServers[1].username, username);
  assert.equal(
    iceServers[1].credential,
    createHmac("sha1", "shared-secret").update(username).digest("base64"),
  );
});

test("createIceServerProvider requires a secret for TURN", () => {
  assert.throws(() => createIceServerProvider({
    stunUrls: [],
    turnUrls: ["turn:turn.example.com:3478"],
    turnSharedSecret: "",
    turnCredentialTtlSeconds: 3600,
  }), /TURN_SHARED_SECRET is required/);
});

const cloudflareConfig = {
  turnProvider: "cloudflare",
  cloudflareTurnKeyId: "test-key",
  cloudflareTurnApiToken: "server-only-token",
  turnCredentialTtlSeconds: 1800,
};

test("Cloudflare generates temporary credentials and returns only browser ICE server fields", async () => {
  const createIceServers = createIceServerProvider(cloudflareConfig, undefined, async (url, request) => {
    assert.equal(url, "https://rtc.live.cloudflare.com/v1/turn/keys/test-key/credentials/generate-ice-servers");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.Authorization, `Bearer ${cloudflareConfig.cloudflareTurnApiToken}`);
    assert.equal(request.headers["Content-Type"], "application/json");
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(request.body), { ttl: 1800 });
    return Response.json({ iceServers: [
      { urls: "stun:stun.cloudflare.com:3478", credential: "ignored" },
      {
        urls: ["turn:turn.cloudflare.com:53?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp", "turns:turn.cloudflare.com:443?transport=tcp", "https://turn.cloudflare.com", "turn:turn.cloudflare.com:70000"],
        username: "opaque-username", credential: "temporary-password", token: cloudflareConfig.cloudflareTurnApiToken,
      },
      { urls: ["turn:turn.cloudflare.com:3478?transport=udp"] },
    ] }, { status: 201 });
  });

  assert.deepEqual(await createIceServers("member-1"), [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: ["turns:turn.cloudflare.com:443?transport=tcp"], username: "opaque-username", credential: "temporary-password" },
  ]);
});

test("Cloudflare errors include no upstream response body or token", async () => {
  const secret = cloudflareConfig.cloudflareTurnApiToken;
  const upstream = createIceServerProvider(cloudflareConfig, undefined, async () => new Response(secret, { status: 401 }));
  await assert.rejects(upstream, { message: "Cloudflare TURN credentials request failed (HTTP 401)" });
  const timeout = createIceServerProvider(cloudflareConfig, undefined, async () => { throw new Error(secret); });
  await assert.rejects(timeout, { message: "Cloudflare TURN credentials request failed" });
  const malformed = createIceServerProvider(cloudflareConfig, undefined, async () => new Response(secret));
  await assert.rejects(malformed, { message: "Cloudflare TURN credentials response is invalid" });
  const noRelay = createIceServerProvider(cloudflareConfig, undefined, async () => Response.json({ iceServers: [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    { urls: ["turn:turn.cloudflare.com:53?transport=udp"], username: "ephemeral", credential: "test" },
  ] }));
  await assert.rejects(noRelay, { message: "Cloudflare TURN credentials response is invalid" });
});
