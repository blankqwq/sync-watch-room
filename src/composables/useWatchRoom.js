import { computed, nextTick, onBeforeUnmount, reactive, ref } from "vue";
import { SYNC_TICK_MS, SYNC_IDLE_TICK_MS, SYNC_LEASE_MS, SYNC_PROTOCOL, MEMBER_STATUS_UPDATE_MS, MAX_SYNC_DELAY_MS, MAX_SYNC_RTT_MS, ALIGN_TOLERANCE_SECONDS, memberStatusChanged } from "../../shared/sync.js";
import { checkMediaAvailability, clearMediaFailure, markMediaAvailable, markMediaUnavailable } from "../media-availability.js";
import { describeHlsError } from "../media-errors.js";

const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const COMMAND_DELAY_MS = 180;
const MIN_BUFFER_AHEAD_SECONDS = 1.5;
const ICE_SERVER_REQUEST_TIMEOUT_MS = 5000;
const PEER_DISCONNECTED_GRACE_MS = 4000;
const PEER_CONNECT_TIMEOUT_MS = 15000;
const JOIN_TIMEOUT_MS = 8000;
const MAX_RECONNECT_ATTEMPTS = 4;
const STABLE_CONNECTION_MS = 15000;
const CLOCK_PING_INTERVAL_MS = 500;
const MAX_MISSED_CLOCK_PONGS = 16;

function createRequestId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, "0")).join("");
}

function resolveIceServers() {
  const configuredServers = import.meta.env?.VITE_ICE_SERVERS;
  if (!configuredServers) return DEFAULT_ICE_SERVERS;
  try {
    const servers = JSON.parse(configuredServers);
    if (Array.isArray(servers) && servers.length) return servers;
  } catch {
    console.warn("VITE_ICE_SERVERS must be a valid JSON array; using the default STUN server.");
  }
  return DEFAULT_ICE_SERVERS;
}

function resolveWebSocketUrl() {
  const configuredUrl = import.meta.env?.VITE_WS_URL?.trim() || "/ws";
  const url = new URL(configuredUrl, location.href);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
}

const BUILD_TIME_ICE_SERVERS = resolveIceServers();

