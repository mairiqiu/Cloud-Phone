<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { getErrorMessage, requestJson } from "../utils/api.js";

const props = defineProps({ device: { type: Object, required: true } });
const emit = defineEmits(["close"]);
const { t } = useI18n();
const dialog = ref(null);
const status = ref(null);
const error = ref("");
const copyNotice = ref("");
const confirmed = ref(false);
const busy = ref(false);
const loading = ref(false);
let pollTimer, revision = 0;
let disposed = false;

const endpoint = computed(() => "/api/devices/" + encodeURIComponent(props.device.serial) + "/adb-relay");
const enabled = computed(() => status.value?.enabled === true);
const canEnable = computed(() => status.value !== null && !enabled.value && props.device.connected && confirmed.value);
const expiresLabel = computed(() => status.value?.expiresAt ? new Date(status.value.expiresAt).toLocaleString() : "—");
const origin = window.location.protocol === "https:" ? window.location.origin : "<HTTPS-origin>";
// Device serials derived from ADB are usually IP:port, USB serial or mDNS service name.
// An unexpected value should not be interpolated into a shell command.
const commandSerial = computed(() => /^[a-zA-Z0-9._:\-]+$/.test(props.device.serial) ? props.device.serial : "<device-serial>");
const command = computed(() => `cloud-phone-adb connect --url "${origin}" --device "${commandSerial.value}"`);
const localCommand = "adb -H 127.0.0.1 -P 15037 devices";

function validStatus(result) {
  if (result?.success !== true || result.deviceSerial !== props.device.serial || typeof result.enabled !== "boolean" ||
      !Number.isFinite(result.activeConnections) || !Number.isFinite(result.maxConnections) ||
      (result.enabled && !Number.isFinite(result.expiresAt))) {
    throw new Error(t("adbRelay.invalidResponse"));
  }
  return result;
}

async function refresh() {
  if (busy.value || loading.value || disposed) return;
  const id = ++revision;
  loading.value = true;
  try {
    const result = await requestJson(endpoint.value);
    if (id === revision && !disposed) {
      status.value = validStatus(result);
      error.value = "";
    }
  } catch (err) {
    if (id === revision && !disposed) {
      status.value = null;
      error.value = getErrorMessage(err, t("adbRelay.requestFailed"));
    }
  } finally {
    if (id === revision && !disposed) loading.value = false;
  }
}

async function change(enable) {
  if (busy.value || disposed || (enable && (!canEnable.value || loading.value))) return;
  const id = ++revision;
  loading.value = false;
  busy.value = true;
  error.value = "";
  try {
    const result = await requestJson(endpoint.value, { method: enable ? "POST" : "DELETE", body: {} });
    if (id === revision && !disposed) {
      status.value = validStatus(result);
      confirmed.value = false;
      copyNotice.value = "";
    }
  } catch (err) {
    if (id === revision && !disposed) {
      status.value = null;
      error.value = getErrorMessage(err, t("adbRelay.requestFailed"));
    }
  } finally {
    if (id === revision && !disposed) busy.value = false;
  }
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    copyNotice.value = t("adbRelay.copied");
  } catch {
    copyNotice.value = t("adbRelay.copyFailed");
  }
}

