import { createHmac } from "node:crypto";

const CLOUDFLARE_ICE_TIMEOUT_MS = 5000;

function validateUrls(urls, protocols, name) {
  for (const url of urls) {
    const protocol = url.split(":", 1)[0];
    if (!protocols.includes(protocol)) {
      throw new Error(`${name} contains an unsupported URL: ${url}`);
    }
  }
}

function cloudflareIceServers(entries) {
  const iceServers = [];
  let hasTurn = false;
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const urls = Array.isArray(entry?.urls) ? entry.urls : [entry?.urls];
    const stun = new Set();
    const turn = new Set();
    for (const url of urls) {
      if (typeof url !== "string") continue;
      const match = /^(stuns?|turns?):(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?(?:\?transport=(tcp|udp))?$/i.exec(url);
      if (!match) continue;
      const port = Number(match[2]);
      if (port === 53 || port === 0 || port > 65535) continue;
      const protocol = match[1].toLowerCase();
      if (protocol.startsWith("turn")) turn.add(url);
      else if (!match[3]) stun.add(url);
    }
    if (stun.size) iceServers.push({ urls: [...stun] });
    if (turn.size && typeof entry.username === "string" && entry.username.trim()
      && typeof entry.credential === "string" && entry.credential.trim()) {
      iceServers.push({ urls: [...turn], username: entry.username, credential: entry.credential });
      hasTurn = true;
    }
  }
  return hasTurn ? iceServers : null;
}

function createCloudflareIceServerProvider(config, fetchIce) {
  const { cloudflareTurnKeyId, cloudflareTurnApiToken, turnCredentialTtlSeconds } = config;
  if (!cloudflareTurnKeyId || !cloudflareTurnApiToken) {
    throw new Error("CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN are required when TURN_PROVIDER is cloudflare");
  }
  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cloudflareTurnKeyId)}/credentials/generate-ice-servers`;
  return async () => {
    let response;
    try {
      response = await fetchIce(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${cloudflareTurnApiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: turnCredentialTtlSeconds }),
        redirect: "error",
        signal: AbortSignal.timeout(CLOUDFLARE_ICE_TIMEOUT_MS),
      });
    } catch {
      throw new Error("Cloudflare TURN credentials request failed");
    }
    if (!response.ok) {
      const status = Number.isInteger(response.status) ? ` (HTTP ${response.status})` : "";
      throw new Error(`Cloudflare TURN credentials request failed${status}`);
    }
    let payload;
    try { payload = await response.json(); } catch {
      throw new Error("Cloudflare TURN credentials response is invalid");
    }
    const iceServers = cloudflareIceServers(payload?.iceServers);
    if (!iceServers) throw new Error("Cloudflare TURN credentials response is invalid");
    return iceServers;
  };
}

export function createIceServerProvider(config, now = () => Date.now(), fetchIce = fetch) {
  if (config.turnProvider === "cloudflare") return createCloudflareIceServerProvider(config, fetchIce);
  validateUrls(config.stunUrls, ["stun", "stuns"], "STUN_URLS");
  validateUrls(config.turnUrls, ["turn", "turns"], "TURN_URLS");
  if (config.turnUrls.length && !config.turnSharedSecret) {
    throw new Error("TURN_SHARED_SECRET is required when TURN_URLS is configured");
  }

  return (subject = "guest") => {
    const iceServers = [];
    if (config.stunUrls.length) iceServers.push({ urls: config.stunUrls });
    if (!config.turnUrls.length) return iceServers;

    const expiresAt = Math.floor(now() / 1000) + config.turnCredentialTtlSeconds;
    const safeSubject = String(subject).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "guest";
    const username = `${expiresAt}:${safeSubject}`;
    const credential = createHmac("sha1", config.turnSharedSecret).update(username).digest("base64");
    iceServers.push({ urls: config.turnUrls, username, credential });
    return iceServers;
  };
}
