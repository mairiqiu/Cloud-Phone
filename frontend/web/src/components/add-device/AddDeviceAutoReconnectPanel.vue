<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { NCheckbox, NSelect } from "naive-ui";
import { useI18n } from "vue-i18n";
import UiButton from "../ui/UiButton.vue";
import { getErrorMessage, requestJson } from "../../utils/api.js";

const props = defineProps({ devices: { type: Array, default: () => [] } });
const emit = defineEmits(["back"]);
const { locale } = useI18n();
const zh = computed(() => String(locale.value).toLowerCase().startsWith("zh"));
const words = computed(() => zh.value ? {
  title: "无线 ADB 自动重连", note: "设备先按 Android 无线调试方式完成配对并连接。登记后服务会自动尝试重连，原有配对授权和设备身份都必须有效。",
  device: "选择当前在线设备（IP:端口）", empty: "当前没有符合条件的无线设备，请先直接连接。",
  confirm: "我确认这台手机已经通过无线调试配对，并授权服务自动重连",
  scan: "找不到 mDNS 时，在该设备固定内网 IP 上进行限速高端口发现（可选，默认关闭）",
  enable: "启用 / 更新自动重连", saved: "已登记设备", none: "尚未登记设备", refresh: "刷新状态", back: "返回",
  online: "在线", waiting: "等待重连", paused: "已暂停", scanOn: "端口发现已启用", scanOff: "仅 mDNS / 已知端口",
  pause: "暂停", resume: "恢复", forget: "移除登记", success: "已更新自动重连设置。", failed: "自动重连操作失败。",
} : {
  title: "Wireless ADB auto-reconnect", note: "Pair and connect an Android device first. Auto-reconnect requires the existing pairing authorization and the same device identity.",
  device: "Select a connected device (IP:port)", empty: "No eligible wireless devices. Connect directly first.",
  confirm: "I have paired this phone using wireless debugging and authorize automatic reconnection",
  scan: "If mDNS is unavailable, allow rate-limited high-port discovery on this fixed private IP (optional, off by default)",
  enable: "Enable / update auto-reconnect", saved: "Registered devices", none: "No registered devices", refresh: "Refresh", back: "Back",
  online: "Online", waiting: "Waiting to reconnect", paused: "Paused", scanOn: "Port discovery enabled", scanOff: "mDNS / known port only",
  pause: "Pause", resume: "Resume", forget: "Forget registration", success: "Auto-reconnect updated.", failed: "Auto-reconnect operation failed.",
});

const selection = ref(null);
const confirmPaired = ref(false);
const allowScan = ref(false);
const records = ref([]);
const pending = ref(false);
const message = ref(null);
let timer;
let refreshing = false;
watch(selection, () => { confirmPaired.value = false; allowScan.value = false; });
watch(confirmPaired, (confirmed) => { if (!confirmed) allowScan.value = false; });
const options = computed(() => props.devices
  .filter((d) => d.connected && (d.platform ?? "android") === "android" && /^(\d{1,3}\.){3}\d{1,3}:\d+$/.test(d.serial) && !d.serial.endsWith(":5555"))
  .map((d) => ({ value: d.serial, label: `${d.displayName ?? d.model ?? "Android"} — ${d.serial}` })));

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const response = await requestJson("/api/devices/auto-reconnect", { method: "POST", body: { action: "status" } });
    records.value = response.result ?? [];
  } catch (error) {
    message.value = { ok: false, text: getErrorMessage(error, words.value.failed) };
  } finally { refreshing = false; }
}
async function execute(body) {
  if (pending.value) return;
  pending.value = true;
  message.value = null;
  try {
    await requestJson("/api/devices/auto-reconnect", { method: "POST", body });
    await refresh();
    message.value ??= { ok: true, text: words.value.success };
    confirmPaired.value = false;
    allowScan.value = false;
  } catch (error) {
    message.value = { ok: false, text: getErrorMessage(error, words.value.failed) };
  } finally {
    pending.value = false;
  }
}
function enroll() {
  if (!confirmPaired.value || !selection.value || !options.value.some((o) => o.value === selection.value)) return;
  const [host, port] = selection.value.split(":");
  void execute({ action: "enable", host, port: Number(port), confirmPaired: true, allowScan: allowScan.value });
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => { if (!pending.value) void refresh(); }, 5000);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <div class="reconnect-panel">
    <div class="add-device-modal__pair-hint">
      <h3>{{ words.title }}</h3>
      <p class="add-device-modal__direct-note">{{ words.note }}</p>
    </div>
    <label class="reconnect-form">
      <span>{{ words.device }}</span>
      <NSelect v-model:value="selection" :options="options" :placeholder="words.device" :disabled="pending" />
    </label>
    <p v-if="!options.length" class="add-device-modal__direct-note">{{ words.empty }}</p>
    <NCheckbox v-model:checked="confirmPaired" :disabled="pending || !selection">{{ words.confirm }}</NCheckbox>
    <NCheckbox v-model:checked="allowScan" :disabled="pending || !confirmPaired">{{ words.scan }}</NCheckbox>
    <UiButton :disabled="pending || !selection || !confirmPaired" :loading="pending" @click="enroll">
      {{ words.enable }}
    </UiButton>
    <h3>{{ words.saved }}</h3>
    <p v-if="!records.length" class="add-device-modal__direct-note">{{ words.none }}</p>
    <div v-for="record in records" :key="record.host" class="reconnect-record">
      <strong>{{ record.host }}:{{ record.port }}</strong>
      <span>{{ !record.enabled ? words.paused : record.runtime?.online ? words.online : words.waiting }} · {{ record.allowScan ? words.scanOn : words.scanOff }}</span>
      <div class="reconnect-actions">
        <UiButton size="small" variant="secondary" :disabled="pending"
          @click="execute({ action: record.enabled ? 'pause' : 'resume', host: record.host })">
          {{ record.enabled ? words.pause : words.resume }}
        </UiButton>
        <UiButton size="small" variant="ghost" :disabled="pending" @click="execute({ action: 'forget', host: record.host })">
          {{ words.forget }}
        </UiButton>
      </div>
    </div>
    <div v-if="message" class="add-device-modal__pair-result" aria-live="polite">
      <p :class="message.ok ? 'result-ok' : 'result-fail'">{{ message.text }}</p>
    </div>
    <div class="add-device-modal__pair-actions">
      <UiButton variant="ghost" @click="emit('back')">{{ words.back }}</UiButton>
      <UiButton variant="secondary" :disabled="pending" @click="refresh">{{ words.refresh }}</UiButton>
    </div>
  </div>
</template>

<style scoped>
.reconnect-panel, .reconnect-form, .reconnect-record { display: grid; gap: .6rem; }
.reconnect-panel h3 { margin: .25rem 0 0; font-size: 1rem; }
.reconnect-record { border: 1px solid var(--line); border-radius: var(--radius-sm); padding: .75rem; }
.reconnect-record span { color: var(--muted); font-size: .85rem; }
.reconnect-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
</style>
