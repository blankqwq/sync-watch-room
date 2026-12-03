import assert from "node:assert/strict";
import test from "node:test";
import { describeVoiceIce, summarizeVoiceIce } from "./voice-ice-diagnostics.js";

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
    directChecks: { status: "succeeded-not-selected", succeeded: 1, failed: 0, inProgress: 0, waiting: 0, frozen: 0, requestsSent: null, responsesReceived: null },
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

test("does not report a failed or missing transport pair as an active path", () => {
  const failed = { ...pair("failed-direct", "failed", local, true), requestsSent: 3, responsesReceived: 0 };
  const fallback = pair("relayed", "succeeded", relay, true);
  for (const selectedCandidatePairId of [failed.id, "missing"]) {
    const transport = { id: "transport", type: "transport", selectedCandidatePairId };
    const summary = summarizeVoiceIce(reports(local, remote, relay, failed, fallback, transport));
    assert.equal(summary.selectedPair, null);
    assert.equal(summary.path, "checking");
    assert.equal(summary.details.selectionSource, null);
    assert.equal(summary.details.directChecks.status, "failed");
    assert.match(describeVoiceIce(summary.details), /尚未确定.*直连检测失败.*尚无响应/);
  }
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

test("sums complete direct check counters and ignores relay and unclassified pairs", () => {
  const first = { ...pair("direct-first", "failed"), requestsSent: 5, responsesReceived: 0 };
  const second = { ...pair("direct-second", "in-progress"), requestsSent: 2, responsesReceived: 0 };
  const relayed = { ...pair("relayed", "succeeded", relay, true), requestsSent: 200, responsesReceived: 100 };
  const unclassified = { ...pair("unclassified", "failed"), localCandidateId: "unavailable", requestsSent: 100, responsesReceived: 100 };
  const check = (...pairs) => summarizeVoiceIce(reports(local, remote, relay, ...pairs)).details.directChecks;
  assert.deepEqual(check(first, second, relayed, unclassified), {
    status: "in-progress", succeeded: 0, failed: 1, inProgress: 1, waiting: 0, frozen: 0, requestsSent: 7, responsesReceived: 0,
  });
  assert.equal(check(first, { ...second, requestsSent: undefined }).requestsSent, null);
  assert.equal(check(first, { ...second, responsesReceived: -2 }).responsesReceived, null);
  assert.equal(check(relayed, unclassified).responsesReceived, null);
});

test("explains selected paths and observed checks without guessing why a path failed", () => {
  const describe = (route, status) => describeVoiceIce({ route, directChecks: { status } });
  assert.equal(describe("P2P", "selected"), "当前选中的语音路径是 P2P 直连。");
  assert.match(describe("TURN", "succeeded-not-selected"), /通过检测，当前未选用/);
  assert.match(describe("TURN", "failed"), /已观测到直连检测失败/);
  assert.match(describe("TURN", "in-progress"), /直连检测仍在进行/);
  assert.match(describe("TURN", "pending"), /正在等待检测/);
  assert.match(describe("TURN", "no-evidence"), /暂无直连检测结果/);
  const noReply = { route: "TURN", directChecks: { status: "in-progress", requestsSent: 7, responsesReceived: 0 } };
  assert.match(describeVoiceIce(noReply), /本机已发送直连探测，当前统计中尚无响应/);
  noReply.directChecks.responsesReceived = null;
  assert.doesNotMatch(describeVoiceIce(noReply), /尚无响应/);
  assert.match(describe("待定", "succeeded"), /暂未确认选中的路径/);
  assert.equal(describeVoiceIce(null), "语音路径尚未确定，暂无直连检测结果。");
});
