<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { Save } from "lucide-vue-next";
import { requestJson } from "./api.js";

const props = defineProps({ token: String });
const emit = defineEmits(["changed"]);
const endpoint = "/api/admin/oss-settings";
const controller = new AbortController();
const draft = ref(null);
let savedDraft = null;
const accessKeyId = ref("");
const accessKeySecret = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const saved = ref(false);
const unsaved = computed(() => draft.value && (Boolean(accessKeyId.value || accessKeySecret.value)
  || Object.keys(savedDraft).some((field) => draft.value[field] !== savedDraft[field])));

function updateDraft(settings) {
  savedDraft = {
    enabled: settings.enabled,
    region: settings.region,
    bucket: settings.bucket,
    publicUrl: settings.publicUrl,
    hasAccessKeyId: settings.hasAccessKeyId,
    hasAccessKeySecret: settings.hasAccessKeySecret,
  };
  draft.value = { ...savedDraft };
}

function changed() { saved.value = false; error.value = ""; }

async function load() {
  if (loading.value) return;
  changed();
  loading.value = true;
  try {
    const result = await requestJson(endpoint, props.token, { signal: controller.signal });
    updateDraft(result.settings);
  } catch (cause) { if (!controller.signal.aborted) error.value = cause.message; }
  finally { loading.value = false; }
}

async function save() {
  if (!unsaved.value || loading.value || saving.value) return;
  changed();
  const { enabled, region, bucket, publicUrl } = draft.value;
  if (publicUrl && !/^https:\/\//i.test(publicUrl)) {
    error.value = "公开播放地址必须使用 HTTPS";
    return;
  }

  saving.value = true;
  const payload = { provider: "aliyun", enabled, region, bucket, publicUrl };
  if (accessKeyId.value) payload.accessKeyId = accessKeyId.value;
  if (accessKeySecret.value) payload.accessKeySecret = accessKeySecret.value;
  try {
    const result = await requestJson(endpoint, props.token, { method: "PUT", body: JSON.stringify(payload), signal: controller.signal });
    updateDraft(result.settings);
    accessKeyId.value = "";
    accessKeySecret.value = "";
    saved.value = true;
    emit("changed", { enabled: draft.value.enabled, region: draft.value.region, bucket: draft.value.bucket, publicUrl: draft.value.publicUrl });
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
        <h2>阿里云 OSS 设置</h2>
        <p class="admin-muted">启用后，可在资源库上传视频或选择 Bucket 中的文件。</p>
      </div>
    </div>
    <p v-if="loading" class="notice" role="status">正在加载 OSS 设置…</p>
    <template v-else-if="!draft">
      <p v-if="error" class="admin-error" role="alert">{{ error }}</p>
      <button class="secondary-button" type="button" @click="load">重新加载</button>
    </template>
    <form v-else class="admin-form" autocomplete="off" @submit.prevent="save" @input="changed">
      <label class="admin-checkbox"><input v-model="draft.enabled" type="checkbox" :disabled="saving" /><span>启用阿里云 OSS</span></label>
      <label>
        <span>地域（Region）</span>
        <input v-model.trim="draft.region" placeholder="oss-cn-hangzhou" :required="draft.enabled" :disabled="saving" />
      </label>
      <label>
        <span>存储空间（Bucket）</span>
        <input v-model.trim="draft.bucket" placeholder="my-video-bucket" :required="draft.enabled" :disabled="saving" />
      </label>
      <label>
        <span>公开播放地址</span>
        <input v-model.trim="draft.publicUrl" type="url" placeholder="https://media.example.com" :required="draft.enabled" :disabled="saving" />
        <small class="admin-muted">填写可公开播放视频的 OSS 或 CDN HTTPS 地址。</small>
      </label>
      <label>
        <span>AccessKey ID</span>
        <input v-model.trim="accessKeyId" type="password" autocomplete="new-password" :required="draft.enabled && !draft.hasAccessKeyId" :disabled="saving" />
        <small v-if="draft.hasAccessKeyId" class="admin-muted">已配置，留空保留现有 AccessKey ID。</small>
      </label>
      <label>
        <span>AccessKey Secret</span>
        <input v-model.trim="accessKeySecret" type="password" autocomplete="new-password" :required="draft.enabled && !draft.hasAccessKeySecret" :disabled="saving" />
        <small v-if="draft.hasAccessKeySecret" class="admin-muted">已配置，留空保留现有 AccessKey Secret。</small>
      </label>
      <p v-if="error" class="admin-error" role="alert">{{ error }}</p>
      <p v-if="saved" class="notice" role="status">OSS 设置已保存</p>
      <p v-else-if="unsaved && !saving" class="admin-muted">有尚未保存的更改。</p>
      <div class="admin-actions">
        <button class="primary-button icon-text" type="submit" :disabled="saving || !unsaved"><Save :size="15" />{{ saving ? '保存中…' : '保存 OSS 设置' }}</button>
      </div>
    </form>
  </section>
</template>
