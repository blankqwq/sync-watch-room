import { createCredentialStore } from "./credential-store.js";
import { createOss } from "./oss.js";

const credentialFields = ["accessKeyId", "accessKeySecret"];
const ciphertextField = (field) => `${field}Ciphertext`;

function text(value, label) {
  if (value == null) return "";
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value.trim())) throw new TypeError(`${label}格式无效`);
  return value.trim();
}

function normalizeRegion(value) {
  const region = text(value, "OSS 地域").toLowerCase();
  if (!region) return "";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) throw new TypeError("OSS 地域格式无效");
  return region.startsWith("oss-") || region.startsWith("vpc100-oss-cn-") ? region : `oss-${region}`;
}

function normalizeBucket(value) {
  const bucket = text(value, "OSS 存储桶");
  if (bucket && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new TypeError("OSS 存储桶名称无效");
  return bucket;
}

function normalizePublicUrl(value) {
  const address = text(value, "OSS 公网地址");
  if (!address) return "";
  const error = () => new TypeError("OSS 公网地址需为不带凭证、查询参数或片段的 HTTPS 地址");
  let url;
  try { url = new URL(address); } catch { throw error(); }
  if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(url.href)) throw error();
  return url.toString().replace(/\/+$/, "");
}

function normalizeCredential(value, label) {
  const credential = text(value, label);
  if (/\s/.test(credential)) throw new TypeError(`${label}格式无效`);
  return credential;
}

const publicFields = { region: normalizeRegion, bucket: normalizeBucket, publicUrl: normalizePublicUrl };
const credentialLabels = { accessKeyId: "OSS AccessKey ID", accessKeySecret: "OSS AccessKey Secret" };

function envValue(normalize, value) {
  try { return normalize(value); } catch { return ""; }
}

export function createOssSettings(config, database) {
  const document = database.document("oss-settings.json", []);
  const credentials = createCredentialStore(config.dataDir, "oss-settings.key");
  const env = {};
  for (const [field, normalize] of Object.entries(publicFields)) env[field] = envValue(normalize, config.oss[field]);
  for (const field of credentialFields) env[field] = envValue((value) => normalizeCredential(value, credentialLabels[field]), config.oss[field]);
  let loaded;
  let runtime;

  function masked(saved, pending = {}) {
    const region = saved?.region ?? env.region;
    const bucket = saved?.bucket ?? env.bucket;
    const publicUrl = saved?.publicUrl ?? env.publicUrl;
    const hasAccessKeyId = Boolean(pending.accessKeyId || saved?.accessKeyIdCiphertext || env.accessKeyId);
    const hasAccessKeySecret = Boolean(pending.accessKeySecret || saved?.accessKeySecretCiphertext || env.accessKeySecret);
    const enabled = saved?.enabled !== false && Boolean(region && bucket && publicUrl && hasAccessKeyId && hasAccessKeySecret);
    return { provider: "aliyun", enabled, region, bucket, publicUrl, hasAccessKeyId, hasAccessKeySecret };
  }

  function makeRuntime(saved, settings = masked(saved)) {
    const { enabled, bucket, region, publicUrl } = settings;
    const publicConfig = { enabled, bucket, region, publicUrl };
    if (!enabled) return { client: null, public: publicConfig };
    const options = { bucket, region, publicUrl };
    for (const field of credentialFields) {
      const ciphertext = saved?.[ciphertextField(field)];
      options[field] = ciphertext ? credentials.decrypt(ciphertext, field) : env[field];
    }
    let client;
    try { client = createOss(options); } catch { throw new TypeError("阿里云 OSS 配置无效"); }
    return { client, public: publicConfig };
  }

  function read() {
    return masked(document.read()[0]);
  }

  function current() {
    const saved = document.read()[0];
    if (!runtime || loaded !== saved) {
      runtime = makeRuntime(saved);
      loaded = saved;
    }
    return runtime;
  }

  function update(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("OSS 配置无效");
    if (input.provider !== undefined && input.provider !== "aliyun") throw new TypeError("仅支持阿里云 OSS");
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new TypeError("OSS 启用状态无效");
    return document.update((items) => {
      const previous = items[0];
      const next = { ...previous };
      if (input.enabled !== undefined) next.enabled = input.enabled;
      for (const [field, normalize] of Object.entries(publicFields)) {
        if (input[field] !== undefined) next[field] = normalize(input[field]);
      }
      const pending = {};
      for (const field of credentialFields) pending[field] = normalizeCredential(input[field], credentialLabels[field]);
      const settings = masked(next, pending);
      if (next.enabled && !settings.enabled) throw new TypeError("启用 OSS 需要填写地域、存储桶、公网地址和两项 AccessKey");

      const createKey = !credentialFields.some((field) => previous?.[ciphertextField(field)]);
      for (const field of credentialFields) {
        if (pending[field]) next[ciphertextField(field)] = credentials.encrypt(pending[field], field, createKey);
      }
      makeRuntime(next, settings);
      return { items: [next], result: settings };
    });
  }

  return { read, update, current };
}
