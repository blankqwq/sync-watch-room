import assert from "node:assert/strict";
import { createCipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { createTurnSettings } from "./turn-settings.js";

function testDatabase(initial) {
  let items = initial;
  let queue = Promise.resolve();
  const database = {
    fail: false,
    items: () => structuredClone(items),
    document(key, defaults) {
      assert.equal(key, "turn-settings.json");
      items ??= defaults;
      return {
        read: () => items,
        update(change) {
          const operation = queue.then(() => {
            const next = change(items);
            if (database.fail) throw new Error("Write unavailable");
            items = structuredClone(next.items);
            return next.result;
          });
          queue = operation.catch(() => {});
          return operation;
        },
      };
    },
  };
  return database;
}

function fixture(context, env = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "watch-turn-settings-"));
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  return { config: loadConfig({ DATA_DIR: dataDir, ...env }), keyPath: join(dataDir, "turn-settings.key") };
}

test("TURN settings inherit deployment credentials without saving or returning them", async (context) => {
  const inheritedSecret = randomUUID();
  const inheritedCloudToken = randomUUID();
  const { config, keyPath } = fixture(context, {
    STUN_URLS: "stun:stun.example.com:3478",
    TURN_URLS: `turn:turn.example.com:3478,turn:${inheritedSecret}@turn.example.com`,
    TURN_SHARED_SECRET: inheritedSecret,
    CLOUDFLARE_TURN_KEY_ID: "inherited-key",
    CLOUDFLARE_TURN_API_TOKEN: inheritedCloudToken,
  });
  const database = testDatabase();
  const settings = createTurnSettings(config, database);
  assert.deepEqual(settings.read(), {
    turnProvider: "coturn", stunUrls: ["stun:stun.example.com:3478"], turnUrls: ["turn:turn.example.com:3478"],
    turnCredentialTtlSeconds: 3600, cloudflareTurnKeyId: "inherited-key", hasCloudflareTurnApiToken: true, hasTurnSharedSecret: true,
  });
  const coturn = settings.current();
  assert.equal(settings.current(), coturn);
  assert.equal(coturn.createIceServers("member").length, 2);

  const saved = await settings.update({ turnProvider: "cloudflare", cloudflareTurnApiToken: "" });
  assert.equal(saved.turnProvider, "cloudflare");
  assert.equal(saved.hasCloudflareTurnApiToken, true);
  assert.deepEqual(database.items(), [{ turnProvider: "cloudflare" }]);
  assert.equal(existsSync(keyPath), false);
  assert.notEqual(settings.current(), coturn);
  assert.equal(settings.current().turnConfigured, true);
});

