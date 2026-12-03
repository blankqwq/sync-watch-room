import { isIP } from "node:net";
import { createCredentialStore } from "./credential-store.js";
import { createIceServerProvider } from "./ice.js";

const credentialFields = ["turnSharedSecret", "cloudflareTurnApiToken"];
const ciphertextField = (field) => `${field}Ciphertext`;
const stunProtocols = ["stun", "stuns"];
const turnProtocols = ["turn", "turns"];

function validUrl(url, protocols) {
  const match = /^(stuns?|turns?):(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(tcp|udp))?$/.exec(url);
  if (!match || !protocols.includes(match[1])) return false;
  const [, scheme, host, port, transport] = match;
  const validHost = host.startsWith("[")
    ? isIP(host.slice(1, -1)) === 6
    : host.length <= 253 && host.replace(/\.$/, "").split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  return validHost && (!port || (Number(port) >= 1 && Number(port) <= 65535)) && (!transport || scheme.startsWith("turn"));
}

function parseUrls(value, protocols, label) {
  const entries = typeof value === "string" ? value.split(/[\n,]/) : value;
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string")) throw new TypeError(`${label} 地址需为列表`);
  const urls = entries.map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (urls.some((url) => !validUrl(url, protocols))) throw new TypeError(`${label}包含无效的 ICE 地址`);
  return [...new Set(urls)];
}

function readCredential(value, field) {
  if (value == null) return "";
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value.trim())) throw new TypeError(`${field}格式无效`);
  return value.trim();
}

export function createTurnSettings(config, database) {
  const document = database.document("turn-settings.json", []);
  const credentials = createCredentialStore(config.dataDir, "turn-settings.key");
  const stunUrls = config.stunUrls.map((url) => url.toLowerCase()).filter((url) => validUrl(url, stunProtocols));
  const turnUrls = config.turnUrls.map((url) => url.toLowerCase()).filter((url) => validUrl(url, turnProtocols));
  let loaded;
  let runtime;
  let revision = 0;

  function publicSettings(saved) {
    return {
      turnProvider: saved?.turnProvider ?? config.turnProvider ?? "coturn",
      stunUrls: [...(saved?.stunUrls ?? stunUrls)],
      turnUrls: [...(saved?.turnUrls ?? turnUrls)],
      turnCredentialTtlSeconds: saved?.turnCredentialTtlSeconds ?? config.turnCredentialTtlSeconds,
      cloudflareTurnKeyId: saved?.cloudflareTurnKeyId ?? config.cloudflareTurnKeyId ?? "",
      hasCloudflareTurnApiToken: Boolean(saved?.cloudflareTurnApiTokenCiphertext || config.cloudflareTurnApiToken),
      hasTurnSharedSecret: Boolean(saved?.turnSharedSecretCiphertext || config.turnSharedSecret),
    };
  }

  function makeRuntime(saved, requireCredentials = false) {
    const settings = publicSettings(saved);
    const { turnProvider, turnCredentialTtlSeconds } = settings;
    const cloudflare = turnProvider === "cloudflare";
    const turnConfigured = cloudflare
      ? Boolean(settings.cloudflareTurnKeyId && settings.hasCloudflareTurnApiToken)
      : settings.turnUrls.length > 0 && settings.hasTurnSharedSecret;
    if (requireCredentials && !turnConfigured) {
      if (cloudflare) throw new TypeError("启用 Cloudflare TURN 需要填写密钥 ID 和密钥");
      if (settings.turnUrls.length) throw new TypeError("配置 coturn 中继地址时需要填写共享密钥");
    }
    const providerConfig = { ...settings, turnProvider: turnConfigured && cloudflare ? "cloudflare" : "coturn", turnUrls: turnConfigured ? settings.turnUrls : [] };
    if (turnConfigured) {
      const field = cloudflare ? "cloudflareTurnApiToken" : "turnSharedSecret";
      const ciphertext = saved?.[ciphertextField(field)];
      providerConfig[field] = ciphertext ? credentials.decrypt(ciphertext, field) : config[field];
    }
    let createIceServers;
    try { createIceServers = createIceServerProvider(providerConfig); } catch {
      throw new Error("TURN 配置无效");
    }
    return { turnProvider, turnConfigured, turnCredentialTtlSeconds, createIceServers };
  }

  function read() {
    return publicSettings(document.read()[0]);
  }

  function current() {
    const saved = document.read()[0];
    if (!runtime || saved !== loaded) {
      runtime = makeRuntime(saved);
      runtime.revision = ++revision;
      loaded = saved;
    }
    return runtime;
  }

  function update(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("TURN 配置无效");
    return document.update((items) => {
      const previous = items[0];
      const next = { ...previous };
      if (input.turnProvider !== undefined) {
        if (!["coturn", "cloudflare"].includes(input.turnProvider)) throw new TypeError("TURN 提供方需为 coturn 或 cloudflare");
        next.turnProvider = input.turnProvider;
      }
      if (input.stunUrls !== undefined) next.stunUrls = parseUrls(input.stunUrls, stunProtocols, "STUN");
      if (input.turnUrls !== undefined) next.turnUrls = parseUrls(input.turnUrls, turnProtocols, "TURN");
      if (input.turnCredentialTtlSeconds !== undefined) {
        const value = input.turnCredentialTtlSeconds;
        const ttl = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
        if (!Number.isInteger(ttl) || ttl < 300 || ttl > 86400) throw new TypeError("TURN 临时凭证有效期需为 300–86400 秒");
        next.turnCredentialTtlSeconds = ttl;
      }
      const keyId = readCredential(input.cloudflareTurnKeyId, "Cloudflare 密钥 ID");
      if (keyId) {
        if (!/^[a-zA-Z0-9_-]+$/.test(keyId)) throw new TypeError("Cloudflare 密钥 ID 格式无效");
        next.cloudflareTurnKeyId = keyId;
      }
      const createKey = !credentialFields.some((field) => previous?.[ciphertextField(field)]);
      for (const field of credentialFields) {
        const label = field === "turnSharedSecret" ? "coturn 共享密钥" : "Cloudflare 密钥";
        const value = readCredential(input[field], label);
        if (!value) continue;
        next[ciphertextField(field)] = credentials.encrypt(value, field, createKey);
      }
      makeRuntime(next, true);
      return { items: [next], result: publicSettings(next) };
    });
  }

  return { read, update, current };
}
