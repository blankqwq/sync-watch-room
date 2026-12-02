import assert from "node:assert/strict";
import test from "node:test";
import { memberSyncIssue, MAX_DRIFT_SECONDS, MAX_SYNC_DELAY_MS, MAX_SYNC_RTT_MS, SYNC_LEASE_MS } from "../shared/sync.js";

const now = 2000;
const state = { mediaUrl: "https://example.com/video.mp4", position: 10, sequence: 2 };
const playback = { mediaUrl: state.mediaUrl, position: 10, sequence: 2, sampledAt: now, syncRttMs: 20, paused: false, ready: true, buffering: false };

function issue(patch = {}, { statusAt = now, starting = false, target = state } = {}) {
  return memberSyncIssue({ statusAt, playback: { ...playback, ...patch } }, target, now, starting);
}

test("sync policy compensates transit time and checks latency independently from report freshness", () => {
  assert.equal(issue({ position: 9.95, sampledAt: now - 50, syncRttMs: 500 }), "");
  assert.equal(issue({ position: 10 - MAX_SYNC_DELAY_MS / 1000, sampledAt: now - MAX_SYNC_DELAY_MS, syncRttMs: MAX_SYNC_RTT_MS }, { statusAt: now - SYNC_LEASE_MS }), "");
  assert.equal(issue({ sampledAt: now - MAX_SYNC_DELAY_MS - 1 }), "同步信号延迟");
  assert.equal(issue({ sampledAt: now + 101 }), "同步信号延迟");
  assert.equal(issue({ syncRttMs: MAX_SYNC_RTT_MS + 1 }), "同步信号延迟");
  assert.equal(issue({}, { statusAt: now - SYNC_LEASE_MS - 1 }), "同步信号延迟");
});

test("sync policy tolerates drift during playback and still requires readiness and alignment at startup", () => {
  const zero = { ...state, position: 0 };
  assert.equal(issue({ position: MAX_DRIFT_SECONDS }, { target: zero }), "");
  assert.equal(issue({ position: MAX_DRIFT_SECONDS + 0.01 }, { target: zero }), "播放进度偏差");
  assert.equal(issue({ paused: true }), "播放进度偏差");
  assert.equal(issue({ buffering: true }), "等待缓冲");
  assert.equal(issue({ ready: false }, { starting: true }), "等待缓冲");
  assert.equal(issue({ sequence: 1 }, { starting: true }), "等待进度确认");
  assert.equal(issue({ paused: true }, { starting: true }), "");
  assert.equal(issue({ position: 10.1, paused: true }, { starting: true }), "等待进度对齐");
});