test("admin-written TURN credentials are encrypted and both providers survive reload and switches", async (context) => {
  const { config, keyPath } = fixture(context);
  const db = testDatabase();
  const settings = createTurnSettings(config, db);
  const localSecret = randomUUID();
  const cloudToken = randomUUID();
  const previous = settings.current();
  await settings.update({
    turnProvider: "cloudflare", cloudflareTurnKeyId: "new-key", cloudflareTurnApiToken: cloudToken,
    stunUrls: "stun:stun.example.com:3478\nstun:stun.example.com:3478", turnUrls: ["turn:turn.example.com:3478?transport=udp"],
    turnSharedSecret: localSecret, turnCredentialTtlSeconds: "1800",
  });
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  const saved = db.items()[0];
  assert.ok(saved.cloudflareTurnApiTokenCiphertext);
  assert.ok(saved.turnSharedSecretCiphertext);
  assert.ok(!JSON.stringify(saved).includes(localSecret));
  assert.ok(!JSON.stringify(saved).includes(cloudToken));
  assert.notEqual(settings.current(), previous);

  const fetch = context.mock.method(globalThis, "fetch", async (url, request) => {
    assert.match(url, /\/new-key\/credentials\/generate-ice-servers$/);
    assert.equal(request.headers.Authorization, `Bearer ${cloudToken}`);
    assert.deepEqual(JSON.parse(request.body), { ttl: 1800 });
    return Response.json({ iceServers: [{ urls: ["turns:turn.cloudflare.com:443"], username: "temporary", credential: "short-lived" }] });
  });
  const reloaded = createTurnSettings(config, testDatabase(db.items()));
  assert.equal(reloaded.read().hasCloudflareTurnApiToken, true);
  assert.equal(reloaded.read().hasTurnSharedSecret, true);
  assert.match(JSON.stringify(await reloaded.current().createIceServers()), /short-lived/);
  assert.equal(fetch.mock.callCount(), 1);

  const coturn = await reloaded.update({ turnProvider: "coturn", turnSharedSecret: "", cloudflareTurnKeyId: "", cloudflareTurnApiToken: "" });
  assert.equal(coturn.cloudflareTurnKeyId, "new-key");
  assert.deepEqual(coturn.turnUrls, ["turn:turn.example.com:3478?transport=udp"]);
  assert.deepEqual(coturn.stunUrls, ["stun:stun.example.com:3478"]);
  const [, relay] = reloaded.current().createIceServers("member");
  assert.equal(relay.credential, createHmac("sha1", localSecret).update(relay.username).digest("base64"));

  await reloaded.update({ turnProvider: "cloudflare", cloudflareTurnApiToken: "" });
  assert.match(JSON.stringify(await reloaded.current().createIceServers()), /short-lived/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("invalid or failed settings saves leave the live runtime unchanged", async (context) => {
  const { config } = fixture(context);
  const db = testDatabase();
  const settings = createTurnSettings(config, db);
  const original = settings.current();
  assert.equal(original.turnConfigured, false);
  assert.deepEqual(original.createIceServers(), [{ urls: config.stunUrls }]);

  await assert.rejects(settings.update({ turnProvider: "cloudflare" }), /需要填写密钥/);
  await assert.rejects(settings.update({ turnUrls: "turn:turn.example.com:3478" }), /需要填写共享密钥/);
  for (const value of ["https://stun.example.com", "stun:stun.example.com:65536", "stun:secret@stun.example.com", "stun:stun.example.com?transport=udp"]) {
    await assert.rejects(settings.update({ stunUrls: value }), { message: "STUN包含无效的 ICE 地址" });
  }
  await assert.rejects(settings.update({ cloudflareTurnKeyId: "path/part" }), /密钥 ID 格式无效/);
  await assert.rejects(settings.update({ turnCredentialTtlSeconds: 299 }), /有效期/);
  await assert.rejects(settings.update({ turnCredentialTtlSeconds: 86401 }), /有效期/);
  db.fail = true;
  await assert.rejects(settings.update({ stunUrls: "stun:stun.example.com:3478" }), /Write unavailable/);
  assert.equal(settings.current(), original);
  assert.deepEqual(db.items(), []);

  db.fail = false;
  await Promise.all([
    settings.update({ turnCredentialTtlSeconds: 7200 }),
    settings.update({ stunUrls: "stun:[2001:db8::1]:3478" }),
  ]);
  assert.equal(settings.current().turnCredentialTtlSeconds, 7200);
  assert.deepEqual(settings.current().createIceServers(), [{ urls: ["stun:[2001:db8::1]:3478"] }]);
  assert.notEqual(settings.current(), original);
});

test("losing the encryption key does not silently replace it or overwrite saved credentials", async (context) => {
  const { config, keyPath } = fixture(context);
  const db = testDatabase();
  const settings = createTurnSettings(config, db);
  await settings.update({ turnUrls: ["turn:turn.example.com"], turnSharedSecret: randomUUID() });
  const before = db.items();
  rmSync(keyPath);

  const reopened = createTurnSettings(config, db);
  assert.equal(reopened.read().hasTurnSharedSecret, true);
  assert.throws(() => reopened.current(), { message: "无法读取凭证加密密钥" });
  await assert.rejects(reopened.update({ turnSharedSecret: randomUUID() }), { message: "无法读取凭证加密密钥" });
  assert.equal(existsSync(keyPath), false);
  assert.deepEqual(db.items(), before);
});

test("the shared credential store reads existing TURN ciphertext and encryption keys", (context) => {
  const { config, keyPath } = fixture(context);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const secret = randomUUID();
  writeFileSync(keyPath, key, { mode: 0o600 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("turnSharedSecret"));
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const turnSharedSecretCiphertext = [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64url")).join(".");
  const database = testDatabase([{ turnUrls: ["turn:turn.example.com:3478"], turnSharedSecretCiphertext }]);
  const [, relay] = createTurnSettings(config, database).current().createIceServers("member");
  assert.equal(relay.credential, createHmac("sha1", secret).update(relay.username).digest("base64"));
});