function close() {
  if (!busy.value) dialog.value?.close();
}
function cancel(event) {
  if (busy.value) event.preventDefault();
}
onMounted(() => {
  dialog.value.showModal();
  void refresh();
  pollTimer = window.setInterval(refresh, 5000);
});
onBeforeUnmount(() => {
  disposed = true;
  revision += 1;
  window.clearInterval(pollTimer);
});
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="adb-relay-dialog"
      :aria-label="t('adbRelay.title')"
      @click.self="close"
      @close="emit('close')"
      @cancel="cancel"
    >
      <div class="adb-relay-content">
        <header class="adb-relay-header">
          <div><h2>{{ t("adbRelay.title") }}</h2><p>{{ device.displayName }} · {{ device.serial }}</p></div>
          <button type="button" class="ghost-button" :disabled="busy" @click="close">{{ t("adbRelay.close") }}</button>
        </header>
        <p class="adb-relay-warning">{{ t("adbRelay.warning") }}</p>
        <dl class="adb-relay-status">
          <div><dt>{{ t("adbRelay.state") }}</dt><dd :class="{ 'adb-relay-on': enabled }">{{ status ? (enabled ? t("adbRelay.enabled") : t("adbRelay.disabled")) : (loading ? t("adbRelay.loading") : t("adbRelay.unknown")) }}</dd></div>
          <div><dt>{{ t("adbRelay.expires") }}</dt><dd>{{ enabled ? expiresLabel : "—" }}</dd></div>
          <div><dt>{{ t("adbRelay.connections") }}</dt><dd>{{ status ? status.activeConnections + " / " + status.maxConnections : "—" }}</dd></div>
        </dl>
        <p v-if="error" role="alert" class="adb-relay-error">{{ error }}</p>
        <p v-if="!device.connected">{{ t("adbRelay.offline") }}</p>
        <div v-if="!enabled && device.connected && status" class="adb-relay-consent">
          <label><input v-model="confirmed" type="checkbox" :disabled="busy" /> {{ t("adbRelay.consent") }}</label>
          <button type="button" class="primary-button" :disabled="busy || loading || !canEnable" @click="change(true)">{{ t("adbRelay.enable") }}</button>
        </div>
        <button v-if="enabled" type="button" class="ghost-button adb-relay-stop" :disabled="busy" @click="change(false)">{{ t("adbRelay.disable") }}</button>
        <button v-if="!status && !loading" type="button" class="ghost-button" :disabled="busy" @click="refresh">{{ t("common.retry") }}</button>
        <section v-if="enabled" class="adb-relay-commands">
          <h3>{{ t("adbRelay.cliTitle") }}</h3>
          <p>{{ t("adbRelay.cliHelp") }}</p>
          <p v-if="origin === '<HTTPS-origin>'">{{ t("adbRelay.httpsRequired") }}</p>
          <code>{{ command }}</code>
          <button type="button" class="ghost-button" @click="copy(command)">{{ t("adbRelay.copy") }}</button>
          <p>{{ t("adbRelay.nextTerminal") }}</p>
          <code>{{ localCommand }}</code>
          <button type="button" class="ghost-button" @click="copy(localCommand)">{{ t("adbRelay.copy") }}</button>
          <p v-if="copyNotice" role="status">{{ copyNotice }}</p>
        </section>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.adb-relay-dialog {
  color: var(--text); background: var(--bg-elevated); border: 1px solid var(--line);
  border-radius: var(--radius-lg); width: min(36rem, calc(100% - 1.5rem)); max-height: calc(100dvh - 1.5rem);
  padding: 0; overflow: auto; overscroll-behavior: contain;
}
.adb-relay-dialog::backdrop { background: rgba(0, 0, 0, .48); }
.adb-relay-content { padding: 1rem; display: grid; gap: 0.85rem; }
.adb-relay-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.7rem; }
.adb-relay-header h2 { font-size: 1.2rem; }
.adb-relay-header p, .adb-relay-content p { margin: 0; overflow-wrap: anywhere; }
.adb-relay-warning { padding: 0.75rem; background: var(--bg-muted); border: 1px solid var(--warning); border-radius: var(--radius-md); }
.adb-relay-status { display: grid; gap: .5rem; margin: 0; }
.adb-relay-status div { display: flex; justify-content: space-between; gap: .75rem; }
.adb-relay-status dt { color: var(--muted); }
.adb-relay-status dd { margin: 0; text-align: right; }
.adb-relay-on { color: var(--success-text); font-weight: 600; }
.adb-relay-error, .adb-relay-stop { color: var(--danger, #b91c1c); }
.adb-relay-consent, .adb-relay-commands { display: grid; gap: .6rem; }
.adb-relay-commands h3 { margin: 0; }
.adb-relay-commands code { padding: .65rem; border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--bg-muted); overflow-wrap: anywhere; user-select: all; }
.adb-relay-commands .ghost-button { justify-self: start; }
</style>
