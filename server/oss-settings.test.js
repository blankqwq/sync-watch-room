import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { createOssSettings } from "./oss-settings.js";

function testDatabase(initial) {
  let items = initial;
  const database = {
    items: () => structuredClone(items),
    fail: false,
    document(key, defaults) {
      assert.equal(key, "oss-settings.json");
      items ??= defaults;
      return {
        read: () => items,
        async update(change) {
          const next = change(items);
          if (database.fail) throw new Error("Write unavailable");
          items = structuredClone(next.items);
          return next.result;
        },
      };
    },
  };
  return database;
}

function fixture(context, env = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "watch-oss-settings-"));
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  return { config: loadConfig({ DATA_DIR: dataDir, ...env }), keyPath: join(dataDir, "oss-settings.key") };
}

test("complete OSS environment configuration is enabled without persisting credentials", async (context) => {
  const id = randomUUID();
  const secret = randomUUID();
  const { config, keyPath } = fixture(context, {
    OSS_REGION: "oss-cn-hangzhou", OSS_BUCKET: "demo-bucket", OSS_PUBLIC_URL: "https://cdn.example.com/",
    OSS_ACCESS_KEY_ID: id, OSS_ACCESS_KEY_SECRET: secret,
  });
  const database = testDatabase();
  const settings = createOssSettings(config, database);
  assert.deepEqual(settings.read(), {
    provider: "aliyun", enabled: true, region: "oss-cn-hangzhou", bucket: "demo-bucket", publicUrl: "https://cdn.example.com",
    hasAccessKeyId: true, hasAccessKeySecret: true,
  });
  const inherited = settings.current();
  assert.equal(settings.current(), inherited);
  assert.equal(inherited.client.objectUrl("videos/test.mp4"), "https://cdn.example.com/videos/test.mp4");
  await settings.update({ bucket: "other-bucket", accessKeyId: "", accessKeySecret: null });
  assert.deepEqual(database.items(), [{ bucket: "other-bucket" }]);
  assert.equal(existsSync(keyPath), false);
  assert.notEqual(settings.current(), inherited);
  assert.equal(settings.current().public.bucket, "other-bucket");
});

test("OSS stores admin credentials encrypted, preserves them while disabled and reloads a new client", async (context) => {
  const { config, keyPath } = fixture(context);
  const database = testDatabase();
  const settings = createOssSettings(config, database);
  const id = randomUUID();
  const secret = randomUUID();
  const disabled = settings.current();
  assert.equal(disabled.client, null);

  const saved = await settings.update({
    provider: "aliyun", enabled: false, region: "cn-hangzhou", bucket: "videos-prod", publicUrl: "https://cdn.example.com/media/",
    accessKeyId: id, accessKeySecret: secret,
  });
  assert.equal(saved.enabled, false);
  assert.equal(saved.hasAccessKeyId, true);
  assert.equal(saved.hasAccessKeySecret, true);
  assert.equal(settings.current().client, null);
  assert.notEqual(settings.current(), disabled);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(existsSync(join(config.dataDir, "turn-settings.key")), false);
  const [stored] = database.items();
  assert.ok(stored.accessKeyIdCiphertext);
  assert.ok(stored.accessKeySecretCiphertext);
  for (const value of [id, secret]) assert.ok(!JSON.stringify([saved, stored, settings.current().public]).includes(value));

  const reloaded = createOssSettings(config, testDatabase(database.items()));
  assert.deepEqual(reloaded.read(), saved);
  const reopened = await reloaded.update({ enabled: true, accessKeyId: "   ", accessKeySecret: "" });
  assert.equal(reopened.region, "oss-cn-hangzhou");
  assert.equal(reopened.enabled, true);
  const client = reloaded.current().client;
  const upload = await client.signUpload("movie.mp4", 128);
  const url = new URL(upload.uploadUrl);
  assert.equal(url.hostname, "videos-prod.oss-cn-hangzhou.aliyuncs.com");
  assert.ok(url.searchParams.get("x-oss-credential").startsWith(`${id}/`));
  assert.equal(upload.url, `https://cdn.example.com/media/${upload.key}`);
  assert.ok(!JSON.stringify(upload).includes(secret));

  await reloaded.update({ enabled: false });
  assert.equal(reloaded.current().client, null);
  assert.equal(reloaded.read().hasAccessKeyId, true);
  assert.equal(reloaded.read().hasAccessKeySecret, true);
});

test("incomplete bootstrap and invalid OSS settings stay disabled without leaking input", async (context) => {
  const secret = randomUUID();
  const { config, keyPath } = fixture(context, { OSS_REGION: "oss-cn-hangzhou", OSS_PUBLIC_URL: `https://user:${secret}@cdn.example.com/` });
  const database = testDatabase();
  const settings = createOssSettings(config, database);
  const initial = settings.current();
  assert.equal(initial.client, null);
  assert.equal(initial.public.publicUrl, "");
  assert.equal(settings.read().enabled, false);

  await assert.rejects(settings.update({ enabled: true, accessKeyId: secret }), /启用 OSS 需要填写/);
  for (const address of ["http://cdn.example.com", "https://cdn.example.com?", "https://cdn.example.com#", `https://cdn.example.com?token=${secret}`, `https://cdn.example.com/#${secret}`, `https://user:${secret}@cdn.example.com`]) {
    await assert.rejects(settings.update({ publicUrl: address }), { message: "OSS 公网地址需为不带凭证、查询参数或片段的 HTTPS 地址" });
  }
  await assert.rejects(settings.update({ region: "oss-cn-hangzhou.aliyuncs.com" }), /地域格式无效/);
  await assert.rejects(settings.update({ bucket: "bad.bucket" }), /存储桶名称无效/);
  await assert.rejects(settings.update({ accessKeySecret: `${secret}\ninvalid` }), { message: "OSS AccessKey Secret格式无效" });
  database.fail = true;
  await assert.rejects(settings.update({ bucket: "demo-bucket" }), /Write unavailable/);
  assert.equal(settings.current(), initial);
  assert.equal(existsSync(keyPath), false);
  assert.deepEqual(database.items(), []);
});
