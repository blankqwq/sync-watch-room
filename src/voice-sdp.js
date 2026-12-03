export function optimizeVoiceSdp(description) {
  if (!description || typeof description.sdp !== "string" || !description.sdp) return description;
  const lines = description.sdp.split(/\r\n|\n/);
  let opusPayload = null;
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?/i.exec(line);
    if (match) {
      opusPayload = match[1];
      break;
    }
  }
  if (!opusPayload) return description;

  const desiredParams = [
    ["useinbandfec", "1"],
    ["usedtx", "1"],
    ["stereo", "0"],
    ["sprop-stereo", "0"],
  ];
  const fmtpPrefix = `a=fmtp:${opusPayload} `;
  let foundFmtp = false;
  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    foundFmtp = true;
    const rawParams = line.slice(fmtpPrefix.length).trim();
    const entries = rawParams
      ? rawParams.split(";").map((item) => item.trim()).filter(Boolean)
      : [];
    const existingKeys = new Set(entries.map((entry) => entry.split("=", 1)[0].trim().toLowerCase()));
    for (const [key, value] of desiredParams) {
      if (!existingKeys.has(key)) entries.push(`${key}=${value}`);
    }
    return `${fmtpPrefix}${entries.join(";")}`;
  });

  if (!foundFmtp) {
    const rtpmapIndex = updated.findIndex((line) => line.startsWith(`a=rtpmap:${opusPayload} `));
    if (rtpmapIndex >= 0) {
      updated.splice(rtpmapIndex + 1, 0, `${fmtpPrefix}${desiredParams.map(([k, v]) => `${k}=${v}`).join(";")}`);
    }
  }

  const sdp = `${updated.join("\r\n")}`;
  if (sdp === description.sdp) return description;
  return { type: description.type, sdp };
}

export function enqueueSignal(queue, signal, maxSize = 128) {
  queue.push(signal);
  while (queue.length > maxSize) {
    const candidateIndex = queue.findIndex((item) => {
      const data = item?.data;
      return Boolean(data?.candidate) && !data.description && !data.reset && !data.retryId && !data.rebuild;
    });
    if (candidateIndex >= 0) queue.splice(candidateIndex, 1);
    else queue.shift();
  }
}
