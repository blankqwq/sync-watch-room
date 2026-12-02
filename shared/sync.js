export const SYNC_TICK_MS = 100;
export const SYNC_IDLE_TICK_MS = 300;
export const SYNC_PROTOCOL = 4;
export const SYNC_LEASE_MS = 1000;
export const SYNC_ISSUE_GRACE_MS = 600;
export const MEMBER_STATUS_UPDATE_MS = 300;
export const MAX_SYNC_DELAY_MS = 600;
export const MAX_SYNC_RTT_MS = 1000;
export const MAX_DRIFT_SECONDS = 0.6;
export const ALIGN_TOLERANCE_SECONDS = 0.08;

export function memberStatusChanged(previous, current) {
  const before = previous?.playback;
  const after = current.playback;
  if (!before) return true;
  return before.mediaUrl !== after.mediaUrl || before.sequence !== after.sequence || before.paused !== after.paused
    || before.ready !== after.ready || before.buffering !== after.buffering
    || previous.network?.connectionState !== current.network?.connectionState || previous.network?.path !== current.network?.path;
}

export function reportedPosition(playback, now) {
  const elapsed = playback.paused || playback.buffering || !playback.ready ? 0 : Math.max(0, now - playback.sampledAt) / 1000;
  return playback.position + elapsed;
}

export function memberSyncIssue(member, state, now, starting = false) {
  const playback = member.playback;
  if (!playback || playback.mediaUrl !== state.mediaUrl) return "等待片源";
  if (now - member.statusAt > SYNC_LEASE_MS || now - playback.sampledAt > MAX_SYNC_DELAY_MS || playback.sampledAt > now + 100 || playback.syncRttMs > MAX_SYNC_RTT_MS) return "同步信号延迟";
  if (!playback.ready || playback.buffering) return "等待缓冲";
  if (playback.sequence !== state.sequence) return "等待进度确认";
  if (starting && (!playback.paused || Math.abs(playback.position - state.position) > ALIGN_TOLERANCE_SECONDS)) return "等待进度对齐";
  if (!starting && (playback.paused || Math.abs(reportedPosition(playback, now) - state.position) > MAX_DRIFT_SECONDS)) return "播放进度偏差";
  return "";
}
