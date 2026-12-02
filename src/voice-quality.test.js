import assert from "node:assert/strict";
import test from "node:test";
import { AUDIO_LOSS_WINDOW_MS, createAudioLossSampler } from "./voice-quality.js";

function audioReport(id, packetsReceived, packetsLost, extra = {}) {
  return { id, type: "inbound-rtp", kind: "audio", packetsReceived, packetsLost, ...extra };
}

test("counts only recent inbound audio packet deltas across tracks", () => {
  const sample = createAudioLossSampler();
  assert.equal(sample([audioReport("a", 9900, 100)], 0), null);
  assert.equal(sample([
    audioReport("a", 9990, 110),
    audioReport("b", 50, 5),
    audioReport("video", 10, 10, { kind: "video" }),
    audioReport("outbound", 10, 10, { type: "outbound-rtp" }),
  ], 2000), 10);
  assert.equal(sample([audioReport("b", 70, 10)], 4000), 20);
  assert.equal(sample([audioReport("b", 70, 10)], 8000), 20);
  assert.equal(sample([audioReport("b", 70, 10)], 10000), null);
  assert.equal(sample([], 12000), null);
  assert.equal(sample([audioReport("b", 90, 10)], 14000), null);
});

test("handles a counter reset, replacement track and unavailable reports", () => {
  const sample = createAudioLossSampler();
  assert.equal(sample([audioReport("a", 90, 10)], 0), null);
  assert.equal(sample([audioReport("a", 9, 1)], 2000), null);
  assert.equal(sample([audioReport("a", 18, 2)], 4000), 10);
  assert.equal(sample([audioReport("a", 40, 10, { trackIdentifier: "new-audio" })], 6000), null);
  assert.equal(sample([audioReport("a", 50, 10, { trackIdentifier: "new-audio" })], 8000), 0);
  assert.equal(sample([audioReport("a", 60, undefined, { trackIdentifier: "new-audio" })], 10000), null);
  assert.equal(sample([audioReport("a", 70, 10, { trackIdentifier: "new-audio" })], 12000), null);
  assert.equal(sample([audioReport("a", 80, 10, { trackIdentifier: "new-audio" })], 12000 + AUDIO_LOSS_WINDOW_MS + 1), null);
});

test("corrects revised loss estimates and handles full loss and negative counters", () => {
  const sample = createAudioLossSampler();
  assert.equal(sample([audioReport("a", 100, -5)], 0), null);
  assert.equal(sample([audioReport("a", 110, -1)], 2000), 0);
  assert.equal(sample([audioReport("a", 118, 2)], 4000), 10);
  assert.equal(sample([audioReport("a", 120, 0)], 6000), 0);
  assert.equal(sample([audioReport("a", 120, 5)], 12000), 100);
});
