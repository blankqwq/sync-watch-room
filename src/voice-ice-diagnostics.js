const CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"];
const CANDIDATE_PROTOCOLS = ["udp", "tcp"];
const RELAY_PROTOCOLS = ["udp", "tcp", "tls"];
const DIRECT_STATES = { succeeded: "succeeded", failed: "failed", "in-progress": "inProgress", waiting: "waiting", frozen: "frozen" };

function candidateType(candidate, side) {
  return candidate?.type === side && CANDIDATE_TYPES.includes(candidate.candidateType) ? candidate.candidateType : null;
}

function protocol(value, allowed) {
  return allowed.includes(value) ? value : null;
}

export function summarizeVoiceIce(reports) {
  const entries = reports ? [...reports.values()] : [];
  const pairs = entries.filter((report) => report.type === "candidate-pair");
  const transportPairs = entries.filter((report) => report.type === "transport" && report.selectedCandidatePairId)
    .map((report) => reports.get(report.selectedCandidatePairId));
  const transportPair = transportPairs.find((report) => report?.type === "candidate-pair");
  const nominated = pairs.filter((pair) => pair.state === "succeeded" && pair.nominated);
  const selectedPair = transportPair || (nominated.length === 1 ? nominated[0] : null);
  const local = selectedPair && reports.get(selectedPair.localCandidateId);
  const remote = selectedPair && reports.get(selectedPair.remoteCandidateId);
  const localType = candidateType(local, "local-candidate");
  const remoteType = candidateType(remote, "remote-candidate");
  const viaRelay = localType === "relay" || remoteType === "relay";
  const path = viaRelay ? "relay" : localType && remoteType ? "direct" : "checking";

  const directChecks = { status: "no-evidence", succeeded: 0, failed: 0, inProgress: 0, waiting: 0, frozen: 0 };
  for (const pair of pairs) {
    const left = candidateType(reports.get(pair.localCandidateId), "local-candidate");
    const right = candidateType(reports.get(pair.remoteCandidateId), "remote-candidate");
    if (left && right && left !== "relay" && right !== "relay" && Object.hasOwn(DIRECT_STATES, pair.state)) {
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