export function useWatchRoom() {
  const videoElement = ref(null);
  const videoFrame = ref(null);
  const remoteAudioContainer = ref(null);

  const joined = ref(false);
  const joinName = ref(localStorage.getItem("watch-name") || "");
  const joinRoomId = ref(new URLSearchParams(location.search).get("room") || "");
  const selectedResource = ref(null);
  const playlist = ref([]);
  const playlistTitle = ref("");
  const playlistIndex = ref(-1);
  const autoAdvance = ref(true);
  const availableLines = ref([]);
  const linesLoading = ref(false);
  const lineLabel = ref("默认线路");
  const qualityLevels = ref([]);
  const selectedQuality = ref(-1);
  const currentQuality = ref(-1);
  const qualityMode = ref("original");
  const videoHeight = ref(0);
  const currentQualityLabel = computed(() => {
    const level = qualityLevels.value.find((item) => item.index === currentQuality.value);
    return videoHeight.value ? `${videoHeight.value}p` : level?.label || "";
  });
  const qualitySummary = computed(() => `${qualityMode.value === "native" ? "自动画质" : "原画"}${currentQualityLabel.value ? ` · ${currentQualityLabel.value}` : ""}`);
  const joining = ref(false);
  const connectionError = ref("");
  const retryAvailable = ref(false);
  const requiresLogin = ref(false);
  const accountSignedOut = ref(false);
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let resumeToken = null;
  let disposed = false;
  let playbackGeneration = 0;
  const clientId = ref(null);
  const hostId = ref(null);
  const roomId = ref(null);
  const connected = ref(false);
  const connectionLabel = ref("连接中");

  const members = reactive(new Map());
  const messages = ref([]);
  const chatText = ref("");
  const typingPeers = reactive(new Map());
  const activeTab = ref("chat");

  const mediaUrl = ref("");
  const mediaLoadError = ref("");
  const mediaTitle = ref("尚未添加视频");
  const mediaPoster = ref("");
  const currentTime = ref(0);
  const duration = ref(0);
  const seekPreview = ref(null);
  const playerPaused = ref(true);
  const waitingForPeers = ref(false);
  const syncBlocked = ref(false);
  const autoplayBlocked = ref(false);
  const syncPauseReason = ref("");
  const volume = ref(1);
  const videoMuted = ref(false);

  const toast = ref("");
  const toastVisible = ref(false);
  const voiceJoined = ref(false);
  const voiceMuted = ref(false);
  const voiceStarting = ref(false);
  const voiceProcessing = ref(false);
  const voiceError = ref("");
  const savedNoiseSuppression = localStorage.getItem("watch-noise-suppression")
    ?? localStorage.getItem("watch-enhanced-noise");
  const noiseSuppressionEnabled = ref(savedNoiseSuppression !== "false");
  const savedMicrophoneGain = localStorage.getItem("watch-mic-gain");
  const storedMicrophoneGain = savedMicrophoneGain === null ? Number.NaN : Number(savedMicrophoneGain);
  const microphoneGain = ref(Number.isFinite(storedMicrophoneGain)
    ? Math.min(250, Math.max(0, storedMicrophoneGain))
    : 100);

  let socket = null;
  let roomSocket = null;
  let disconnectSocket = null;
  let missedClockPongs = 0;
  let hls = null;
  let loadedMediaUrl = "";
  let lineRequestVersion = 0;
  let sourceGeneration = 0;
  let sequence = -1;
  let iceServers = BUILD_TIME_ICE_SERVERS;
  let iceServerRequest = null;
  let serverOffset = 0;
  let bestClockRtt = Infinity;
  let clockRtt = Infinity;
  let authorityState = null;
  let lastAuthorityAt = 0;
  let rawVoiceStream = null;
  let voiceCaptureRequest = null;
  let localVoiceStream = null;
  let voicePipeline = null;
  let rnnoiseResourcesPromise = null;
  let playbackBuffering = false;
  let pendingPlaybackBarrier = null;
  let lastPublishedStatus = null;
  let lastStatusAt = -Infinity;
  let lastLocalStatusAt = -Infinity;
  let lastHeartbeatServerTime = 0;
  let lastEndedSequence = -1;
  let smoothedDrift = null;
  let localNetwork = { latencyMs: null, packetLoss: null, connectionState: "new", path: "checking" };
  let applyingRemote = false;
  let typingTimer = null;
  let lastTypingSent = false;
  let toastTimer = null;

  const peers = new Map();
  const pendingCommands = new Set();
  const scheduledCommands = new Set();
  const typingTimers = new Map();
  const remoteAudios = new Map();

  const memberList = computed(() => [...members.values()]);
  const isHost = computed(() => Boolean(clientId.value && clientId.value === hostId.value));
  const canControl = computed(() => isHost.value && Boolean(mediaUrl.value));
  const displayedTime = computed(() => seekPreview.value ?? currentTime.value);
  const mediaFormat = computed(() => {
    if (isHlsMedia(mediaUrl.value)) return "HLS";
    const extension = mediaUrl.value.split(/[?#]/)[0].split(".").pop()?.toUpperCase();
    return ["MP4", "WEBM", "OGG"].includes(extension) ? extension : "VIDEO";
  });
  const typingText = computed(() => {
    const names = [...typingPeers.values()];
    return names.length ? `${names.slice(0, 2).join("、")} 正在输入…` : "";
  });
  const voiceStatus = computed(() => {
    if (voiceError.value) return voiceError.value;
    if (voiceStarting.value) return "正在请求麦克风权限…";
    if (voiceProcessing.value) return "正在应用语音设置…";
    if (!voiceJoined.value) return "语音未加入";
    if (!connected.value) return "等待房间重连";
    const othersInVoice = memberList.value.some((member) => member.id !== clientId.value && member.voiceEnabled);
    if (!othersInVoice) return "等待其他成员加入语音";
    const state = members.get(clientId.value)?.network?.connectionState;
    if (state === "failed") return "部分语音连接异常";
    if (state === "disconnected") return "语音正在恢复…";
    if (state !== "connected") return "正在连接语音…";
    if (voiceMuted.value) return "语音中 · 已静音";
    return noiseSuppressionEnabled.value ? "语音中 · RNNoise" : "语音中";
  });
  const roomHealth = computed(() => {
    if (!mediaUrl.value) return { label: "等待片源", tone: "idle" };
    if (syncBlocked.value) return { label: "同步信号不稳定，已保护暂停", tone: "waiting" };
    if (autoplayBlocked.value) return { label: "点击画面允许同步播放", tone: "waiting" };
    const memberValues = [...members.values()];
    const bufferingMembers = memberValues.filter((member) => member.playback?.mediaUrl !== mediaUrl.value
      || member.playback.buffering
      || !member.playback.ready);
    if (waitingForPeers.value || (playerPaused.value && bufferingMembers.length)) {
      const names = bufferingMembers.map((member) => member.id === clientId.value ? "你" : member.name).slice(0, 2);
      return { label: syncPauseReason.value || (names.length ? `等待 ${names.join("、")} 缓冲` : "已暂停，等待全员同步"), tone: "waiting" };
    }
    if (syncPauseReason.value) return { label: syncPauseReason.value, tone: "waiting" };
    if (!playerPaused.value && bufferingMembers.length) return { label: "部分成员正在缓冲", tone: "poor" };
    if (playerPaused.value) return { label: "全员已就绪，等待播放", tone: "idle" };
    return { label: "全员已同步", tone: "good" };
  });
  const roomBufferSummary = computed(() => {
    if (!mediaUrl.value) return "";
    const summaries = [...members.values()].map((member) => {
      const name = member.id === clientId.value ? "你" : member.name;
      return `${name} ${bufferMetric(member)}`;
    });
    const visible = summaries.slice(0, 3).join(" · ");
    return summaries.length > 3 ? `缓存：${visible} · +${summaries.length - 3}` : `缓存：${visible}`;
  });

  function randomRoomId() {
    return Math.random().toString(36).slice(2, 8).toUpperCase();
  }

  function send(payload) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  }

  function signalingReady() {
    return socket?.readyState === WebSocket.OPEN && socket === roomSocket;
  }

  function estimatedServerTime() {
    return Date.now() + serverOffset;
  }

  function localTimeFromServer(serverTime) {
    return serverTime - serverOffset;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "00:00";
    const value = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    const secs = value % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
      : `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function bufferedAhead(video, position = video.currentTime) {
    for (let index = 0; index < video.buffered.length; index += 1) {
      if (video.buffered.start(index) <= position + 0.1 && video.buffered.end(index) >= position) {
        return Math.max(0, video.buffered.end(index) - position);
      }
    }
    return 0;
  }

  function createPlaybackStatus() {
    const video = videoElement.value;
    if (!video || !mediaUrl.value) {
      return { mediaUrl: "", position: 0, ready: true, buffering: false, bufferedAhead: 0, loadedPercent: 0 };
    }

    const position = video.currentTime || 0;
    const ahead = bufferedAhead(video, position);
    let loadedPercent = 0;
    if (Number.isFinite(video.duration) && video.duration > 0 && video.buffered.length) {
      loadedPercent = Math.min(100, (video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
    }
    const nearEnd = Number.isFinite(video.duration) && video.duration - position < MIN_BUFFER_AHEAD_SECONDS;
    const hasPlayableBuffer = video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      && (!video.paused || ahead >= MIN_BUFFER_AHEAD_SECONDS || nearEnd);
    const ready = navigator.onLine && !playbackBuffering && !video.seeking && !syncBlocked.value && !autoplayBlocked.value && document.visibilityState === "visible" && hasPlayableBuffer;

    return {
      mediaUrl: mediaUrl.value,
      position,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      ready,
      buffering: playbackBuffering,
      bufferedAhead: ahead,
      loadedPercent,
      paused: video.paused,
      sequence,
      sampledAt: estimatedServerTime(),
      syncRttMs: Number.isFinite(clockRtt) ? clockRtt : 10000,
    };
  }

  function networkTone(member) {
    const network = member?.network;
    if (!network || ["new", "connecting"].includes(network.connectionState)) return "checking";
    if (["disconnected", "failed", "closed"].includes(network.connectionState)) return "poor";
    if ((network.latencyMs ?? 0) >= 300 || (network.packetLoss ?? 0) >= 8) return "poor";
    if ((network.latencyMs ?? 0) >= 150 || (network.packetLoss ?? 0) >= 3) return "fair";
    return "good";
  }

  function networkLabel(member) {
    const network = member?.network;
    if (!network) return "检测中";
    if (network.connectionState === "disconnected") return "连接中断";
    if (["failed", "closed"].includes(network.connectionState)) return "连接异常";
    if (network.latencyMs == null) return "检测中";
    const pathLabel = network.path === "relay" ? "TURN" : network.path === "direct" ? "P2P" : "";
    return `${pathLabel ? `${pathLabel} · ` : ""}${network.latencyMs} ms`;
  }

  function playbackLabel(member) {
    const playback = member?.playback;
    if (!mediaUrl.value || !playback?.mediaUrl) return "等待片源";
    if (playback.mediaUrl !== mediaUrl.value) return "载入片源";
    if (playback.buffering || !playback.ready) {
      if (playback.loadedPercent > 0) return `缓冲 ${Math.round(playback.loadedPercent)}%`;
      if (playback.bufferedAhead > 0) return `缓冲 ${playback.bufferedAhead.toFixed(1)}s`;
      return "正在缓冲";
    }
    const percent = Math.round(playback.loadedPercent || 0);
    const ahead = Number(playback.bufferedAhead || 0).toFixed(1);
    return percent > 0 ? `缓存 ${percent}% · 可播 ${ahead}s` : `可播 ${ahead}s`;
  }

  function bufferMetric(member) {
    const playback = member?.playback;
    if (!playback || playback.mediaUrl !== mediaUrl.value) return "等待";
    const percent = Math.round(playback.loadedPercent || 0);
    if (percent > 0) return `${percent}%`;
    if (playback.bufferedAhead > 0) return `${playback.bufferedAhead.toFixed(1)}s`;
    return "载入中";
  }

  function bufferBarValue(member) {
    const playback = member?.playback;
    if (!playback || playback.mediaUrl !== mediaUrl.value) return 0;
    if (playback.loadedPercent > 0) return playback.loadedPercent;
    return Math.min(100, (playback.bufferedAhead / 30) * 100);
  }

  function publishMemberStatus(periodic = false) {
    if (!joined.value || !clientId.value) return;
    const now = performance.now();
    const idle = authorityState?.paused && !authorityState.syncWaiting && !pendingPlaybackBarrier && !waitingForPeers.value;
    const interval = idle ? SYNC_IDLE_TICK_MS : SYNC_TICK_MS;
    if (periodic && now - lastStatusAt < interval) return;
    const status = { playback: createPlaybackStatus(), network: localNetwork };
    const changed = memberStatusChanged(lastPublishedStatus, status);
    const member = members.get(clientId.value);
    if (member && (changed || now - lastLocalStatusAt >= MEMBER_STATUS_UPDATE_MS)) {
      member.playback = status.playback;
      member.network = status.network;
      lastLocalStatusAt = now;
    }
    if (changed || now - lastStatusAt >= interval) {
      lastPublishedStatus = status;
      lastStatusAt = now;
      if (signalingReady()) send({ type: "member-status", ...status });
    }
    if (isHost.value) evaluatePlaybackBarrier();
  }

  function showToast(message, duration = 1600) {
    toast.value = message;
    toastVisible.value = true;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastVisible.value = false;
    }, duration);
  }

  function updateConnectionStatus() {
    connected.value = signalingReady();
    if (!connected.value) {
      connectionLabel.value = joined.value && !retryAvailable.value && navigator.onLine ? "正在重新连接" : "连接已断开";
      return;
    }
    connectionLabel.value = "已连接";
  }

  function renderMessage(message) {
    if (messages.value.some((item) => item.id === message.id)) return;
    messages.value.push(message);
  }

  function isHlsMedia(url) {
    return String(url || "").split(/[?#]/)[0].toLowerCase().endsWith(".m3u8");
  }

  function destroyHls() {
    hls?.destroy();
    hls = null;
    qualityLevels.value = [];
    selectedQuality.value = -1;
    currentQuality.value = -1;
    qualityMode.value = "original";
    videoHeight.value = 0;
  }

  function updateQualityLevels(controller) {
    if (hls !== controller) return;
    qualityLevels.value = controller.levels.map((level, index) => {
      const bitrate = level.bitrate >= 1000000 ? `${(level.bitrate / 1000000).toFixed(1)} Mbps` : `${Math.round(level.bitrate / 1000)} kbps`;
      const duplicateHeight = level.height && controller.levels.filter((item) => item.height === level.height).length > 1;
      const label = level.height ? `${level.height}p${duplicateHeight ? ` · ${bitrate}` : ""}` : level.bitrate ? bitrate : `画质 ${index + 1}`;
      return { index, label, height: level.height || 0, bitrate: level.bitrate || 0, audioOnly: !level.videoCodec && Boolean(level.audioCodec) && !level.height };
    }).filter((level) => !level.audioOnly).sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
    selectedQuality.value = controller.autoLevelEnabled ? -1 : controller.manualLevel;
  }

  function changeQuality(event) {
    const index = Number(event.target.value);
    if (!hls || !Number.isInteger(index) || (index !== -1 && !qualityLevels.value.some((level) => level.index === index))) return;
    selectedQuality.value = index;
    hls.nextLevel = index;
    showToast(index === -1 ? "已切换为自动画质" : `已选择 ${qualityLevels.value.find((level) => level.index === index).label}`);
  }

  async function loadVideoSource(video, url, skipCheck = false) {
    const generation = ++sourceGeneration;
    destroyHls();
    mediaLoadError.value = "";
    playbackBuffering = true;
    loadedMediaUrl = url;
    video.pause();
    video.removeAttribute("src");
    publishMemberStatus();

    if (isHlsMedia(url)) {
      try { if (!skipCheck) await checkMediaAvailability(url); }
      catch (cause) { if (generation === sourceGeneration && !disposed) failMedia(url, cause.message, cause.unavailable); return; }
      if (generation !== sourceGeneration || disposed) return;
      const canPlayNative = Boolean(video.canPlayType("application/vnd.apple.mpegurl"));
      const { default: Hls } = await import("hls.js");
      if (generation !== sourceGeneration || disposed || loadedMediaUrl !== url || mediaUrl.value !== url) return;
      if (Hls.isSupported()) {
        const controller = new Hls({ enableWorker: true, lowLatencyMode: true, backBufferLength: 90 });
        hls = controller;
        qualityMode.value = "hls";
        let mediaRecoveries = 0;
        let crossOriginNotified = false;
        controller.on(Hls.Events.FRAG_LOADED, () => { if (hls === controller) markMediaAvailable(url); });
        controller.on(Hls.Events.MANIFEST_PARSED, () => updateQualityLevels(controller));
        controller.on(Hls.Events.LEVELS_UPDATED, () => updateQualityLevels(controller));
        controller.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          if (hls !== controller) return;
          currentQuality.value = data.level;
          selectedQuality.value = controller.autoLevelEnabled ? -1 : controller.manualLevel;
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (hls !== controller) return;
          const failedUrl = data.url || data.context?.url || data.frag?.url || url;
          const reason = describeHlsError(data, failedUrl, location.origin, navigator.onLine);
          if (!data.fatal) {
            if (!crossOriginNotified && ["cors", "cross-origin"].includes(reason.kind)) {
              crossOriginNotified = true;
              showToast(reason.message, 5000);
            }
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries++ < 1) {
            showToast("HLS 解码异常，正在恢复");
            hls?.recoverMediaError();
          } else {
            failMedia(url, reason.message, true);
          }
        });
        hls.loadSource(url);
        hls.attachMedia(video);
        return;
      }

      if (canPlayNative) {
        qualityMode.value = "native";
        video.src = url;
        video.load();
        return;
      }

      failMedia(url, "当前浏览器不支持 HLS 播放，请选择其他资源", true);
      return;
    }

    video.src = url;
    video.load();
  }

  function failMedia(url, message, unavailable = false) {
    if (url !== mediaUrl.value) return;
    if (unavailable && navigator.onLine) markMediaUnavailable(url);
    mediaLoadError.value = message;
    playbackBuffering = true;
    destroyHls();
    pauseForSafety(message);
    videoElement.value?.removeAttribute("src");
    videoElement.value?.load();
    publishMemberStatus();
    showToast(message);
  }

  function retryMedia() {
    const video = videoElement.value;
    if (!video || !mediaUrl.value) return;
    pauseForSafety("重新加载片源，等待全员同步");
    clearMediaFailure(mediaUrl.value);
    showToast("正在重新加载片源");
    loadVideoSource(video, mediaUrl.value, true);
  }

  function ensureMedia(url, title) {
    if (title) mediaTitle.value = title;
    if (!url) return;
    mediaUrl.value = url;
    const video = videoElement.value;
    if (video && loadedMediaUrl !== url) loadVideoSource(video, url);
  }

  function handleMediaError() {
    if (!mediaUrl.value || hls || mediaLoadError.value) return;
    if (isHlsMedia(mediaUrl.value)) {
      const type = videoElement.value?.error?.code === MediaError.MEDIA_ERR_NETWORK ? "networkError" : "mediaError";
      const reason = describeHlsError({ type }, mediaUrl.value, location.origin, navigator.onLine);
      return failMedia(mediaUrl.value, reason.message, true);
    }
    playbackBuffering = true;
    publishMemberStatus();
    showToast("视频加载失败，请检查格式、编码或跨域配置");
  }

  function handlePlaybackBuffering() {
    if (!mediaUrl.value || playbackBuffering) return;
    const video = videoElement.value;
    if (!video) return;
    playbackBuffering = true;
    publishMemberStatus();
  }

  function handlePlaybackReady() {
    const video = videoElement.value;
    if (!video) return;
    const ahead = bufferedAhead(video);
    const nearEnd = Number.isFinite(video.duration) && video.duration - video.currentTime < MIN_BUFFER_AHEAD_SECONDS;
    if (!playbackBuffering || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      || (video.paused && ahead < MIN_BUFFER_AHEAD_SECONDS && !nearEnd)) return;
    playbackBuffering = false;
    publishMemberStatus();
  }

  function waitForMetadata() {
    const video = videoElement.value;
    if (!video || video.readyState >= 1) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", done);
        video.removeEventListener("error", done);
        resolve();
      };
      const timer = setTimeout(done, 8000);
      video.addEventListener("loadedmetadata", done, { once: true });
      video.addEventListener("error", done, { once: true });
    });
  }

  function clearScheduledCommands() {
    for (const timer of scheduledCommands) clearTimeout(timer);
    scheduledCommands.clear();
  }

  async function executeCommand(command) {
    const generation = playbackGeneration;
    if (command.paused) videoElement.value?.pause();
    ensureMedia(command.mediaUrl, command.mediaTitle);
    await nextTick();
    if (!command.mediaUrl || !videoElement.value) return;
    ensureMedia(command.mediaUrl, command.mediaTitle);
    const video = videoElement.value;
    await waitForMetadata();
    if (generation !== playbackGeneration || videoElement.value !== video || mediaUrl.value !== command.mediaUrl || command.sequence !== sequence) return;
    applyingRemote = true;
    smoothedDrift = null;
    video.playbackRate = 1;
    const elapsed = Math.max(0, (estimatedServerTime() - command.executeAt) / 1000);
    const requestedPosition = Math.max(0, command.position + (command.paused ? 0 : elapsed));
    const targetPosition = Number.isFinite(video.duration) ? Math.min(video.duration, requestedPosition) : requestedPosition;
    const seekTolerance = Math.max(0.08, Number(command.seekTolerance) || 0.08);
    if (Number.isFinite(targetPosition) && Math.abs(video.currentTime - targetPosition) > seekTolerance) {
      video.currentTime = targetPosition;
    }

    try {
      if (command.paused) video.pause();
      else {
        if (!syncFresh() || syncBlocked.value || autoplayBlocked.value || document.visibilityState !== "visible") { pauseForSafety("等待同步确认"); return; }
        await video.play();
        if (generation !== playbackGeneration || command.sequence !== sequence || !syncFresh()) video.pause();
      }
    } catch (error) {
      if (generation !== playbackGeneration || command.sequence !== sequence) return;
      if (error.name === "NotAllowedError") autoplayBlocked.value = true;
      else playbackBuffering = true;
      pauseForSafety(autoplayBlocked.value ? "浏览器需要点击画面后才能播放" : "等待视频恢复缓冲");
    } finally {
      applyingRemote = false;
      updatePlayerState();
      publishMemberStatus();
    }
  }

  function applyCommand(command) {
    if (!command || command.sequence <= sequence || pendingCommands.has(command.id)) return;
    sequence = command.sequence;
    if (Number.isInteger(command.playlistIndex)) playlistIndex.value = command.playlistIndex;
    if (command.mediaPoster !== undefined) mediaPoster.value = command.mediaPoster;
    else if (playlist.value[playlistIndex.value]?.poster) mediaPoster.value = playlist.value[playlistIndex.value].poster;
    if (typeof command.autoAdvance === "boolean") autoAdvance.value = command.autoAdvance;
    if (command.lineLabel) lineLabel.value = command.lineLabel;
    pendingCommands.add(command.id);
    if (pendingCommands.size > 50) pendingCommands.delete(pendingCommands.values().next().value);

    clearScheduledCommands();
    ensureMedia(command.mediaUrl, command.mediaTitle);
    const delay = Math.max(0, localTimeFromServer(command.executeAt) - Date.now());
    const timer = setTimeout(() => {
      scheduledCommands.delete(timer);
      executeCommand(command);
    }, delay);
    scheduledCommands.add(timer);
  }

  function commandDelay() {
    let maxRtt = Number.isFinite(clockRtt) ? clockRtt : 0;
    for (const member of members.values()) {
      if (member.id !== clientId.value && member.playback?.syncRttMs <= MAX_SYNC_RTT_MS) {
        maxRtt = Math.max(maxRtt, member.playback.syncRttMs);
      }
    }
    return Math.max(COMMAND_DELAY_MS, Math.min(750, maxRtt + 130));
  }

  function createCommand({ paused, position, url = mediaUrl.value, title = mediaTitle.value, index = playlistIndex.value }) {
    return {
      id: createRequestId(),
      sequence: sequence + 1,
      paused,
      position: Math.max(0, position),
      executeAt: estimatedServerTime() + commandDelay(),
      mediaUrl: url,
      mediaTitle: title,
      playlistIndex: playlist.value[index]?.url === url ? index : -1,
      autoAdvance: autoAdvance.value,
    };
  }

  function publishCommand(command) {
    send({ type: "sync-command", command });
  }

  function memberReadyForBarrier(member, barrier) {
    const playback = member.id === clientId.value ? lastPublishedStatus?.playback : member.playback;
    const age = estimatedServerTime() - playback?.sampledAt;
    return playback?.mediaUrl === barrier.mediaUrl
      && playback.ready
      && !playback.buffering
      && playback.paused
      && playback.sequence === sequence
      && age >= -100 && age <= MAX_SYNC_DELAY_MS
      && playback.syncRttMs <= MAX_SYNC_RTT_MS
      && Math.abs(playback.position - barrier.position) <= ALIGN_TOLERANCE_SECONDS;
  }

  function evaluatePlaybackBarrier() {
    if (!isHost.value || !pendingPlaybackBarrier || !signalingReady()) return;
    if (sequence < pendingPlaybackBarrier.sequence) return;
    if (!startAlignedPlayback(pendingPlaybackBarrier)) return;
    pendingPlaybackBarrier = null;
    waitingForPeers.value = false;
  }

  function startAlignedPlayback(barrier) {
    const memberValues = [...members.values()];
    if (!memberValues.length || !memberValues.every((member) => memberReadyForBarrier(member, barrier))) return false;
    publishCommand(createCommand({
      paused: false,
      position: barrier.position,
      url: barrier.mediaUrl,
      title: barrier.mediaTitle,
    }));
    return true;
  }

  function beginPlaybackBarrier(position) {
    if (!isHost.value || !mediaUrl.value || pendingPlaybackBarrier) return;
    pendingPlaybackBarrier = {
      id: createRequestId(),
      sequence: sequence + 1,
      position: Math.max(0, position),
      mediaUrl: mediaUrl.value,
      mediaTitle: mediaTitle.value,
    };
    waitingForPeers.value = true;
    publishCommand(createCommand({ paused: true, position: pendingPlaybackBarrier.position }));
    publishMemberStatus();
  }

  function cancelPlaybackBarrier() {
    pendingPlaybackBarrier = null;
    waitingForPeers.value = false;
  }

  function updatePlayerState() {
    const video = videoElement.value;
    if (!video) return;
    currentTime.value = video.currentTime || 0;
    duration.value = Number.isFinite(video.duration) ? video.duration : 0;
    playerPaused.value = video.paused;
    videoHeight.value = video.videoHeight || 0;
  }

  function togglePlay() {
    const video = videoElement.value;
    if (!canControl.value || !video || !signalingReady()) return;
    syncPauseReason.value = "";
    const position = video.ended ? 0 : video.currentTime;
    if (!video.paused) {
      cancelPlaybackBarrier();
      publishCommand(createCommand({ paused: true, position }));
      return;
    }
    if (pendingPlaybackBarrier) {
      showToast("正在等待所有成员缓冲");
      return;
    }
    if (authorityState?.paused && startAlignedPlayback({ position, mediaUrl: mediaUrl.value, mediaTitle: mediaTitle.value })) return;
    beginPlaybackBarrier(position);
  }

  function syncFresh() {
    return navigator.onLine && signalingReady() && authorityState && estimatedServerTime() < authorityState.validUntil && performance.now() - lastAuthorityAt < SYNC_LEASE_MS;
  }

  function pauseForSafety(reason) {
    if (!joined.value || !mediaUrl.value) return;
    const video = videoElement.value;
    video?.pause();
    if (syncBlocked.value) return;
    syncBlocked.value = true;
    waitingForPeers.value = true;
    playbackGeneration += 1;
    clearScheduledCommands();
    send({ type: "sync-hold" });
    publishMemberStatus();
    showToast(reason);
  }

  function allowPlayback() {
    autoplayBlocked.value = false;
    publishMemberStatus();
  }

  function visibilityChanged() {
    missedClockPongs = 0;
    if ((!navigator.onLine || document.visibilityState !== "visible") && joined.value && mediaUrl.value && (!videoElement.value?.paused || authorityState?.paused === false)) pauseForSafety("页面进入后台或断网，已暂停同步播放");
    else publishMemberStatus();
  }

  function seek(event) {
    if (!isHost.value || !videoElement.value) return;
    const video = videoElement.value;
    const position = Number(event.target.value);
    const paused = video.paused;
    seekPreview.value = null;
    video.pause();
    if (paused) publishCommand(createCommand({ paused: true, position }));
    else beginPlaybackBarrier(position);
  }

  function previewSeek(event) {
    if (!isHost.value) return;
    seekPreview.value = Number(event.target.value);
  }

  function changeVolume(event) {
    const value = Number(event.target.value);
    volume.value = value;
    if (!videoElement.value) return;
    videoElement.value.volume = value;
    videoElement.value.muted = value === 0;
    videoMuted.value = videoElement.value.muted;
  }

  function toggleVideoMute() {
    if (!videoElement.value) return;
    videoElement.value.muted = !videoElement.value.muted;
    videoMuted.value = videoElement.value.muted;
  }

  async function enterFullscreen() {
    try {
      if (videoFrame.value?.requestFullscreen) {
        await videoFrame.value.requestFullscreen();
        return;
      }
      if (videoElement.value?.webkitEnterFullscreen) {
        videoElement.value.webkitEnterFullscreen();
        return;
      }
      videoElement.value?.webkitRequestFullscreen?.();
    } catch {
      videoElement.value?.webkitEnterFullscreen?.();
    }
  }

  async function loadMedia(url, title) {
    if (!isHost.value) return;
    const room = roomId.value;
    try { await checkMediaAvailability(url); } catch (cause) { showToast(cause.message); return; }
    if (!isHost.value || roomId.value !== room || disposed) return;
    cancelPlaybackBarrier();
    playlist.value = [];
    playlistTitle.value = "";
    playlistIndex.value = -1;
    mediaPoster.value = "";
    publishCommand(createCommand({ paused: true, position: 0, url, title, index: -1 }));
  }

  async function selectPlaylistItem(index, autoplay = false) {
    const item = playlist.value[index];
    if (!isHost.value || !item) return;
    const room = roomId.value;
    try { await checkMediaAvailability(item.url); } catch (cause) { showToast(cause.message); return; }
    if (!isHost.value || roomId.value !== room || playlist.value[index] !== item || disposed) return;
    cancelPlaybackBarrier();
    playlistIndex.value = index;
    if (autoplay) {
      pendingPlaybackBarrier = { id: createRequestId(), sequence: sequence + 1, position: 0, mediaUrl: item.url, mediaTitle: item.title };
      waitingForPeers.value = true;
    }
    publishCommand(createCommand({ paused: true, position: 0, url: item.url, title: item.title, index }));
    showToast(`已切换到第 ${index + 1} 集`);
  }

  function handlePlaybackEnded() {
    if (!isHost.value || lastEndedSequence === sequence) return;
    lastEndedSequence = sequence;
    if (isHost.value && autoAdvance.value && playlistIndex.value + 1 < playlist.value.length) {
      selectPlaylistItem(playlistIndex.value + 1, true);
    } else {
      cancelPlaybackBarrier();
      const duration = videoElement.value?.duration;
      publishCommand(createCommand({ paused: true, position: Number.isFinite(duration) ? duration : currentTime.value }));
    }
  }

  function changeAutoAdvance() {
    if (!isHost.value) return;
    publishCommand(createCommand({ paused: playerPaused.value, position: currentTime.value }));
  }

  function requestLines() {
    if (!connected.value) return showToast("连接已断开，请重新进入房间");
    linesLoading.value = true;
    availableLines.value = [];
    lineRequestVersion += 1;
    send({ type: "request-lines" });
  }

  async function switchLine(line) {
    if (!isHost.value) return;
    const room = roomId.value;
    try { await checkMediaAvailability(line.url); } catch (cause) { showToast(cause.message); return; }
    if (!isHost.value || roomId.value !== room || disposed) return;
    cancelPlaybackBarrier();
    send({ type: "switch-line", id: line.id, position: videoElement.value?.currentTime || currentTime.value });
    showToast("正在切换线路，将保留观看进度");
  }

  function reconcilePlayback(heartbeat) {
    const video = videoElement.value;
    if (!mediaUrl.value || applyingRemote || !video || heartbeat.sequence !== sequence || heartbeat.mediaUrl !== mediaUrl.value) return;
    if (heartbeat.serverTime <= lastHeartbeatServerTime) return;
    lastHeartbeatServerTime = heartbeat.serverTime;

    if (estimatedServerTime() < heartbeat.executeAt) return;
    if (!heartbeat.paused && (syncBlocked.value || !syncFresh() || autoplayBlocked.value)) { video.pause(); return; }
    if (!heartbeat.paused && (playbackBuffering || video.seeking)) return;
    if (heartbeat.paused !== video.paused) {
      smoothedDrift = null;
      executeCommand(heartbeat);
      return;
    }
    if (heartbeat.paused) {
      smoothedDrift = null;
      video.playbackRate = 1;
      if (heartbeat.paused && video.readyState >= 1 && !video.seeking && Math.abs(video.currentTime - heartbeat.position) > 0.08) video.currentTime = heartbeat.position;
      if (heartbeat.paused && Number.isFinite(video.duration) && heartbeat.position >= video.duration - 0.01 && autoAdvance.value && playlistIndex.value + 1 < playlist.value.length) handlePlaybackEnded();
      return;
    }

    const elapsed = Math.max(0, (estimatedServerTime() - heartbeat.serverTime) / 1000);
    const expected = heartbeat.position + (heartbeat.paused ? 0 : elapsed);
    const drift = expected - video.currentTime;
    smoothedDrift = smoothedDrift == null ? drift : smoothedDrift * 0.65 + drift * 0.35;
    const threshold = video.playbackRate === 1 ? 0.09 : 0.05;
    const adjustment = Math.abs(smoothedDrift) > threshold ? Math.min(0.04, Math.abs(smoothedDrift) * 0.1) : 0;
    const playbackRate = Math.round((1 + Math.sign(smoothedDrift) * adjustment) * 100) / 100;
    if (video.playbackRate !== playbackRate) video.playbackRate = playbackRate;
  }

  async function samplePeerNetwork(peer) {
    try {
      const reports = await peer.connection.getStats();
      let received = 0;
      let lost = 0;
      let selectedPair = null;
      reports.forEach((report) => {
        if (report.type === "transport" && report.selectedCandidatePairId) {
          selectedPair = reports.get(report.selectedCandidatePairId) || selectedPair;
        }
        if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
          selectedPair = selectedPair || report;
        }
        if (report.type !== "inbound-rtp" || report.kind !== "audio" || report.isRemote) return;
        received += report.packetsReceived || 0;
        lost += report.packetsLost || 0;
      });
      peer.packetLoss = received + lost > 0 ? (lost / (received + lost)) * 100 : null;
      peer.latencyMs = Number.isFinite(selectedPair?.currentRoundTripTime) ? Math.round(selectedPair.currentRoundTripTime * 1000) : null;
      if (selectedPair) {
        const localCandidate = reports.get(selectedPair.localCandidateId);
        const remoteCandidate = reports.get(selectedPair.remoteCandidateId);
        if (localCandidate?.candidateType && remoteCandidate?.candidateType) {
          peer.path = [localCandidate.candidateType, remoteCandidate.candidateType].includes("relay") ? "relay" : "direct";
        }
      }
    } catch {
      peer.packetLoss = null;
      peer.latencyMs = null;
    }
  }

  function refreshLocalNetwork() {
    const peerValues = [...peers.values()];
    if (!peerValues.length) {
      localNetwork = { latencyMs: null, packetLoss: null, connectionState: "new", path: "checking" };
      return;
    }

    const states = peerValues.map((peer) => peer.connection.connectionState);
    const connectionState = states.includes("failed") || states.includes("closed")
      ? "failed"
      : states.includes("disconnected")
        ? "disconnected"
        : states.every((state) => state === "connected")
          ? "connected"
          : "connecting";
    const latencies = peerValues.filter(peerConnected).map((peer) => peer.latencyMs).filter(Number.isFinite);
    const losses = peerValues.map((peer) => peer.packetLoss).filter(Number.isFinite);
    const paths = peerValues.map((peer) => peer.path);
    localNetwork = {
      latencyMs: latencies.length ? Math.round(Math.max(...latencies)) : null,
      packetLoss: losses.length ? Math.max(...losses) : null,
      connectionState,
      path: paths.includes("relay") ? "relay" : paths.includes("direct") ? "direct" : "checking",
    };
  }

  async function updateNetworkStats() {
    if (!peers.size) return;
    await Promise.allSettled([...peers.values()].map(samplePeerNetwork));
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function addLocalVoiceTracks(peer) {
    if (!localVoiceStream) return;
    const senderTrackIds = new Set(peer.connection.getSenders().map((sender) => sender.track?.id));
    for (const track of localVoiceStream.getAudioTracks()) {
      if (!senderTrackIds.has(track.id)) peer.connection.addTrack(track, localVoiceStream);
    }
  }

  function attachRemoteVoice(peerId, stream) {
    let audio = remoteAudios.get(peerId);
    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.playsInline = true;
      audio.dataset.peerId = peerId;
      remoteAudioContainer.value?.append(audio);
      remoteAudios.set(peerId, audio);
    }
    audio.srcObject = stream;
    audio.muted = !voiceJoined.value;
    if (voiceJoined.value) audio.play().catch(() => {
      if (remoteAudios.get(peerId) === audio) voiceError.value = "点击页面后恢复语音";
    });
  }

  function removeRemoteVoice(peerId) {
    const audio = remoteAudios.get(peerId);
    if (!audio) return;
    audio.srcObject = null;
    audio.remove();
    remoteAudios.delete(peerId);
  }

  function currentPeer(peer) {
    return peers.get(peer.id) === peer;
  }

  function peerConnected(peer) {
    return peer.connection.connectionState === "connected"
      && ["connected", "completed"].includes(peer.connection.iceConnectionState);
  }

  function finishIceServerRequest(received) {
    if (!iceServerRequest) return;
    const request = iceServerRequest;
    iceServerRequest = null;
    clearTimeout(request.timer);
    request.resolve(received);
  }

  function handleIceServers(message) {
    if (iceServerRequest?.id !== message.requestId) return;
    if (!Array.isArray(message.iceServers)) {
      finishIceServerRequest(false);
      return;
    }
    iceServers = message.iceServers.length ? message.iceServers : BUILD_TIME_ICE_SERVERS;
    finishIceServerRequest(true);
  }

  function requestIceServers() {
    if (iceServerRequest) return iceServerRequest.promise;
    if (!signalingReady()) return Promise.resolve(false);
    const id = createRequestId();
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const timer = setTimeout(() => finishIceServerRequest(false), ICE_SERVER_REQUEST_TIMEOUT_MS);
    iceServerRequest = { id, promise, resolve, timer };
    send({ type: "ice-servers", requestId: id });
    return promise;
  }

  async function refreshPeerIceServers(peer) {
    if (!await requestIceServers() || !currentPeer(peer)) return false;
    if (peer.connection.connectionState !== "closed") {
      peer.connection.setConfiguration({ ...peer.connection.getConfiguration(), iceServers });
    }
    return true;
  }

  function iceCredentialsExpireSoon() {
    return iceServers.some(({ username }) => {
      const expires = /^(\d+):/.exec(username || "");
      return expires && Number(expires[1]) * 1000 <= estimatedServerTime() + 60000;
    });
  }

  function sendPeerSignal(peer, data) {
    if (!currentPeer(peer)) return;
    const payload = { type: "signal", target: peer.id, data: { ...data, voicePair: peer.voicePair, generation: peer.generation } };
    if (signalingReady()) {
      send(payload);
    } else {
      peer.outgoingSignals.push(payload);
      if (peer.outgoingSignals.length > 128) peer.outgoingSignals.shift();
    }
  }

  function clearPeerRecoveryTimer(peer) {
    clearTimeout(peer.recoveryTimer);
    peer.recoveryTimer = null;
  }

  function pausePeerConnections() {
    finishIceServerRequest(false);
    for (const peer of peers.values()) clearPeerRecoveryTimer(peer);
  }

  function resumePeerConnections() {
    reconcileVoicePeers();
    for (const peer of peers.values()) {
      for (const payload of peer.outgoingSignals.splice(0)) send(payload);
      if (peer.recoveryAttempts >= 2) peer.recoveryAttempts = 0;
      handlePeerState(peer);
    }
  }

  function handlePeerState(peer) {
    if (!currentPeer(peer)) return;
    if (peerConnected(peer) && !peer.rebuildRequested) {
      clearPeerRecoveryTimer(peer);
      peer.recoveryAttempts = 0;
    } else {
      schedulePeerRecovery(peer);
    }
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function schedulePeerRecovery(peer) {
    if (!signalingReady() || peer.recovering || peer.recoveryAttempts >= 2) return;
    const failed = peer.connection.iceConnectionState === "failed" || peer.connection.connectionState === "failed";
    const closed = peer.connection.connectionState === "closed";
    const urgent = peer.rebuildRequested || closed || (failed && peer.recoveryAttempts === 0);
    if (peer.recoveryTimer && !urgent) return;
    clearPeerRecoveryTimer(peer);
    const disconnected = peer.connection.iceConnectionState === "disconnected" || peer.connection.connectionState === "disconnected";
    const delay = urgent ? 0 : disconnected && !peer.recoveryAttempts ? PEER_DISCONNECTED_GRACE_MS : PEER_CONNECT_TIMEOUT_MS;
    peer.recoveryTimer = setTimeout(() => {
      peer.recoveryTimer = null;
      recoverPeer(peer);
    }, delay);
  }

  async function recoverPeer(peer) {
    if (!currentPeer(peer) || !signalingReady() || (peerConnected(peer) && !peer.rebuildRequested)) return;
    const rebuild = peer.rebuildRequested || peer.recoveryAttempts > 0 || peer.connection.connectionState === "closed"
      || (!peer.initiator && !peer.connection.remoteDescription);
    const attempt = rebuild ? 2 : 1;
    if (rebuild && !peer.initiator) {
      peer.recoveryAttempts = 2;
      sendPeerSignal(peer, { rebuild: true });
      return;
    }

    peer.recovering = true;
    try {
      const configured = await refreshPeerIceServers(peer);
      if (!currentPeer(peer) || !signalingReady() || (peerConnected(peer) && !peer.rebuildRequested)) return;
      peer.recoveryAttempts = attempt;
      if (!configured) return;
      if (rebuild || peer.rebuildRequested) {
        const generation = createRequestId();
        closePeer(peer.id);
        const replacement = createPeer(peer.id, generation, 2);
        if (replacement) sendPeerSignal(replacement, { reset: true });
      } else {
        peer.iceRestartOffer = true;
        peer.connection.restartIce();
      }
    } catch (error) {
      peer.recoveryAttempts = attempt;
      console.warn("WebRTC recovery failed", error);
    } finally {
      peer.recovering = false;
      if (currentPeer(peer)) handlePeerState(peer);
    }
  }

  async function sendLocalDescription(peer) {
    if (!currentPeer(peer)) return;
    if (!peer.initiator && !peer.connection.remoteDescription) return;
    try {
      peer.makingOffer = true;
      if (!peer.connection.localDescription && iceCredentialsExpireSoon() && !await refreshPeerIceServers(peer)) return;
      if (!currentPeer(peer)) return;
      await peer.connection.setLocalDescription();
      sendPeerSignal(peer, { description: peer.connection.localDescription, restart: peer.iceRestartOffer });
    } catch (error) {
      if (currentPeer(peer)) console.warn("WebRTC negotiation failed", error);
    } finally {
      peer.makingOffer = false;
    }
  }

  function voicePairId(peerId) {
    if (!voiceJoined.value || peerId === clientId.value) return "";
    const self = members.get(clientId.value);
    const other = members.get(peerId);
    if (!self?.voiceId || !other?.voiceId) return "";
    return self.id < other.id ? `${self.voiceId}/${other.voiceId}` : `${other.voiceId}/${self.voiceId}`;
  }

  function reconcileVoicePeers() {
    for (const [peerId, peer] of peers) {
      if (voicePairId(peerId) !== peer.voicePair) closePeer(peerId);
    }
    if (!voiceJoined.value || !signalingReady()) return;
    for (const member of members.values()) createPeer(member.id);
  }

  function createPeer(peerId, generation = "", recoveryAttempts = 0) {
    if (peers.has(peerId)) return peers.get(peerId);
    const voicePair = voicePairId(peerId);
    if (!voicePair || !signalingReady()) return null;
    let connection;
    try { connection = new RTCPeerConnection({ iceServers }); }
    catch { voiceError.value = "无法建立语音连接，请重新加入语音"; return null; }
    const initiator = String(clientId.value) < String(peerId);
    const peer = {
      id: peerId,
      connection,
      initiator,
      voicePair,
      generation,
      pendingCandidates: [],
      outgoingSignals: [],
      incomingSignals: Promise.resolve(),
      latencyMs: null,
      packetLoss: null,
      path: "checking",
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      iceRestartOffer: false,
      rebuildRequested: false,
      recoveryAttempts,
      recoveryTimer: null,
      recovering: false,
    };
    peers.set(peerId, peer);

    connection.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) sendPeerSignal(peer, { candidate });
    });
    connection.addEventListener("negotiationneeded", () => sendLocalDescription(peer));
    connection.addEventListener("track", (event) => {
      if (currentPeer(peer)) attachRemoteVoice(peerId, event.streams[0] || new MediaStream([event.track]));
    });
    connection.addEventListener("connectionstatechange", () => handlePeerState(peer));
    connection.addEventListener("iceconnectionstatechange", () => handlePeerState(peer));

    addLocalVoiceTracks(peer);
    handlePeerState(peer);
    return peer;
  }

  function closePeer(peerId) {
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    clearPeerRecoveryTimer(peer);
    peer.connection.close();
    removeRemoteVoice(peerId);
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function handleSignal({ from, data }) {
    if (!data?.voicePair || data.voicePair !== voicePairId(from)) return;
    let peer = createPeer(from);
    if (!peer) return;
    const generation = data.generation || "";
    if (generation !== peer.generation) {
      if (!data.reset || peer.initiator || !generation) return;
      closePeer(from);
      createPeer(from, generation, 2);
      return;
    }
    if (data.rebuild && peer.initiator && peer.recoveryAttempts < 2) {
      peer.rebuildRequested = true;
      schedulePeerRecovery(peer);
      return;
    }
    peer.incomingSignals = peer.incomingSignals.then(() => applyPeerSignal(peer, data));
  }

  async function applyPeerSignal(peer, { description, candidate, restart }) {
    if (!currentPeer(peer)) return;
    try {
      if (description) {
        if (description.type === "offer" && (restart || (!peer.connection.remoteDescription && iceCredentialsExpireSoon()))) {
          await refreshPeerIceServers(peer);
          if (!currentPeer(peer)) return;
        }
        const readyForOffer = !peer.makingOffer
          && (peer.connection.signalingState === "stable" || peer.settingRemoteAnswer);
        const offerCollision = description.type === "offer" && !readyForOffer;
        peer.ignoreOffer = peer.initiator && offerCollision;
        if (peer.ignoreOffer) return;

        peer.settingRemoteAnswer = description.type === "answer";
        await peer.connection.setRemoteDescription(description);
        if (!currentPeer(peer)) return;
        peer.settingRemoteAnswer = false;
        await Promise.allSettled(peer.pendingCandidates.splice(0).map((pending) => peer.connection.addIceCandidate(pending)));
        if (description.type === "offer") {
          await peer.connection.setLocalDescription();
          sendPeerSignal(peer, { description: peer.connection.localDescription });
        } else {
          peer.iceRestartOffer = false;
        }
      } else if (candidate) {
        if (peer.connection.remoteDescription) await peer.connection.addIceCandidate(candidate);
        else peer.pendingCandidates.push(candidate);
      }
    } catch (error) {
      peer.settingRemoteAnswer = false;
      if (!currentPeer(peer) || (peer.ignoreOffer && candidate)) return;
      console.warn("WebRTC signaling failed", error);
    }
  }

  function updateMemberVoice(peerId, enabled, muted, voiceId) {
    const member = members.get(peerId);
    if (!member) return;
    member.voiceEnabled = enabled;
    member.voiceMuted = enabled && muted;
    member.voiceId = enabled ? voiceId : null;
    reconcileVoicePeers();
  }

  function publishVoiceState(enabled, muted) {
    if (signalingReady()) send({ type: "voice-state", enabled, muted });
  }

  async function loadRnnoiseResources() {
    if (!rnnoiseResourcesPromise) {
      rnnoiseResourcesPromise = Promise.all([
        import("@sapphi-red/web-noise-suppressor"),
        import("@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url"),
        import("@sapphi-red/web-noise-suppressor/rnnoise.wasm?url"),
        import("@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url"),
      ]).then(async ([library, worklet, wasm, simdWasm]) => ({
        RnnoiseWorkletNode: library.RnnoiseWorkletNode,
        wasmBinary: await library.loadRnnoise({ url: wasm.default, simdUrl: simdWasm.default }),
        workletUrl: worklet.default,
      }));
      rnnoiseResourcesPromise.catch(() => {
        rnnoiseResourcesPromise = null;
      });
    }
    return rnnoiseResourcesPromise;
  }

  function destroyVoicePipeline(pipeline) {
    if (!pipeline) return;
    pipeline.suppressor?.destroy();
    pipeline.source.disconnect();
    pipeline.suppressor?.disconnect();
    pipeline.gain.disconnect();
    pipeline.stream.getTracks().forEach((track) => track.stop());
    pipeline.context.close().catch(() => {});
  }

  async function createVoicePipeline(stream, useNoiseSuppression) {
    const context = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    const source = context.createMediaStreamSource(stream);
    const gain = context.createGain();
    const destination = context.createMediaStreamDestination();
    const pipeline = { context, source, suppressor: null, gain, destination, stream: destination.stream };

    try {
      await context.resume();
      let output = source;
      if (useNoiseSuppression) {
        const resources = await loadRnnoiseResources();
        await context.audioWorklet.addModule(resources.workletUrl);
        pipeline.suppressor = new resources.RnnoiseWorkletNode(context, {
          maxChannels: 1,
          wasmBinary: resources.wasmBinary,
        });
        source.connect(pipeline.suppressor);
        output = pipeline.suppressor;
      }
      output.connect(gain);
      gain.connect(destination);
      gain.gain.value = microphoneGain.value / 100;
      return pipeline;
    } catch (error) {
      destroyVoicePipeline(pipeline);
      throw error;
    }
  }

  async function configureRawVoiceTrack() {
    const track = rawVoiceStream?.getAudioTracks()[0];
    if (!track) return;
    await track.applyConstraints({
      autoGainControl: false,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: false,
      sampleRate: 48000,
    }).catch(() => {});
  }

  async function rebuildVoicePipeline() {
    const stream = rawVoiceStream;
    if (!stream) return;
    voiceProcessing.value = true;
    const previousPipeline = voicePipeline;
    const previousTrack = localVoiceStream?.getAudioTracks()[0] || null;
    let nextPipeline;

    try {
      await configureRawVoiceTrack();
      try {
        nextPipeline = await createVoicePipeline(stream, noiseSuppressionEnabled.value);
      } catch (error) {
        if (stream !== rawVoiceStream) return;
        if (!noiseSuppressionEnabled.value) throw error;
        noiseSuppressionEnabled.value = false;
        localStorage.setItem("watch-noise-suppression", "false");
        nextPipeline = await createVoicePipeline(stream, false);
        showToast("RNNoise 不可用，麦克风降噪已关闭");
      }
      if (stream !== rawVoiceStream) { destroyVoicePipeline(nextPipeline); return; }

      const nextTrack = nextPipeline.stream.getAudioTracks()[0];
      nextTrack.enabled = !voiceMuted.value;
      const replacements = [];
      for (const peer of peers.values()) {
        const sender = peer.connection.getSenders().find((item) => item.track === previousTrack || item.track?.kind === "audio");
        if (sender) replacements.push(sender.replaceTrack(nextTrack));
        else peer.connection.addTrack(nextTrack, nextPipeline.stream);
      }
      await Promise.allSettled(replacements);
      if (stream !== rawVoiceStream) { destroyVoicePipeline(nextPipeline); return; }

      voicePipeline = nextPipeline;
      localVoiceStream = nextPipeline.stream;
      destroyVoicePipeline(previousPipeline);
    } finally {
      if (stream === rawVoiceStream) voiceProcessing.value = false;
    }
  }

  function stopVoiceCapture() {
    voiceCaptureRequest = null;
    voiceStarting.value = false;
    voiceProcessing.value = false;
    destroyVoicePipeline(voicePipeline);
    voicePipeline = null;
    localVoiceStream = null;
    rawVoiceStream?.getTracks().forEach((track) => track.stop());
    rawVoiceStream = null;
  }

  async function joinVoice() {
    if (voiceStarting.value || voiceJoined.value) return;
    if (!signalingReady()) { voiceError.value = "房间连接恢复后可加入语音"; return; }
    if (!navigator.mediaDevices?.getUserMedia) {
      voiceError.value = globalThis.isSecureContext ? "此浏览器无法使用麦克风" : "请通过 HTTPS 打开房间后再使用麦克风";
      return;
    }
    const request = Symbol();
    voiceCaptureRequest = request;
    voiceStarting.value = true;
    voiceError.value = "";
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          autoGainControl: false,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: false,
          sampleRate: 48000,
        },
      });
      if (voiceCaptureRequest !== request) { stream.getTracks().forEach((track) => track.stop()); return; }
      rawVoiceStream = stream;
      await rebuildVoicePipeline();
      if (voiceCaptureRequest !== request) return;
      voiceJoined.value = true;
      voiceMuted.value = false;
      publishVoiceState(true, false);
    } catch (error) {
      if (voiceCaptureRequest !== request) return;
      stopVoiceCapture();
      voiceError.value = error.name === "NotAllowedError" ? "麦克风权限被拒绝" : "无法启动麦克风";
    } finally {
      if (voiceCaptureRequest === request) {
        voiceCaptureRequest = null;
        voiceStarting.value = false;
      }
    }
  }

  function leaveVoice() {
    const wasJoined = voiceJoined.value;
    voiceJoined.value = false;
    voiceMuted.value = false;
    voiceError.value = "";
    stopVoiceCapture();
    reconcileVoicePeers();
    if (wasJoined) publishVoiceState(false, false);
  }

  function toggleVoice() {
    if (voiceJoined.value) leaveVoice();
    else return joinVoice();
  }

  function toggleMicrophone(event) {
    const enabled = event.target.checked;
    for (const track of localVoiceStream?.getAudioTracks() || []) track.enabled = enabled;
    voiceMuted.value = !enabled;
    publishVoiceState(true, !enabled);
  }

  function changeMicrophoneGain(event) {
    const requestedValue = Number(event.target.value);
    const value = Number.isFinite(requestedValue) ? Math.min(250, Math.max(0, requestedValue)) : 100;
    microphoneGain.value = value;
    localStorage.setItem("watch-mic-gain", String(value));
    const gain = voicePipeline?.gain.gain;
    if (gain) gain.setTargetAtTime(value / 100, voicePipeline.context.currentTime, 0.02);
  }

  async function toggleNoiseSuppression(event) {
    if (voiceProcessing.value) return;
    const previous = noiseSuppressionEnabled.value;
    noiseSuppressionEnabled.value = event.target.checked;
    localStorage.setItem("watch-noise-suppression", String(noiseSuppressionEnabled.value));
    if (!voiceJoined.value) return;

    try {
      await rebuildVoicePipeline();
      showToast(noiseSuppressionEnabled.value ? "麦克风降噪已开启" : "麦克风降噪已关闭");
    } catch {
      noiseSuppressionEnabled.value = previous;
      localStorage.setItem("watch-noise-suppression", String(previous));
      await configureRawVoiceTrack();
      showToast("麦克风设置更新失败");
    }
  }

  function handleTyping(payload) {
    if (payload.peerId === clientId.value) return;
    if (payload.active) {
      typingPeers.set(payload.peerId, payload.name || members.get(payload.peerId)?.name || "有人");
      clearTimeout(typingTimers.get(payload.peerId));
      typingTimers.set(payload.peerId, setTimeout(() => typingPeers.delete(payload.peerId), 2200));
    } else {
      typingPeers.delete(payload.peerId);
    }
  }

  function clockPing() {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const clientSentAt = Date.now();
    send({ type: "clock-ping", requestId: createRequestId(), clientSentAt });
  }

  function checkSignaling() {
    if (signalingReady() && navigator.onLine && document.visibilityState === "visible") {
      if (missedClockPongs >= MAX_MISSED_CLOCK_PONGS) {
        disconnectSocket?.("房间服务器响应超时");
        return;
      }
      missedClockPongs += 1;
    }
    clockPing();
  }

  function handleMemberStatus(message) {
    const member = members.get(message.peerId);
    if (!member) return;
    member.playback = message.playback;
    member.network = message.network;

    evaluatePlaybackBarrier();
  }

  function resetRoom(reason, keepInvite = false) {
    const invite = keepInvite ? (roomId.value || joinRoomId.value) : "";
    const connection = socket;
    socket = null;
    disconnectSocket = null;
    clearTimeout(reconnectTimer);
    reconnectAttempts = 0;
    connectionError.value = "";
    retryAvailable.value = false;
    resumeToken = null;
    lastPublishedStatus = null;
    roomSocket = null;
    pausePeerConnections();
    sourceGeneration += 1;
    lineRequestVersion += 1;
    mediaLoadError.value = "";
    playbackGeneration += 1;
    showToast(reason || "房间已由管理员关闭");
    clearScheduledCommands();
    cancelPlaybackBarrier();
    pendingCommands.clear();
    sequence = -1;
    lastHeartbeatServerTime = 0;
    lastEndedSequence = -1;
    authorityState = null;
    syncBlocked.value = false;
    autoplayBlocked.value = false;
    syncPauseReason.value = "";
    smoothedDrift = null;
    destroyHls();
    loadedMediaUrl = "";
    videoElement.value?.pause();
    videoElement.value?.removeAttribute("src");
    videoElement.value?.load();
    leaveVoice();
    for (const peerId of [...peers.keys()]) closePeer(peerId);
    members.clear();
    messages.value = [];
    typingPeers.clear();
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    mediaUrl.value = "";
    mediaTitle.value = "尚未添加视频";
    mediaPoster.value = "";
    playlist.value = [];
    playlistTitle.value = "";
    playlistIndex.value = -1;
    currentTime.value = 0;
    duration.value = 0;
    seekPreview.value = null;
    playerPaused.value = true;
    applyingRemote = false;
    clientId.value = null;
    hostId.value = null;
    roomId.value = null;
    joined.value = false;
    joining.value = false;
    joinRoomId.value = invite;
    history.replaceState(null, "", invite ? `?room=${encodeURIComponent(invite)}` : location.pathname);
    updateConnectionStatus();
    connection?.close();
  }

  function leaveRoom() {
    if (!joined.value) return;
    if (signalingReady()) send({ type: "leave" });
    resetRoom("已离开房间");
  }

  function handleSocketMessage(message) {
    if (message.type === "account-logout") { accountSignedOut.value = true; resetRoom("账户已退出"); return; }
    if (message.type === "join-error") {
      if (joined.value && message.code === 503) { disconnectSocket?.(message.error); return; }
      resetRoom(message.error, message.code !== 410);
      connectionError.value = message.error;
      if (message.code === 401) requiresLogin.value = true;
      return;
    }
    if (message.type === "room-closed") { resetRoom(message.error); return; }
    if (message.type === "ice-servers") { handleIceServers(message); return; }
    if (message.type === "clock-pong") {
      missedClockPongs = 0;
      const receivedAt = Date.now();
      const rtt = receivedAt - message.clientSentAt;
      clockRtt = rtt;
      if (rtt < bestClockRtt) {
        bestClockRtt = rtt;
        serverOffset = message.serverAt - (message.clientSentAt + rtt / 2);
      }
      return;
    }

    if (message.type === "sync-state") {
      const state = message.state;
      if (state.sequence < sequence) return;
      authorityState = state;
      lastAuthorityAt = performance.now();
      hostId.value = message.hostId;
      if (state.paused && syncFresh() && document.visibilityState === "visible") syncBlocked.value = false;
      if (state.syncWaiting && isHost.value && !pendingPlaybackBarrier) {
        pendingPlaybackBarrier = { sequence: state.sequence, position: state.position, mediaUrl: state.mediaUrl, mediaTitle: state.mediaTitle };
      }
      waitingForPeers.value = Boolean(state.syncWaiting || syncBlocked.value || pendingPlaybackBarrier);
      syncPauseReason.value = state.syncReason || "";
      if (state.sequence > sequence) applyCommand({ id: `state-${state.sequence}`, ...state });
      else reconcilePlayback(state);
      return;
    }

    if (message.type === "joined") {
      const resumed = message.resumed && message.clientId === clientId.value;
      resumeToken = message.resumeToken || null;
      connectionError.value = "";
      retryAvailable.value = false;
      missedClockPongs = 0;
      playbackGeneration += 1;
      authorityState = message.state;
      lastAuthorityAt = performance.now();
      bestClockRtt = Infinity;
      clockRtt = Infinity;
      lastHeartbeatServerTime = 0;
      lastEndedSequence = -1;
      syncPauseReason.value = message.state.syncReason || "";
      cancelPlaybackBarrier();
      clearScheduledCommands();
      pendingCommands.clear();
      joining.value = false;
      iceServers = message.iceServers?.length ? message.iceServers : BUILD_TIME_ICE_SERVERS;
      clientId.value = message.clientId;
      hostId.value = message.hostId;
      roomId.value = message.roomId;
      sequence = message.state.sequence - 1;
      members.clear();
      message.members.forEach((member) => members.set(member.id, member));
      for (const peerId of peers.keys()) {
        if (!resumed || !members.has(peerId)) closePeer(peerId);
      }
      messages.value = [...message.messages];
      playlist.value = message.playlist || [];
      playlistTitle.value = message.playlistTitle || "";
      mediaPoster.value = message.mediaPoster || "";
      availableLines.value = [];
      linesLoading.value = false;
      lineLabel.value = message.state.lineLabel || "默认线路";
      joined.value = true;
      roomSocket = socket;
      lastPublishedStatus = null;
      updateConnectionStatus();
      history.replaceState(null, "", `?room=${roomId.value}`);
      if (message.state.paused && document.visibilityState === "visible") syncBlocked.value = false;
      if (message.state.syncWaiting && isHost.value) {
        pendingPlaybackBarrier = { sequence: message.state.sequence, position: message.state.position, mediaUrl: message.state.mediaUrl, mediaTitle: message.state.mediaTitle };
      }
      waitingForPeers.value = Boolean(message.state.syncWaiting || syncBlocked.value);
      applyCommand({ id: `initial-${message.state.sequence}`, ...message.state });
      if (syncBlocked.value && !message.state.paused) send({ type: "sync-hold" });
      clockPing();
      publishMemberStatus();
      if (voiceJoined.value || members.get(clientId.value)?.voiceEnabled) publishVoiceState(voiceJoined.value, voiceMuted.value);
      resumePeerConnections();
      return;
    }

    if (message.type === "peer-joined") {
      members.set(message.peer.id, message.peer);
      return;
    }
    if (message.type === "peer-left") {
      members.delete(message.peerId);
      typingPeers.delete(message.peerId);
      closePeer(message.peerId);
      evaluatePlaybackBarrier();
      return;
    }
    if (message.type === "host-changed") {
      playbackGeneration += 1;
      hostId.value = message.hostId;
      cancelPlaybackBarrier();
      if (message.state) {
        sequence = message.state.sequence;
        clearScheduledCommands();
        executeCommand({
          id: `host-change-${message.state.sequence}`,
          ...message.state,
          executeAt: message.state.serverTime,
          seekTolerance: 0.5,
        });
      }
      showToast(isHost.value ? "你现在是房主，播放已接管" : "房主已变更");
      return;
    }
    if (message.type === "signal") handleSignal(message);
    if (message.type === "available-lines" && message.roomId === roomId.value) {
      const version = lineRequestVersion;
      const url = mediaUrl.value;
      lineLabel.value = message.lines.find(line => line.current)?.name || lineLabel.value;
      Promise.all(message.lines.map(async line => {
        try { await checkMediaAvailability(line.url); return line; } catch { return null; }
      })).then(lines => {
        if (version !== lineRequestVersion || url !== mediaUrl.value || message.roomId !== roomId.value || disposed) return;
        availableLines.value = lines.filter(Boolean); linesLoading.value = false;
      });
    }
    if (message.type === "line-error") { linesLoading.value = false; showToast(message.error); }
    if (message.type === "playlist") {
      playlist.value = message.items || [];
      playlistTitle.value = message.title || "";
      if (!playlist.value.length) playlistIndex.value = -1;
    }
    if (message.type === "sync-command") {
      if (message.command.requireHostResume) cancelPlaybackBarrier();
      syncPauseReason.value = message.command.syncReason || "";
      if (message.command.resumePlay && isHost.value) {
        cancelPlaybackBarrier();
        pendingPlaybackBarrier = { id: createRequestId(), sequence: message.command.sequence, position: message.command.position, mediaUrl: message.command.mediaUrl, mediaTitle: message.command.mediaTitle };
        waitingForPeers.value = true;
      }
      applyCommand(message.command);
    }
    if (message.type === "room-state") {
      hostId.value = message.hostId;
      applyCommand({ id: `state-${message.state.sequence}`, ...message.state });
    }
    if (message.type === "chat") renderMessage(message.message);
    if (message.type === "typing") handleTyping(message);
    if (message.type === "member-status") handleMemberStatus(message);
    if (message.type === "voice-state") updateMemberVoice(message.peerId, message.enabled, message.muted, message.voiceId);
  }

  function scheduleReconnect(delay = 1000 * 2 ** reconnectAttempts) {
    clearTimeout(reconnectTimer);
    if (!joined.value || disposed || retryAvailable.value) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      retryAvailable.value = true;
      connectionError.value = "自动重连失败，请手动重试。";
    } else if (navigator.onLine) {
      reconnectTimer = setTimeout(() => joinRoom(true), delay);
    }
  }

  function retryConnection() {
    if (!retryAvailable.value) return;
    retryAvailable.value = false;
    reconnectAttempts = 0;
    joinRoom(true);
  }

  function reconnectWhenOnline() {
    missedClockPongs = 0;
    if (signalingReady()) resumePeerConnections();
    else if (!socket) {
      scheduleReconnect(0);
      updateConnectionStatus();
    }
  }

  function connectionClosed(reason) {
    pausePeerConnections();
    if (mediaUrl.value && (authorityState?.paused === false || videoElement.value?.paused === false)) {
      pauseForSafety("连接断开，已保护暂停");
    }
    joining.value = false;
    if (!joined.value) connectionError.value = reason;
    scheduleReconnect();
    updateConnectionStatus();
  }

  async function joinRoom(reconnect = false) {
    reconnect = reconnect === true;
    if (joining.value || (joined.value && !reconnect)) return;
    const name = joinName.value.trim();
    const requestedRoomId = reconnect ? roomId.value : joinRoomId.value.trim().toUpperCase() || randomRoomId();
    if (!name) return;
    joining.value = true;
    connectionError.value = "";
    if (!reconnect && selectedResource.value?.url) {
      try { await checkMediaAvailability(selectedResource.value.url); }
      catch (cause) { joining.value = false; showToast(cause.message); return; }
      if (disposed) return;
    }
    localStorage.setItem("watch-name", name);
    if (reconnect) reconnectAttempts += 1;
    connectionLabel.value = reconnect ? "正在重新连接" : "连接中";
    clearTimeout(reconnectTimer);
    let connection;
    try { connection = new WebSocket(resolveWebSocketUrl()); }
    catch { connectionClosed("无法连接房间服务器，请检查连接后重试。"); return; }
    socket = connection;
    let joinedAt = null;
    function handleClose(reason) {
      clearTimeout(joinTimeout);
      if (socket !== connection) return;
      socket = null;
      roomSocket = null;
      disconnectSocket = null;
      missedClockPongs = 0;
      if (joinedAt !== null && performance.now() - joinedAt >= STABLE_CONNECTION_MS) reconnectAttempts = 0;
      connectionClosed(reason);
    }
    function disconnect(reason) {
      handleClose(reason);
      connection.close();
    }
    disconnectSocket = disconnect;
    const joinTimeout = setTimeout(() => disconnect("房间服务器连接超时，请重试。"), JOIN_TIMEOUT_MS);
    connection.addEventListener("open", () => {
      if (socket !== connection) return;
      const resource = selectedResource.value;
      send({ type: "join", syncProtocol: SYNC_PROTOCOL, roomId: requestedRoomId, name, reconnect, resumeToken,
        resourceId: resource?.id || "", media: resource?.id ? null : resource,
        selectionId: resource?.selectionId || "", playlistIndex: resource?.playlistIndex || 0,
        collectionResourceId: resource?.collectionResourceId || "",
        libraryGroupId: resource?.libraryGroupId || "",
        resumePosition: resource?.resumePosition || 0,
      });
      for (let index = 0; index < 5; index += 1) {
        setTimeout(() => { if (socket === connection) clockPing(); }, index * 350);
      }
    });
    connection.addEventListener("message", (event) => {
      if (socket !== connection) return;
      const message = JSON.parse(event.data);
      if (message.type === "joined" || message.type === "join-error") clearTimeout(joinTimeout);
      if (message.type === "joined") joinedAt = performance.now();
      handleSocketMessage(message);
    });
    connection.addEventListener("close", () => handleClose("无法连接房间服务器，请重试。"));
  }

  function sendChat() {
    const text = chatText.value.trim();
    if (!text) return;
    send({ type: "chat", text });
    chatText.value = "";
    sendTyping(false);
  }

  function selectResource(resource) {
    selectedResource.value = resource;
    joinRoomId.value = "";
  }

  function sendTyping(active) {
    send({ type: "typing", active });
    lastTypingSent = active;
  }

  function notifyTyping() {
    const active = chatText.value.length > 0;
    if (active !== lastTypingSent) sendTyping(active);
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => sendTyping(false), 1500);
  }

  async function copyRoomLink() {
    await navigator.clipboard.writeText(location.href);
    showToast("房间链接已复制");
  }

  function resumeRemoteAudio() {
    if (!voiceJoined.value) return;
    if (voiceError.value === "点击页面后恢复语音") voiceError.value = "";
    for (const audio of remoteAudios.values()) audio.play().catch(() => {});
  }

  document.addEventListener("pointerdown", resumeRemoteAudio, { capture: true });

  document.addEventListener("visibilitychange", visibilityChanged);
  window.addEventListener("offline", visibilityChanged);
  window.addEventListener("online", reconnectWhenOnline);
  const heartbeatInterval = setInterval(() => {
    if (!joined.value || !mediaUrl.value) return;
    if (!syncFresh() && (!videoElement.value?.paused || authorityState?.paused === false)) pauseForSafety("同步信号超时，已保护暂停");
    publishMemberStatus(true);
  }, SYNC_TICK_MS);
  const networkStatsInterval = setInterval(updateNetworkStats, 2000);
  const clockInterval = setInterval(checkSignaling, CLOCK_PING_INTERVAL_MS);

  onBeforeUnmount(() => {
    disposed = true;
    clearTimeout(reconnectTimer);
    clearInterval(heartbeatInterval);
    clearInterval(networkStatsInterval);
    clearInterval(clockInterval);
    clearScheduledCommands();
    clearTimeout(typingTimer);
    clearTimeout(toastTimer);
    destroyHls();
    document.removeEventListener("pointerdown", resumeRemoteAudio, { capture: true });
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.removeEventListener("offline", visibilityChanged);
    window.removeEventListener("online", reconnectWhenOnline);
    if (signalingReady()) send({ type: "leave" });
    pausePeerConnections();
    stopVoiceCapture();
    for (const peerId of [...peers.keys()]) closePeer(peerId);
    socket?.close();
  });

  return {
    qualityLevels,
    mediaLoadError,
    retryMedia,
    selectedQuality,
    currentQualityLabel,
    qualitySummary,
    changeQuality,
    autoplayBlocked,
    allowPlayback,
    playlist,
    playlistTitle,
    playlistIndex,
    autoAdvance,
    selectPlaylistItem,
    handlePlaybackEnded,
    changeAutoAdvance,
    availableLines,
    linesLoading,
    lineLabel,
    requestLines,
    switchLine,
    activeTab,
    bufferBarValue,
    canControl,
    chatText,
    clientId,
    connected,
    connectionError,
    connectionLabel,
    copyRoomLink,
    currentTime,
    changeMicrophoneGain,
    displayedTime,
    duration,
    enterFullscreen,
    noiseSuppressionEnabled,
    formatTime,
    handleMediaError,
    handlePlaybackBuffering,
    handlePlaybackReady,
    hostId,
    isHost,
    joined,
    joinName,
    joinRoom,
    joinRoomId,
    leaveRoom,
    retryAvailable,
    retryConnection,
    selectedResource,
    joining,
    requiresLogin,
    accountSignedOut,
    selectResource,
    loadMedia,
    mediaTitle,
    mediaPoster,
    mediaFormat,
    mediaUrl,
    memberList,
    messages,
    microphoneGain,
    networkLabel,
    networkTone,
    notifyTyping,
    playerPaused,
    playbackLabel,
    previewSeek,
    remoteAudioContainer,
    roomId,
    roomBufferSummary,
    roomHealth,
    seek,
    sendChat,
    showToast,
    toast,
    toastVisible,
    toggleMicrophone,
    toggleNoiseSuppression,
    togglePlay,
    toggleVideoMute,
    toggleVoice,
    typingText,
    updatePlayerState,
    videoElement,
    videoFrame,
    videoMuted,
    voiceError,
    voiceJoined,
    voiceMuted,
    voiceProcessing,
    voiceStarting,
    voiceStatus,
    volume,
    waitingForPeers,
    changeVolume,
  };
}
