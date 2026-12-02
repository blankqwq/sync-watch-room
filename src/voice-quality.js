export const AUDIO_LOSS_WINDOW_MS = 6000;

export function createAudioLossSampler() {
  let tracks = new Map();

  return (reports, now) => {
    const liveTracks = new Map();
    let received = 0;
    let lost = 0;
    reports.forEach((report) => {
      if (report.type !== "inbound-rtp" || (report.kind || report.mediaType) !== "audio" || report.isRemote) return;
      if (!Number.isFinite(report.packetsReceived) || report.packetsReceived < 0 || !Number.isFinite(report.packetsLost)) return;

      const previous = tracks.get(report.id);
      const sameTrack = previous && previous.ssrc === report.ssrc && previous.trackIdentifier === report.trackIdentifier;
      const samples = sameTrack && report.packetsReceived >= previous.samples.at(-1).received
        ? previous.samples.filter((sample) => sample.time >= now - AUDIO_LOSS_WINDOW_MS)
        : [];
      const baseline = samples[0];
      const sample = { time: now, received: report.packetsReceived, lost: Math.max(0, report.packetsLost) };
      if (baseline) {
        received += sample.received - baseline.received;
        lost += Math.max(0, sample.lost - baseline.lost);
      }
      samples.push(sample);
      liveTracks.set(report.id, { samples, ssrc: report.ssrc, trackIdentifier: report.trackIdentifier });
    });
    tracks = liveTracks;

    return received + lost > 0 ? (lost / (received + lost)) * 100 : null;
  };
}
