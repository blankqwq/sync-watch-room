import { computed, nextTick, onBeforeUnmount, reactive, ref } from "vue";
import { SYNC_TICK_MS, SYNC_IDLE_TICK_MS, SYNC_LEASE_MS, SYNC_PROTOCOL, MEMBER_STATUS_UPDATE_MS, MAX_SYNC_DELAY_MS, MAX_SYNC_RTT_MS, ALIGN_TOLERANCE_SECONDS, memberStatusChanged } from "../../shared/sync.js";
import { checkMediaAvailability, clearMediaFailure, markMediaAvailable, markMediaUnavailable, prioritizeMediaLines } from "../media-availability.js";
import { describeHlsError } from "../media-errors.js";
import { AUDIO_LOSS_WINDOW_MS, createAudioLossSampler } from "../voice-quality.js";
import { describeVoiceIce, summarizeVoiceIce } from "../voice-ice-diagnostics.js";
import { enqueueSignal, optimizeVoiceSdp } from "../voice-sdp.js";

const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const COMMAND_DELAY_MS = 180;
const MIN_BUFFER_AHEAD_SECONDS = 1.5;
const ICE_SERVER_REQUEST_TIMEOUT_MS = 6500;
const TURN_RENEWAL_LEAD_MS = 60000;
const TURN_REFRESH_BACKOFF_MS = 15000;
const PEER_DISCONNECTED_GRACE_MS = 4000;
const PEER_CONNECT_TIMEOUT_MS = 15000;
const JOIN_TIMEOUT_MS = 8000;
const MAX_RECONNECT_ATTEMPTS = 4;
const STABLE_CONNECTION_MS = 15000;
const CLOCK_PING_INTERVAL_MS = 500;
const VOICE_METER_INTERVAL_MS = 150;
const SPEAKING_HOLD_MS = 600;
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
  let stunOnlyIceServers = DEFAULT_ICE_SERVERS;
  let iceServersExpiresAt = 0;
  let cloudflareTurn = false;
  let turnRevision = null;
  let iceServerRetryAt = 0;
  let renewingVoiceIce = false;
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
  const voicePeerNetworks = reactive(new Map());
  const voiceRouteDiagnostics = reactive(new Map());
  let voiceConnectionCount = 0;
  const failedVoicePeers = reactive(new Map());
  const speakingPeers = reactive(new Set());
  const speakingSince = new Map();
  const peerVoiceVolumes = reactive(new Map());
  const localVoiceLevel = ref(0);
  let voiceMeterTimer = null;
  const pendingCommands = new Set();
  const scheduledCommands = new Set();
  const typingTimers = new Map();
  const remoteAudios = new Map();
  const blockedAudios = reactive(new Set());
  const audioPlaybackBlocked = computed(() => blockedAudios.size > 0);
  const retryingAudioPlayback = ref(false);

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
  const voiceRetryAvailable = computed(() => voiceJoined.value && connected.value && failedVoicePeers.size > 0);
  const hasConnectedVoicePeer = computed(() => [...voicePeerNetworks.values()].some((network) => network.connectionState === "connected"));
  const voiceConnectionSummary = computed(() => {
    if (!voiceJoined.value) return null;
    const self = members.get(clientId.value);
    const network = self?.network;
    const othersInVoice = memberList.value.some((member) => member.id !== clientId.value && member.voiceEnabled);
    if (!othersInVoice || !network) return null;
    if (["failed", "closed", "disconnected"].includes(network.connectionState)) {
      const scope = hasConnectedVoicePeer.value ? "部分语音" : "";
      const label = `${scope}${network.connectionState === "disconnected" ? "重连中" : "连接异常"}`;
      return { label, tone: "poor", path: network.path, latencyMs: null };
    }
    if (network.connectionState !== "connected") {
      return { label: "协商中…", tone: "checking", path: "checking", latencyMs: null };
    }
    const pathLabel = network.path === "relay" ? "TURN" : network.path === "direct" ? "P2P" : "语音";
    const label = network.latencyMs != null ? `${pathLabel} · ${network.latencyMs} ms` : `${pathLabel} 已连`;
    return { label, tone: networkTone(self), path: network.path, latencyMs: network.latencyMs };
  });
  const voiceStatus = computed(() => {
    if (voiceError.value) return voiceError.value;
    if (audioPlaybackBlocked.value) return "远端语音尚未播放";
    if (voiceStarting.value) return "正在请求麦克风权限…";
    if (voiceProcessing.value) return "正在应用语音设置…";
    if (!voiceJoined.value) return "语音未加入";
    if (!connected.value) return "等待房间重连";
    const othersInVoice = memberList.value.some((member) => member.id !== clientId.value && member.voiceEnabled);
    if (!othersInVoice) return "等待其他成员加入语音";
    if (voiceRetryAvailable.value) return hasConnectedVoicePeer.value ? "部分语音连接失败，可重试" : "语音连接失败，可重试";
    const state = members.get(clientId.value)?.network?.connectionState;
    if (state === "failed" || state === "disconnected") return hasConnectedVoicePeer.value ? "部分语音正在恢复…" : "语音正在恢复…";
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

  function getVoiceNetwork(member) {
    if (!member) return null;
    return member.id === clientId.value ? member.network : voicePeerNetworks.get(member.id);
  }

  function networkTone(member) {
    const network = getVoiceNetwork(member);
    if (!network || ["new", "connecting"].includes(network.connectionState)) return "checking";
    if (["disconnected", "failed", "closed"].includes(network.connectionState)) return "poor";
    if ((network.latencyMs ?? 0) >= 300 || (network.packetLoss ?? 0) >= 8) return "poor";
    if ((network.latencyMs ?? 0) >= 150 || (network.packetLoss ?? 0) >= 3) return "fair";
    return "good";
  }

  function networkLabel(member) {
    const network = getVoiceNetwork(member);
    if (!network || ["new", "connecting"].includes(network.connectionState)) return "检测中";
    const scope = member.id === clientId.value && hasConnectedVoicePeer.value ? "部分语音" : "";
    if (network.connectionState === "disconnected") return `${scope}连接中断`;
    if (["failed", "closed"].includes(network.connectionState)) return `${scope}连接异常`;
    const pathLabel = network.path === "relay" ? "TURN" : network.path === "direct" ? "P2P" : "";
    if (network.latencyMs == null) return `${pathLabel || "语音"} 已连`;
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
            failMedia(url, reason.message, reason.unavailable);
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
      return failMedia(mediaUrl.value, reason.message, reason.unavailable);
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

  async function samplePeerNetwork(peer, onTransition = false) {
    if (!currentPeer(peer)) return;
    if (!peerConnected(peer)) {
      peer.audioLossSampler = null;
      peer.packetLoss = null;
      peer.latencyMs = null;
      peer.path = "checking";
      if (!onTransition && failedVoicePeers.has(peer.id)) return;
    }
    const sampledAt = performance.now();
    if (peer.samplingAt != null && sampledAt - peer.samplingAt < AUDIO_LOSS_WINDOW_MS) return;
    peer.samplingAt = sampledAt;

    try {
      const reports = await peer.connection.getStats();
      if (!currentPeer(peer) || peer.samplingAt !== sampledAt || performance.now() - sampledAt >= AUDIO_LOSS_WINDOW_MS) return;
      const { selectedPair, path, details } = summarizeVoiceIce(reports);
      const snapshot = {
        signaling: peer.connection.signalingState,
        gathering: peer.connection.iceGatheringState,
        ice: peer.connection.iceConnectionState,
        connection: peer.connection.connectionState,
        ...details,
      };
      const { requestsSent, responsesReceived, ...states } = details.directChecks;
      const interrupted = ["disconnected", "failed", "closed"].includes(snapshot.ice);
      const reason = interrupted ? "语音连接中断，可查看最近的直连探测计数。" : describeVoiceIce(details);
      const previous = voiceRouteDiagnostics.get(peer.id);
      if (previous?.reason !== reason || previous?.requestsSent !== requestsSent || previous?.responsesReceived !== responsesReceived) {
        voiceRouteDiagnostics.set(peer.id, { reason, requestsSent, responsesReceived });
      }
      // Periodic ICE traffic can increase counters even on a healthy, unchanged route.
      const signature = JSON.stringify({ ...snapshot, directChecks: states, reason });
      if (signature !== peer.lastIceLog) {
        peer.lastIceLog = signature;
        console.info(peer.iceLogLabel, reason, snapshot);
      }
      if (!peerConnected(peer)) return;
      peer.path = path;
      peer.audioLossSampler ||= createAudioLossSampler();
      peer.packetLoss = peer.audioLossSampler(reports, sampledAt);
      peer.packetLossSampledAt = sampledAt;
      peer.latencyMs = Number.isFinite(selectedPair?.currentRoundTripTime) ? Math.round(selectedPair.currentRoundTripTime * 1000) : null;
    } catch (error) {
      if (!currentPeer(peer) || peer.samplingAt !== sampledAt) return;
      if (peer.lastIceLog !== "stats-unavailable") {
        peer.lastIceLog = "stats-unavailable";
        voiceRouteDiagnostics.set(peer.id, { reason: "浏览器暂时无法提供直连检查结果。", requestsSent: null, responsesReceived: null });
        console.warn(peer.iceLogLabel, "无法读取 ICE 统计", { ice: peer.connection.iceConnectionState, error: error.name });
      }
      peer.audioLossSampler = null;
      peer.packetLoss = null;
      peer.latencyMs = null;
    } finally {
      if (peer.samplingAt === sampledAt) peer.samplingAt = null;
    }
  }

  function refreshLocalNetwork() {
    const now = performance.now();
    for (const peer of peers.values()) {
      const states = [peer.connection.connectionState, peer.connection.iceConnectionState];
      const connected = peerConnected(peer);
      let connectionState = "connecting";
      if (failedVoicePeers.has(peer.id) || states.includes("failed") || states.includes("closed")) connectionState = "failed";
      else if (states.includes("disconnected")) connectionState = "disconnected";
      else if (connected) connectionState = "connected";
      const latencyMs = connected ? peer.latencyMs : null;
      const packetLoss = connected && now - peer.packetLossSampledAt < AUDIO_LOSS_WINDOW_MS ? peer.packetLoss : null;
      const path = connected ? peer.path : "checking";
      const previous = voicePeerNetworks.get(peer.id);
      if (previous?.connectionState !== connectionState || previous?.path !== path || previous?.latencyMs !== latencyMs || previous?.packetLoss !== packetLoss) {
        voicePeerNetworks.set(peer.id, { connectionState, path, latencyMs, packetLoss });
      }
    }
    for (const peerId of failedVoicePeers.keys()) {
      if (!peers.has(peerId)) voicePeerNetworks.set(peerId, { connectionState: "failed", path: "checking", latencyMs: null, packetLoss: null });
    }
    const peerNetworks = [...voicePeerNetworks.values()];
    const states = peerNetworks.map((network) => network.connectionState);
    let connectionState = "new";
    if (states.includes("failed")) connectionState = "failed";
    else if (states.includes("disconnected")) connectionState = "disconnected";
    else if (states.length) connectionState = states.every((state) => state === "connected") ? "connected" : "connecting";
    const latencies = peerNetworks.map((network) => network.latencyMs).filter(Number.isFinite);
    const losses = peerNetworks.map((network) => network.packetLoss).filter(Number.isFinite);
    const paths = peerNetworks.map((network) => network.path);
    localNetwork = {
      latencyMs: latencies.length ? Math.round(Math.max(...latencies)) : null,
      packetLoss: losses.length ? Math.max(...losses) : null,
      connectionState,
      path: paths.includes("relay") ? "relay" : paths.includes("direct") ? "direct" : "checking",
    };
  }

  async function updateNetworkStats() {
    if (!peers.size) return;
    void renewCloudflareVoiceIce();
    await Promise.allSettled([...peers.values()].map((peer) => samplePeerNetwork(peer)));
    refreshLocalNetwork();
    publishMemberStatus();
  }

  // Encodings are only populated once negotiation completes, so this runs after the peer connects.
  async function applyVoiceSenderParameters(sender, extended) {
    const params = sender.getParameters();
    const encoding = params?.encodings?.[0];
    if (!encoding) return false;
    encoding.maxBitrate = 48000;
    if (extended) {
      encoding.priority = "high";
      encoding.networkPriority = "high";
    }
    await sender.setParameters(params);
    return true;
  }

  async function configureVoiceSenders(peer) {
    if (peer.sendersConfigured) return;
    const senders = peer.connection.getSenders().filter((sender) => sender.track?.kind === "audio"
      && typeof sender.getParameters === "function" && typeof sender.setParameters === "function");
    if (!senders.length) return;
    peer.sendersConfigured = true;
    for (const sender of senders) {
      try {
        if (await applyVoiceSenderParameters(sender, true)) continue;
      } catch {
        // Some browsers reject priority fields; retry with bitrate only and fresh parameters.
      }
      try { await applyVoiceSenderParameters(sender, false); } catch {}
    }
  }

  function addLocalVoiceTracks(peer) {
    if (!localVoiceStream) return;
    const senderTrackIds = new Set(peer.connection.getSenders().map((sender) => sender.track?.id));
    for (const track of localVoiceStream.getAudioTracks()) {
      if (!senderTrackIds.has(track.id)) peer.connection.addTrack(track, localVoiceStream);
    }
  }

  function remotePeerAudioLevel(peer) {
    let level = 0;
    for (const receiver of peer.connection.getReceivers?.() || []) {
      if (receiver.track?.kind !== "audio" || typeof receiver.getSynchronizationSources !== "function") continue;
      for (const source of receiver.getSynchronizationSources()) {
        if (Number.isFinite(source.audioLevel)) level = Math.max(level, source.audioLevel);
      }
    }
    return level;
  }

  function updateSpeaking(id, active, now) {
    if (active) {
      speakingSince.set(id, now);
      speakingPeers.add(id);
    } else if (speakingPeers.has(id) && now - (speakingSince.get(id) || 0) > SPEAKING_HOLD_MS) {
      speakingPeers.delete(id);
    }
  }

  function sampleRemoteSpeaking(now) {
    for (const peer of peers.values()) {
      const muted = members.get(peer.id)?.voiceMuted;
      let level = 0;
      if (!muted && peerConnected(peer)) {
        try { level = remotePeerAudioLevel(peer); } catch {}
      }
      updateSpeaking(peer.id, level > 0.03, now);
    }
  }

  function getPeerVoiceVolume(peerId) {
    const saved = peerVoiceVolumes.get(peerId);
    return Number.isFinite(saved) ? saved : 100;
  }

  function setPeerVoiceVolume(peerId, value) {
    const numeric = Number(value);
    const clamped = Number.isFinite(numeric) ? Math.min(100, Math.max(0, Math.round(numeric))) : 100;
    peerVoiceVolumes.set(peerId, clamped);
    const audio = remoteAudios.get(peerId);
    if (audio) audio.volume = clamped / 100;
  }

  async function playRemoteAudio(peerId, audio) {
    const stream = audio.srcObject;
    try {
      await audio.play();
      if (remoteAudios.get(peerId) === audio && stream === audio.srcObject) blockedAudios.delete(peerId);
    } catch {
      if (remoteAudios.get(peerId) === audio && stream === audio.srcObject) blockedAudios.add(peerId);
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
    audio.volume = getPeerVoiceVolume(peerId) / 100;
    audio.muted = !voiceJoined.value;
    if (voiceJoined.value) playRemoteAudio(peerId, audio);
  }

  function removeRemoteVoice(peerId) {
    blockedAudios.delete(peerId);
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
    const { connectionState, iceConnectionState } = peer.connection;
    return (!connectionState || connectionState === "connected") && ["connected", "completed"].includes(iceConnectionState);
  }

  function finishIceServerRequest(received) {
    if (!iceServerRequest) return;
    const request = iceServerRequest;
    iceServerRequest = null;
    clearTimeout(request.timer);
    request.resolve(received);
  }

  function handleIceServers(message) {
    if (!iceServerRequest || iceServerRequest.id !== message.requestId || iceServerRequest.socket !== roomSocket) return;
    if (message.error || !Array.isArray(message.iceServers)
      || (cloudflareTurn && (!message.iceServers.length || readIceServerExpiry(message) <= estimatedServerTime()))) {
      failIceServerRequest();
      return;
    }
    loadIceServers(message);
    iceServerRetryAt = 0;
    finishIceServerRequest(true);
  }

  function readIceServerExpiry(message) {
    return Number.isFinite(message.iceServersExpiresAt) && message.iceServersExpiresAt > 0 ? message.iceServersExpiresAt : 0;
  }

  function loadIceServers(message) {
    iceServers = Array.isArray(message.iceServers) && message.iceServers.length ? message.iceServers : BUILD_TIME_ICE_SERVERS;
    iceServersExpiresAt = cloudflareTurn ? readIceServerExpiry(message) : 0;
    if (!cloudflareTurn) return;
    stunOnlyIceServers = iceServers.flatMap(({ urls }) => {
      const stunUrls = [urls].flat().filter((url) => /^stuns?:/i.test(url));
      return stunUrls.length ? [{ urls: stunUrls }] : [];
    });
    if (!stunOnlyIceServers.length) stunOnlyIceServers = DEFAULT_ICE_SERVERS;
  }

  function applyTurnSettings(message, sameSession) {
    const nextCloudflareTurn = message.turnProvider === "cloudflare";
    const nextRevision = Number.isSafeInteger(message.turnRevision) ? message.turnRevision : null;
    const unchanged = sameSession && cloudflareTurn === nextCloudflareTurn && turnRevision === nextRevision;
    if (unchanged && cloudflareTurn && iceServersExpiresAt && readIceServerExpiry(message) <= iceServersExpiresAt) return;

    if (!unchanged) finishIceServerRequest(false);
    cloudflareTurn = nextCloudflareTurn;
    turnRevision = nextRevision;
    loadIceServers(message);
    iceServerRetryAt = 0;
  }

  function failIceServerRequest() {
    if (cloudflareTurn) {
      iceServerRetryAt = Date.now() + TURN_REFRESH_BACKOFF_MS;
      console.warn("Cloudflare TURN credentials unavailable; using remaining ICE candidates");
    }
    finishIceServerRequest(false);
  }

  function requestIceServers() {
    if (iceServerRequest) return iceServerRequest.promise;
    if (!signalingReady() || (cloudflareTurn && Date.now() < iceServerRetryAt)) return Promise.resolve(false);
    const id = createRequestId();
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const timer = setTimeout(failIceServerRequest, ICE_SERVER_REQUEST_TIMEOUT_MS);
    iceServerRequest = { id, socket: roomSocket, promise, resolve, timer };
    send({ type: "ice-servers", requestId: id });
    return promise;
  }

  function availableIceServers() {
    return cloudflareTurn && iceServersExpiresAt <= estimatedServerTime() ? stunOnlyIceServers : iceServers;
  }

  function setPeerIceServers(peer) {
    if (peer.connection.connectionState === "closed") return true;
    const servers = availableIceServers();
    try {
      if (peer.iceServerList !== servers) {
        peer.connection.setConfiguration({ ...peer.connection.getConfiguration(), iceServers: servers });
        peer.iceServerList = servers;
      }
      peer.iceServersExpiresAt = servers === iceServers ? iceServersExpiresAt : 0;
      return true;
    } catch {
      console.warn("Could not update WebRTC ICE configuration");
      return false;
    }
  }

  async function refreshPeerIceServers(peer) {
    const activeSocket = roomSocket;
    if (cloudflareTurn) {
      if (iceCredentialsExpireSoon()) await requestIceServers();
    } else if (!await requestIceServers()) {
      return false;
    }
    return currentPeer(peer) && activeSocket === roomSocket && signalingReady() && setPeerIceServers(peer);
  }

  function iceCredentialsExpireSoon() {
    if (cloudflareTurn) return iceServersExpiresAt <= estimatedServerTime() + TURN_RENEWAL_LEAD_MS;
    return iceServers.some(({ username }) => {
      const expires = /^(\d+):/.exec(username || "");
      return expires && Number(expires[1]) * 1000 <= estimatedServerTime() + TURN_RENEWAL_LEAD_MS;
    });
  }

  async function renewCloudflareVoiceIce() {
    if (!cloudflareTurn || renewingVoiceIce || !signalingReady()) return;
    const now = estimatedServerTime();
    const due = [...peers.values()].filter((peer) => peer.initiator && peerConnected(peer)
      && !peer.iceRestartOffer && !peer.recovering && peer.path !== "direct" && now >= peer.nextTurnRestartAt
      && peer.connection.signalingState === "stable" && typeof peer.connection.restartIce === "function")
      .map((peer) => ({
        peer,
        deadline: Math.min(...[peer.iceServersExpiresAt, peer.remoteIceServersExpiresAt].filter((expiry) => expiry > 0)),
      }))
      .filter(({ deadline }) => deadline <= now + TURN_RENEWAL_LEAD_MS);
    if (!due.length) return;

    const activeSocket = roomSocket;
    renewingVoiceIce = true;
    try {
      if (iceCredentialsExpireSoon() && !await requestIceServers()) return;
      if (activeSocket !== roomSocket || !signalingReady()) return;
      for (const { peer } of due) {
        if (!currentPeer(peer) || !peerConnected(peer) || peer.iceRestartOffer || peer.recovering
          || peer.connection.signalingState !== "stable") continue;
        // The answerer may keep its old lease after an upstream timeout. Give it time to retry.
        peer.nextTurnRestartAt = now + TURN_REFRESH_BACKOFF_MS;
        if (!setPeerIceServers(peer)) continue;
        try {
          peer.iceRestartOffer = true;
          peer.connection.restartIce();
        } catch {
          peer.iceRestartOffer = false;
          console.warn("Could not renew the WebRTC TURN allocation");
        }
      }
    } finally {
      renewingVoiceIce = false;
    }
  }

  function sendPeerDescription(peer, restart) {
    const data = { description: optimizeVoiceSdp(peer.connection.localDescription) };
    if (restart !== undefined) data.restart = restart;
    if (cloudflareTurn) data.iceServersExpiresAt = peer.iceServersExpiresAt;
    sendPeerSignal(peer, data);
  }

  function sendPeerSignal(peer, data) {
    if (!currentPeer(peer)) return;
    const payload = { type: "signal", target: peer.id, data: { ...data, voicePair: peer.voicePair, generation: peer.generation } };
    if (signalingReady()) {
      send(payload);
    } else {
      enqueueSignal(peer.outgoingSignals, payload, 128);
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
      handlePeerState(peer);
    }
  }

  function handlePeerState(peer) {
    if (!currentPeer(peer)) return;
    if (peerConnected(peer) && !peer.rebuildRequested) {
      clearPeerRecoveryTimer(peer);
      peer.recoveryAttempts = 0;
      failedVoicePeers.delete(peer.id);
    } else {
      schedulePeerRecovery(peer);
    }
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function schedulePeerRecovery(peer) {
    if (!signalingReady() || peer.recovering || failedVoicePeers.has(peer.id)) return;
    const failed = peer.connection.iceConnectionState === "failed" || peer.connection.connectionState === "failed";
    const closed = peer.connection.iceConnectionState === "closed" || peer.connection.connectionState === "closed";
    const urgent = peer.rebuildRequested || (!peer.recoveryAttempts && (closed || failed));
    if (peer.recoveryTimer && !urgent) return;
    clearPeerRecoveryTimer(peer);
    const disconnected = peer.connection.iceConnectionState === "disconnected" || peer.connection.connectionState === "disconnected";
    const delay = urgent ? 0 : disconnected && !peer.recoveryAttempts ? PEER_DISCONNECTED_GRACE_MS : PEER_CONNECT_TIMEOUT_MS;
    peer.recoveryTimer = setTimeout(() => {
      peer.recoveryTimer = null;
      if (!currentPeer(peer) || !signalingReady()) return;
      if (peer.recoveryAttempts >= 2) markVoicePeerFailed(peer.id, peer.voicePair);
      else recoverPeer(peer);
    }, delay);
  }

  function markVoicePeerFailed(peerId, voicePair) {
    failedVoicePeers.set(peerId, voicePair);
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function requestPeerRebuild(peer) {
    failedVoicePeers.delete(peer.id);
    peer.recoveryAttempts = 0;
    peer.rebuildRequested = true;
    handlePeerState(peer);
  }

  function retryVoiceConnection() {
    if (!voiceRetryAvailable.value || !signalingReady()) return;
    for (const [peerId, voicePair] of [...failedVoicePeers]) {
      failedVoicePeers.delete(peerId);
      if (voicePairId(peerId) !== voicePair) continue;
      const previous = peers.get(peerId);
      const peer = previous || createPeer(peerId);
      if (!peer) continue;
      if (peer.initiator) {
        if (previous) requestPeerRebuild(peer);
      } else {
        clearPeerRecoveryTimer(peer);
        peer.recoveryAttempts = 2;
        peer.retryId = createRequestId();
        sendPeerSignal(peer, { retryId: peer.retryId });
        handlePeerState(peer);
      }
    }
  }

  async function recoverPeer(peer) {
    if (!currentPeer(peer) || !signalingReady() || (peerConnected(peer) && !peer.rebuildRequested)) return;
    const rebuild = peer.rebuildRequested || peer.recoveryAttempts > 0 || peer.connection.connectionState === "closed"
      || typeof peer.connection.restartIce !== "function" || (!peer.initiator && !peer.connection.remoteDescription);
    if (rebuild && !peer.initiator) {
      peer.recoveryAttempts = 2;
      sendPeerSignal(peer, { rebuild: true });
      handlePeerState(peer);
      return;
    }

    peer.recovering = true;
    try {
      await refreshPeerIceServers(peer);
      if (!currentPeer(peer) || !signalingReady() || (peerConnected(peer) && !peer.rebuildRequested)) return;
      const replace = rebuild || peer.rebuildRequested;
      peer.recoveryAttempts = replace ? 2 : 1;
      peer.rebuildRequested = false;
      if (replace) {
        const generation = createRequestId();
        const replacement = createPeer(peer.id, generation);
        if (replacement) sendPeerSignal(replacement, { reset: true, previousGeneration: peer.generation, retryId: peer.remoteRetryId });
      } else {
        peer.iceRestartOffer = true;
        peer.connection.restartIce();
      }
    } catch (error) {
      peer.recoveryAttempts = rebuild || peer.rebuildRequested || peer.recoveryAttempts === 2 ? 2 : 1;
      peer.rebuildRequested = false;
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
      if (!peer.connection.localDescription && (cloudflareTurn || iceCredentialsExpireSoon())) {
        await refreshPeerIceServers(peer);
      }
      if (!currentPeer(peer)) return;
      await peer.connection.setLocalDescription();
      sendPeerDescription(peer, peer.iceRestartOffer);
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
    for (const [peerId, voicePair] of failedVoicePeers) {
      if (voicePairId(peerId) !== voicePair) closePeer(peerId);
    }
    if (!voiceJoined.value || !signalingReady()) return;
    for (const member of members.values()) createPeer(member.id);
  }

  function createPeer(peerId, generation = "") {
    const previous = peers.get(peerId);
    if (previous && (!generation || generation === previous.generation)) return previous;
    const voicePair = voicePairId(peerId);
    if (!voicePair || !signalingReady()) return null;
    if (!generation && failedVoicePeers.get(peerId) === voicePair) return null;
    const iceLogLabel = `[语音 ICE #${++voiceConnectionCount}]`;
    const servers = availableIceServers();
    let connection;
    try {
      connection = new RTCPeerConnection({
        iceServers: servers,
        bundlePolicy: "max-bundle",
        rtcpMuxPolicy: "require",
      });
    } catch {
      try { connection = new RTCPeerConnection({ iceServers: servers }); }
      catch (error) {
        console.warn(iceLogLabel, "创建语音连接失败", error.name);
        markVoicePeerFailed(peerId, voicePair);
        return null;
      }
    }
    if (previous) closePeer(peerId);
    const initiator = String(clientId.value) < String(peerId);
    const peer = {
      id: peerId,
      connection,
      iceServerList: servers,
      iceServersExpiresAt: servers === iceServers ? iceServersExpiresAt : 0,
      remoteIceServersExpiresAt: 0,
      nextTurnRestartAt: 0,
      iceLogLabel,
      lastIceLog: "",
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
      retryId: "",
      remoteRetryId: previous?.remoteRetryId || "",
      recoveryAttempts: generation ? 2 : 0,
      recoveryTimer: null,
      recovering: false,
    };
    peers.set(peerId, peer);
    console.info(iceLogLabel, "开始检查直连和中继路径");
    const iceServerErrors = new Set();
    connection.addEventListener("icecandidateerror", (event) => {
      if (!currentPeer(peer)) return;
      const service = /^(stuns?|turns?):/i.exec(event.url || "")?.[1] || "ICE";
      const key = `${service}:${event.errorCode}`;
      if (iceServerErrors.has(key)) return;
      iceServerErrors.add(key);
      const message = event.errorCode === 701 ? "尝试访问 ICE 服务地址时未成功，其他候选路径仍可使用" : "候选收集错误";
      console.warn(iceLogLabel, message, { service, code: event.errorCode });
    });
    connection.addEventListener("icegatheringstatechange", () => {
      if (connection.iceGatheringState === "gathering") iceServerErrors.clear();
      if (connection.iceGatheringState === "complete") samplePeerNetwork(peer, true);
    });

    connection.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) sendPeerSignal(peer, { candidate });
    });
    connection.addEventListener("negotiationneeded", () => sendLocalDescription(peer));
    connection.addEventListener("track", (event) => {
      if (currentPeer(peer)) attachRemoteVoice(peerId, event.streams[0] || new MediaStream([event.track]));
    });
    const syncPeerStats = () => {
      if (peerConnected(peer)) configureVoiceSenders(peer);
      samplePeerNetwork(peer, true).then(() => {
        if (!currentPeer(peer)) return;
        refreshLocalNetwork();
        publishMemberStatus();
      });
    };
    connection.addEventListener("connectionstatechange", () => {
      handlePeerState(peer);
      if (peerConnected(peer)) syncPeerStats();
    });
    connection.addEventListener("iceconnectionstatechange", () => {
      handlePeerState(peer);
      syncPeerStats();
    });

    addLocalVoiceTracks(peer);
    handlePeerState(peer);
    return peer;
  }

  function closePeer(peerId) {
    voicePeerNetworks.delete(peerId);
    voiceRouteDiagnostics.delete(peerId);
    const failed = failedVoicePeers.delete(peerId);
    speakingPeers.delete(peerId);
    speakingSince.delete(peerId);
    const peer = peers.get(peerId);
    if (!peer && !failed) return;
    if (peer) {
      peers.delete(peerId);
      clearPeerRecoveryTimer(peer);
      peer.connection.close();
      removeRemoteVoice(peerId);
    }
    refreshLocalNetwork();
    publishMemberStatus();
  }

  function handleSignal({ from, data }) {
    if (!data?.voicePair || data.voicePair !== voicePairId(from)) return;
    const peer = createPeer(from);
    if (!peer) return;
    if (!data.reset && peer.initiator && typeof data.retryId === "string" && data.retryId && data.retryId.length <= 64) {
      if (data.retryId !== peer.remoteRetryId) {
        peer.remoteRetryId = data.retryId;
        requestPeerRebuild(peer);
      }
      return;
    }
    const generation = data.generation || "";
    if (generation !== peer.generation) {
      const matchesRetry = peer.retryId && peer.retryId === data.retryId;
      const matchesPrevious = data.previousGeneration === undefined || data.previousGeneration === peer.generation;
      if (!data.reset || peer.initiator || !generation || (!matchesRetry && !matchesPrevious)) return;
      createPeer(from, generation);
      return;
    }
    if (data.rebuild && peer.initiator && peer.recoveryAttempts < 2) {
      peer.rebuildRequested = true;
      schedulePeerRecovery(peer);
      return;
    }
    peer.incomingSignals = peer.incomingSignals.then(() => applyPeerSignal(peer, data));
  }

  async function applyPeerSignal(peer, data) {
    if (!currentPeer(peer)) return;
    const { description, candidate, restart } = data;
    try {
      if (description) {
        if (description.type === "offer" && (restart || (!peer.connection.remoteDescription && (cloudflareTurn || iceCredentialsExpireSoon())))) {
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
        if (cloudflareTurn) peer.remoteIceServersExpiresAt = readIceServerExpiry(data);
        peer.settingRemoteAnswer = false;
        await Promise.allSettled(peer.pendingCandidates.splice(0).map((pending) => peer.connection.addIceCandidate(pending)));
        if (description.type === "offer") {
          await peer.connection.setLocalDescription();
          sendPeerDescription(peer);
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

  function stopVoiceMeter() {
    clearInterval(voiceMeterTimer);
    voiceMeterTimer = null;
    localVoiceLevel.value = 0;
    speakingPeers.clear();
    speakingSince.clear();
  }

  function startVoiceMeter(pipeline) {
    stopVoiceMeter();
    const buffer = pipeline?.analyser ? new Uint8Array(pipeline.analyser.fftSize) : null;
    voiceMeterTimer = setInterval(() => {
      if (pipeline !== voicePipeline) {
        stopVoiceMeter();
        return;
      }
      const now = performance.now();
      sampleRemoteSpeaking(now);
      let level = 0;
      if (buffer && !voiceMuted.value && microphoneGain.value > 0) {
        pipeline.analyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const normalized = (buffer[i] - 128) / 128;
          sum += normalized * normalized;
        }
        level = Math.min(100, Math.round(Math.sqrt(sum / buffer.length) * 280));
      }
      localVoiceLevel.value = level;
      if (clientId.value) updateSpeaking(clientId.value, level >= 8, now);
    }, VOICE_METER_INTERVAL_MS);
  }

  function destroyVoicePipeline(pipeline) {
    if (!pipeline) return;
    pipeline.source?.disconnect();
    pipeline.suppressor?.disconnect();
    pipeline.suppressor?.destroy();
    pipeline.gain?.disconnect();
    pipeline.analyser?.disconnect();
    pipeline.stream?.getTracks().forEach((track) => track.stop());
    pipeline.context.close().catch(() => {});
  }

  function createVoicePipeline(stream) {
    const context = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    const pipeline = { context, source: null, gain: null, analyser: null, stream: null, suppressor: null, workletLoaded: false };
    try {
      pipeline.source = context.createMediaStreamSource(stream);
      pipeline.gain = context.createGain();
      const destination = context.createMediaStreamDestination();
      pipeline.stream = destination.stream;
      pipeline.source.connect(pipeline.gain);
      pipeline.gain.connect(destination);
      if (typeof context.createAnalyser === "function") {
        pipeline.analyser = context.createAnalyser();
        pipeline.analyser.fftSize = 256;
        pipeline.analyser.smoothingTimeConstant = 0.65;
        pipeline.gain.connect(pipeline.analyser);
      }
      pipeline.gain.gain.value = microphoneGain.value / 100;
      return pipeline;
    } catch (error) {
      destroyVoicePipeline(pipeline);
      throw error;
    }
  }

  function bypassVoiceNoiseSuppression(pipeline) {
    const suppressor = pipeline.suppressor;
    pipeline.source.connect(pipeline.gain);
    pipeline.source.disconnect(suppressor);
    suppressor.disconnect();
    suppressor.destroy();
    pipeline.suppressor = null;
  }

  function reportVoiceNoiseSuppressionUnavailable() {
    noiseSuppressionEnabled.value = false;
    localStorage.setItem("watch-noise-suppression", "false");
    showToast("RNNoise 不可用，麦克风降噪已关闭");
  }

  async function setVoiceNoiseSuppression(pipeline, enabled) {
    if (enabled === Boolean(pipeline.suppressor)) return;
    voiceProcessing.value = true;
    try {
      if (!enabled) {
        bypassVoiceNoiseSuppression(pipeline);
        return;
      }

      const resources = await loadRnnoiseResources();
      if (pipeline !== voicePipeline) return;
      if (!pipeline.workletLoaded) {
        await pipeline.context.audioWorklet.addModule(resources.workletUrl);
        if (pipeline !== voicePipeline) return;
        pipeline.workletLoaded = true;
      }
      const suppressor = new resources.RnnoiseWorkletNode(pipeline.context, {
        maxChannels: 1,
        wasmBinary: resources.wasmBinary,
      });
      suppressor.addEventListener("processorerror", () => {
        if (pipeline !== voicePipeline || pipeline.suppressor !== suppressor) return;
        bypassVoiceNoiseSuppression(pipeline);
        reportVoiceNoiseSuppressionUnavailable();
      });
      let connected = false;
      try {
        suppressor.connect(pipeline.gain);
        pipeline.source.connect(suppressor);
        connected = true;
        pipeline.source.disconnect(pipeline.gain);
      } catch (error) {
        if (connected) pipeline.source.disconnect(suppressor);
        suppressor.disconnect();
        suppressor.destroy();
        throw error;
      }
      pipeline.suppressor = suppressor;
    } finally {
      if (pipeline === voicePipeline) voiceProcessing.value = false;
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

  function stopVoiceCapture() {
    stopVoiceMeter();
    voiceCaptureRequest = null;
    voiceStarting.value = false;
    voiceProcessing.value = false;
    const pipeline = voicePipeline;
    voicePipeline = null;
    localVoiceStream = null;
    destroyVoicePipeline(pipeline);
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
      await configureRawVoiceTrack();
      if (voiceCaptureRequest !== request) return;
      const pipeline = createVoicePipeline(stream);
      voicePipeline = pipeline;
      localVoiceStream = pipeline.stream;
      await pipeline.context.resume();
      if (voiceCaptureRequest !== request) return;
      try {
        await setVoiceNoiseSuppression(pipeline, noiseSuppressionEnabled.value);
      } catch {
        if (voiceCaptureRequest !== request) return;
        reportVoiceNoiseSuppressionUnavailable();
      }
      if (voiceCaptureRequest !== request) return;
      voiceJoined.value = true;
      voiceMuted.value = false;
      startVoiceMeter(pipeline);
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
    speakingPeers.clear();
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
    const enabled = event.target.checked;
    noiseSuppressionEnabled.value = enabled;
    localStorage.setItem("watch-noise-suppression", String(enabled));
    const pipeline = voicePipeline;
    if (!voiceJoined.value || !pipeline) return;

    try {
      await setVoiceNoiseSuppression(pipeline, enabled);
      if (pipeline === voicePipeline) showToast(enabled ? "麦克风降噪已开启" : "麦克风降噪已关闭");
    } catch {
      if (pipeline !== voicePipeline) return;
      noiseSuppressionEnabled.value = previous;
      localStorage.setItem("watch-noise-suppression", String(previous));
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
    speakingPeers.clear();
    peerVoiceVolumes.clear();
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
    if (message.type === "turn-settings") {
      if (signalingReady()) applyTurnSettings(message, true);
      return;
    }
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
      applyTurnSettings(message, resumed);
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
      prioritizeMediaLines(message.lines).then(lines => {
        if (version !== lineRequestVersion || url !== mediaUrl.value || message.roomId !== roomId.value || disposed) return;
        availableLines.value = lines; linesLoading.value = false;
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

  async function resumeRemoteAudio() {
    if (!voiceJoined.value || retryingAudioPlayback.value) return;
    retryingAudioPlayback.value = true;
    try {
      await Promise.all([...blockedAudios].map((peerId) => playRemoteAudio(peerId, remoteAudios.get(peerId))));
    } finally {
      retryingAudioPlayback.value = false;
    }
  }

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
    getVoiceNetwork,
    networkLabel,
    voiceRouteDiagnostics,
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
    voiceConnectionSummary,
    localVoiceLevel,
    speakingPeers,
    getPeerVoiceVolume,
    setPeerVoiceVolume,
    audioPlaybackBlocked,
    retryingAudioPlayback,
    resumeRemoteAudio,
    voiceMuted,
    voiceProcessing,
    voiceRetryAvailable,
    retryVoiceConnection,
    voiceStarting,
    voiceStatus,
    volume,
    waitingForPeers,
    changeVolume,
  };
}
