const CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"];
const CANDIDATE_PROTOCOLS = ["udp", "tcp"];
const RELAY_PROTOCOLS = ["udp", "tcp", "tls"];
const DIRECT_STATES = { succeeded: "succeeded", failed: "failed", "in-progress": "inProgress", waiting: "waiting", frozen: "frozen" };
const DIRECT_CHECK_MESSAGES = {
  "succeeded-not-selected": "有直连路径通过检测，当前未选用",
  succeeded: "有直连路径通过检测，暂未确认选中的路径",
  "in-progress": "直连检测仍在进行",
  pending: "直连候选正在等待检测",
  failed: "已观测到直连检测失败，暂未发现通过检测的直连路径",
};

function candidateType(candidate, side) {
  return candidate?.type === side && CANDIDATE_TYPES.includes(candidate.candidateType) ? candidate.candidateType : null;
}

function protocol(value, allowed) {
  return allowed.includes(value) ? value : null;
}

function sumPairCounter(pairs, name) {
  if (!pairs.length) return null;
  let total = 0;
  for (const pair of pairs) {
    const value = pair[name];
    if (!Number.isSafeInteger(value) || value < 0) return null;
    total += value;
  }
  return Number.isSafeInteger(total) ? total : null;
}

export function summarizeVoiceIce(reports) {
  const entries = reports ? [...reports.values()] : [];
  const pairs = entries.filter((report) => report.type === "candidate-pair");
  const transportSelections = entries.filter((report) => report.type === "transport" && report.selectedCandidatePairId);
  const transportPair = transportSelections.map((report) => reports.get(report.selectedCandidatePairId))
    .find((report) => report?.type === "candidate-pair" && report.state === "succeeded");
  const nominated = pairs.filter((pair) => pair.state === "succeeded" && pair.nominated);
  const selectedPair = transportPair || (!transportSelections.length && nominated.length === 1 ? nominated[0] : null);
  const local = selectedPair && reports.get(selectedPair.localCandidateId);
  const remote = selectedPair && reports.get(selectedPair.remoteCandidateId);
  const localType = candidateType(local, "local-candidate");
  const remoteType = candidateType(remote, "remote-candidate");
  const viaRelay = localType === "relay" || remoteType === "relay";
  const path = viaRelay ? "relay" : localType && remoteType ? "direct" : "checking";

  const directPairs = pairs.filter((pair) => {
    const left = candidateType(reports.get(pair.localCandidateId), "local-candidate");
    const right = candidateType(reports.get(pair.remoteCandidateId), "remote-candidate");
    return left && right && left !== "relay" && right !== "relay";
  });
  const directChecks = {
    status: "no-evidence", succeeded: 0, failed: 0, inProgress: 0, waiting: 0, frozen: 0,
    requestsSent: sumPairCounter(directPairs, "requestsSent"),
    responsesReceived: sumPairCounter(directPairs, "responsesReceived"),
  };
  for (const pair of directPairs) {
    if (Object.hasOwn(DIRECT_STATES, pair.state)) {
      directChecks[DIRECT_STATES[pair.state]] += 1;
    }
  }
  if (path === "direct") directChecks.status = "selected";
  else if (directChecks.succeeded) directChecks.status = selectedPair ? "succeeded-not-selected" : "succeeded";
  else if (directChecks.inProgress) directChecks.status = "in-progress";
  else if (directChecks.waiting || directChecks.frozen) directChecks.status = "pending";
  else if (directChecks.failed) directChecks.status = "failed";

  const details = {
    route: path === "relay" ? "TURN" : path === "direct" ? "P2P" : "待定",
    selectionSource: transportPair ? "transport" : selectedPair ? "nominated" : null,
    localTypes: CANDIDATE_TYPES.filter((type) => entries.some((report) => candidateType(report, "local-candidate") === type)),
    remoteTypes: CANDIDATE_TYPES.filter((type) => entries.some((report) => candidateType(report, "remote-candidate") === type)),
    directChecks,
    pair: selectedPair ? {
      local: localType,
      remote: remoteType,
      protocol: protocol(local?.protocol, CANDIDATE_PROTOCOLS) || protocol(remote?.protocol, CANDIDATE_PROTOCOLS),
      relayProtocol: localType === "relay" ? protocol(local.relayProtocol, RELAY_PROTOCOLS) : null,
    } : null,
  };
  return { selectedPair, path, details };
}

export function describeVoiceIce(details) {
  if (details?.route === "P2P") return "当前选中的语音路径是 P2P 直连。";
  const route = details?.route === "TURN" ? "当前语音走 TURN 中继" : "语音路径尚未确定";
  const status = details?.directChecks?.status;
  let direct = Object.hasOwn(DIRECT_CHECK_MESSAGES, status) ? DIRECT_CHECK_MESSAGES[status] : "暂无直连检测结果";
  if (details?.directChecks?.requestsSent > 0 && details.directChecks.responsesReceived === 0) {
    direct += "。本机已发送直连探测，当前统计中尚无响应";
  }
  return `${route}，${direct}。`;
}
