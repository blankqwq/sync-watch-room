import assert from "node:assert/strict";
import test from "node:test";
import { summarizeVoiceIce } from "./voice-ice-diagnostics.js";

const local = { id: "local-host-id", type: "local-candidate", candidateType: "host", protocol: "udp", address: "192.0.2.5" };
const remote = { id: "remote-address-id", type: "remote-candidate", candidateType: "srflx", protocol: "udp", address: "198.51.100.1" };
const relay = {
  id: "local-turn-id", type: "local-candidate", candidateType: "relay", protocol: "udp", relayProtocol: "tls",
  url: "turns:turn.example.com:443?transport=tcp", address: "203.0.113.3", usernameFragment: "private-fragment",
};

function pair(id, state, localCandidate = local, nominated = false) {
  return { id, type: "candidate-pair", state, nominated, localCandidateId: localCandidate.id, remoteCandidateId: remote.id, currentRoundTripTime: 0.194 };
}

function reports(...entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test("prefers the transport's selected TURN pair and explains an unused successful direct pair", () => {
  const selected = pair("private-selected-id", "succeeded", relay, true);
  const direct = pair("private-direct-id", "succeeded", local, true);
  const transport = { id: "transport-id", type: "transport", selectedCandidatePairId: selected.id };
  const summary = summarizeVoiceIce(reports(direct, remote, relay, transport, selected, local));
  assert.equal(summary.selectedPair, selected);
  assert.equal(summary.path, "relay");
  assert.deepEqual(summary.details, {
    route: "TURN",
    selectionSource: "transport",
    localTypes: ["host", "relay"],
    remoteTypes: ["srflx"],
    directChecks: { status: "succeeded-not-selected", succeeded: 1, failed: 0, inProgress: 0, waiting: 0, frozen: 0 },
    pair: { local: "relay", remote: "srflx", protocol: "udp", relayProtocol: "tls" },
  });
  assert.deepEqual(summarizeVoiceIce(reports(local, selected, transport, relay, remote, direct)).details, summary.details);
  const log = JSON.stringify(summary.details);
  for (const value of [local.id, remote.id, relay.id, relay.url, relay.address, relay.usernameFragment, selected.id, "0.194"]) {
    assert.ok(!log.includes(value));
  }
});

test("uses a succeeded nominated pair as fallback and leaves unavailable candidate details unknown", () => {
  const selected = pair("direct", "succeeded", local, true);
  assert.equal(summarizeVoiceIce(reports(local, remote, selected)).path, "direct");
  assert.equal(summarizeVoiceIce(reports(local, remote, selected)).details.selectionSource, "nominated");
  assert.equal(summarizeVoiceIce(reports(local, remote, relay, selected, pair("other", "succeeded", relay, true))).path, "checking");
  assert.equal(summarizeVoiceIce(reports(local, remote, selected)).details.directChecks.status, "selected");
  const partial = summarizeVoiceIce(reports(local, selected));
  assert.equal(partial.selectedPair, selected);
  assert.equal(partial.path, "checking");
  assert.equal(partial.details.pair.remote, null);
  assert.equal(partial.details.directChecks.status, "no-evidence");
});

test("distinguishes direct checks from relay checks and incomplete stats", () => {
  for (const [state, status] of [["waiting", "pending"], ["frozen", "pending"], ["in-progress", "in-progress"], ["failed", "failed"], ["succeeded", "succeeded"]]) {
    const summary = summarizeVoiceIce(reports(local, remote, pair("direct", state)));
    assert.equal(summary.details.directChecks.status, status);
    assert.equal(summary.path, "checking");
  }
  assert.equal(summarizeVoiceIce(reports(local, remote)).details.directChecks.status, "no-evidence");
  assert.equal(summarizeVoiceIce(reports(relay, remote, pair("relay-failed", "failed", relay))).details.directChecks.status, "no-evidence");
  assert.equal(summarizeVoiceIce(new Map()).details.route, "待定");
});
