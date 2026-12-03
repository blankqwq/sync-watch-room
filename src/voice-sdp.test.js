import test from "node:test";
import assert from "node:assert/strict";
import { enqueueSignal, optimizeVoiceSdp } from "./voice-sdp.js";

test("optimizeVoiceSdp enables Opus FEC, DTX, and mono params without clobbering existing fmtp", () => {
  const input = {
    type: "offer",
    sdp: [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
    ].join("\r\n"),
  };
  const optimized = optimizeVoiceSdp(input);
  assert.equal(optimized.type, "offer");
  assert.match(optimized.sdp, /a=fmtp:111 minptime=10;useinbandfec=1;usedtx=1;stereo=0;sprop-stereo=0/);
  assert.equal(optimized.sdp.match(/useinbandfec=/g).length, 1);
});

test("optimizeVoiceSdp leaves non-SDP or non-Opus descriptions unchanged", () => {
  const mockDesc = { type: "offer" };
  assert.equal(optimizeVoiceSdp(mockDesc), mockDesc);
  const pcmu = { type: "answer", sdp: "v=0\r\na=rtpmap:0 PCMU/8000" };
  assert.equal(optimizeVoiceSdp(pcmu), pcmu);
});

test("enqueueSignal evicts older ICE candidates before SDP descriptions or resets", () => {
  const queue = [];
  enqueueSignal(queue, { data: { description: { type: "offer" } } }, 3);
  enqueueSignal(queue, { data: { candidate: { candidate: "c1" } } }, 3);
  enqueueSignal(queue, { data: { candidate: { candidate: "c2" } } }, 3);
  enqueueSignal(queue, { data: { candidate: { candidate: "c3" } } }, 3);

  assert.equal(queue.length, 3);
  assert.deepEqual(queue[0].data.description, { type: "offer" });
  assert.equal(queue[1].data.candidate.candidate, "c2");
  assert.equal(queue[2].data.candidate.candidate, "c3");
});
