<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { Save } from "lucide-vue-next";
import { requestJson } from "./api.js";

const props = defineProps({ token: String });
const endpoint = "/api/admin/turn-settings";
const controller = new AbortController();
const draft = ref(null);
const turnSharedSecret = ref("");
const cloudflareTurnApiToken = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const saved = ref(false);
const hasTurnUrls = computed(() => readUrls(draft.value?.turnUrls || "").length > 0);

function readUrls(value) { return value.split(/[\n,]/).map((url) => url.trim()).filter(Boolean); }

function updateDraft(settings) {
  draft.value = {
    turnProvider: settings.turnProvider,
    stunUrls: settings.stunUrls.join("\n"),
    turnUrls: settings.turnUrls.join("\n"),
    turnCredentialTtlSeconds: settings.turnCredentialTtlSeconds,
    cloudflareTurnKeyId: settings.cloudflareTurnKeyId,
    hasCloudflareTurnApiToken: settings.hasCloudflareTurnApiToken,
    hasTurnSharedSecret: settings.hasTurnSharedSecret,
  };
}

function changed() { saved.value = false; error.value = ""; }

function changeProvider() {
  turnSharedSecret.value = "";
  cloudflareTurnApiToken.value = "";
  changed();
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  changed();
  try {
    const result = await requestJson(endpoint, props.token, { signal: controller.signal });
    updateDraft(result.settings);
  } catch (cause) { if (!controller.signal.aborted) error.value = cause.message; }
  finally { loading.value = false; }
}

async function save() {
  if (!draft.value || loading.value || saving.value) return;
  changed();
  saving.value = true;
  const { turnProvider, turnCredentialTtlSeconds, cloudflareTurnKeyId, stunUrls, turnUrls } = draft.value;
  const payload = { turnProvider, turnCredentialTtlSeconds };
  if (turnProvider === "cloudflare") {
    payload.cloudflareTurnKeyId = cloudflareTurnKeyId.trim();
    if (cloudflareTurnApiToken.value.trim()) payload.cloudflareTurnApiToken = cloudflareTurnApiToken.value.trim();
  } else {
    payload.stunUrls = readUrls(stunUrls);
    payload.turnUrls = readUrls(turnUrls);
    if (turnSharedSecret.value.trim()) payload.turnSharedSecret = turnSharedSecret.value.trim();
  }
  try {
    const result = await requestJson(endpoint, props.token, { method: "PUT", body: JSON.stringify(payload), signal: controller.signal });
    updateDraft(result.settings);
    turnSharedSecret.value = "";
    cloudflareTurnApiToken.value = "";
    saved.value = true;
  } catch (cause) { if (!controller.signal.aborted) error.value = cause.message; }
  finally { saving.value = false; }
}

onMounted(load);
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <section class="admin-card site-settings">
    <div class="admin-heading">
      <div>
        <h2>语音中继设置</h2>
        <p class="admin-muted">保存后用于新通话。正在通话的房间会在语音人数少于两人后采用新设置。</p>
      </div>
    </div>
    <p v-if="loading" class="notice" role="status">正在加载语音中继设置…</p>
    <template v-else-if="!draft">
      <p v-if="error" class="admin-error" role="alert">{{ error }}</p>
      <button class="secondary-button" type="button" @click="load">重新加载</button>
    </template>
    <form v-else class="admin-form" autocomplete="off" @submit.prevent="save" @input="changed">
      <label>
        <span>中继服务</span>
        <select v-model="draft.turnProvider" :disabled="saving" @change="changeProvider">
          <option value="coturn">自托管 coturn</option>
          <option value="cloudflare">Cloudflare Realtime TURN</option>
        </select>
      </label>
      <template v-if="draft.turnProvider === 'cloudflare'">
        <label>
          <span>Cloudflare TURN 密钥 ID</span>
          <input v-model.trim="draft.cloudflareTurnKeyId" required :disabled="saving" />
        </label>
        <label>
          <span>Cloudflare TURN 密钥（Secret）</span>
          <input v-model="cloudflareTurnApiToken" type="password" autocomplete="new-password" :required="!draft.hasCloudflareTurnApiToken" :disabled="saving" />
          <small class="admin-muted">{{ draft.hasCloudflareTurnApiToken ? '已配置，留空保留现有密钥。' : '填写与 TURN 密钥 ID 配对的 Secret。' }}</small>
        </label>
      </template>
      <template v-else>
        <label>
          <span>STUN 地址</span>
          <textarea v-model="draft.stunUrls" rows="2" placeholder="stun:stun.example.com:3478" :disabled="saving"></textarea>
          <small class="admin-muted">多个地址可用换行或逗号分隔。</small>
        </label>
        <label>
          <span>TURN 地址</span>
          <textarea v-model="draft.turnUrls" rows="2" placeholder="turn:turn.example.com:3478?transport=udp" :disabled="saving"></textarea>
          <small class="admin-muted">多个地址可用换行或逗号分隔。留空时只尝试直连。</small>
        </label>
        <label>
          <span>coturn 共享密钥</span>
          <input v-model="turnSharedSecret" type="password" autocomplete="new-password" :required="hasTurnUrls && !draft.hasTurnSharedSecret" :disabled="saving" />
          <small class="admin-muted">密钥需与运行中的 coturn 一致。{{ draft.hasTurnSharedSecret ? '已配置，留空保留现有密钥。' : '' }}</small>
        </label>
      </template>
      <label>
        <span>临时凭证有效期（秒）</span>
        <input v-model.number="draft.turnCredentialTtlSeconds" type="number" min="300" max="86400" step="1" required :disabled="saving" />
      </label>
      <p v-if="error" class="admin-error" role="alert">{{ error }}</p>
      <p v-if="saved" class="notice" role="status">语音中继设置已保存</p>
      <div class="admin-actions">
        <button class="primary-button icon-text" type="submit" :disabled="saving"><Save :size="15" />{{ saving ? '保存中…' : '保存语音中继设置' }}</button>
      </div>
    </form>
  </section>
</template>
