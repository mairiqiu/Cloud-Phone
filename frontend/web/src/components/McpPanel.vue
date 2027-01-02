<script setup>
import { computed, onMounted, ref } from "vue";
import { requestJson } from "../utils/api.js";

const props = defineProps({ devices: { type: Array, default: () => [] } });
const state = ref({ enabled: false, keys: [], audit: [], controlAvailable: false });
const loaded = ref(false), busy = ref(false), error = ref(""), notice = ref("");
const name = ref(""), selected = ref([]), control = ref(false), fresh = ref("");
const endpoint = computed(() => window.location.origin + "/api/mcp");
const config = computed(() => JSON.stringify({ mcpServers: { "cloud-phone": {
  type: "http", url: endpoint.value, headers: { Authorization: "Bearer " + (fresh.value || "<MCP_KEY>") },
} } }, null, 2));
const android = computed(() => props.devices.filter(device => device.platform === "android"));

async function refresh() {
  state.value = await requestJson("/api/mcp-admin");
  loaded.value = true;
}
async function perform(fn) {
  if (busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { await fn(); } catch (err) { error.value = err.message || "操作失败"; }
  finally { busy.value = false; }
}
async function changeEnabled() {
  const enabled = !state.value.enabled;
  if (enabled && !window.confirm("启用远程 MCP？只有有效密钥能用。请确保 HTTPS 与访问控制已配置。")) return;
  await perform(async () => {
    await requestJson("/api/mcp-admin/settings", { method: "POST", body: { enabled } });
    await refresh();
  });
}
async function create() {
  await perform(async () => {
    const result = await requestJson("/api/mcp-admin/keys", { method: "POST", body: { label: name.value, devices: selected.value, control: control.value } });
    fresh.value = result.token;
    name.value = ""; selected.value = []; control.value = false;
    await refresh();
  });
}
async function rotate(id) {
  if (!window.confirm("轮换后旧密钥立即失效，确定继续？")) return;
  await perform(async () => {
    const result = await requestJson("/api/mcp-admin/keys/" + id + "/rotate", { method: "POST", body: { confirm: true } });
    fresh.value = result.token;
    await refresh();
  });
}
async function revoke(id) {
  if (!window.confirm("撤销此密钥？")) return;
  await perform(async () => {
    await requestJson("/api/mcp-admin/keys/" + id, { method: "DELETE" });
    fresh.value = "";
    await refresh();
  });
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); notice.value = "已复制"; }
  catch { error.value = "无法访问剪贴板，请手动复制文本。"; }
}
onMounted(() => perform(refresh));
</script>

<template>
  <section class="mcp-panel">
    <header><h1>远程 MCP</h1><p>让受信任的外部 Agent 通过 HTTPS 查看或控制已授权的安卓设备。</p></header>
    <p v-if="error" role="alert" class="mcp-error">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <button v-if="!loaded" :disabled="busy" @click="perform(refresh)">加载 / 重试</button>
    <template v-else>
      <article>
        <h2>服务状态：{{ state.enabled ? '已启用' : '已关闭' }}</h2>
        <button :class="state.enabled ? 'mcp-danger-button' : 'mcp-primary-button'" :disabled="busy" @click="changeEnabled">{{ state.enabled ? '停用服务' : '启用服务' }}</button>
        <p>端点（Streamable HTTP）</p>
        <code>{{ endpoint }}</code> <button @click="copy(endpoint)">复制 URL</button>
        <p>认证：Authorization: Bearer &lt;MCP_KEY&gt;。不要把密钥放在 URL 中。外网访问需 HTTPS。</p>
      </article>
      <article>
        <h2>新建密钥</h2>
        <form @submit.prevent="create">
          <label>名称 <input v-model="name" required maxlength="48" placeholder="例如：公司的 Agent" /></label>
          <fieldset><legend>允许的安卓设备（序列号精确匹配）</legend>
            <label v-for="device in android" :key="device.serial" class="mcp-device">
              <input v-model="selected" type="checkbox" :value="device.serial" /> {{ device.displayName || device.serial }} ({{ device.serial }})
            </label>
            <p v-if="!android.length">暂无安卓设备；请先连接设备。</p>
          </fieldset>
          <label><input v-model="control" type="checkbox" :disabled="!state.controlAvailable" /> 允许触控操作（默认只读截图）</label>
          <p v-if="!state.controlAvailable">允许控制前，管理员需配置 CLOUD_PHONE_CONTROL_ENFORCE=1（严格控制租约）。</p>
          <button class="mcp-primary-button" :disabled="busy || !name.trim() || !selected.length">生成密钥</button>
        </form>
      </article>
      <article v-if="fresh">
        <h2>请保存新密钥（只显示一次）</h2>
        <code class="mcp-secret">{{ fresh }}</code>
        <div><button @click="copy(fresh)">复制密钥</button> <button @click="copy(config)">复制客户端 JSON</button> <button @click="fresh = ''">隐藏</button></div>
        <p>密钥等同于其授权设备的访问凭据，请存放在客户端密钥存储。</p>
      </article>
      <article>
        <h2>密钥管理</h2>
        <p v-if="!state.keys.length">尚未创建密钥。</p>
        <div v-for="item in state.keys" :key="item.id" class="mcp-key">
          <strong>{{ item.label }}</strong> · {{ item.control ? '允许控制' : '只读' }}
          <p>{{ item.devices.join(', ') }}</p>
          <small>最后使用：{{ item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString() : '尚未使用' }}</small>
          <div><button :disabled="busy" @click="rotate(item.id)">轮换密钥</button> <button class="mcp-danger-button" :disabled="busy" @click="revoke(item.id)">撤销</button></div>
        </div>
        <button @click="copy(config)">复制客户端配置模板</button>
      </article>
      <article>
        <h2>近期审计</h2><button :disabled="busy" @click="perform(refresh)">刷新</button>
        <p v-if="!state.audit.length">暂无记录</p>
        <div v-for="(entry, index) in state.audit" :key="index" class="mcp-key">
          {{ new Date(entry.time).toLocaleString() }} · {{ entry.action }} · {{ entry.outcome }} · {{ entry.serial || '—' }} · {{ state.keys.find(k => k.id === entry.keyId)?.label || entry.keyId }}
        </div>
      </article>
    </template>
  </section>
</template>

<style scoped>
.mcp-panel { display: grid; gap: 16px; padding: 20px; overflow: auto; max-width: 100%; }
.mcp-panel article { border: 1px solid var(--line); border-radius: 10px; padding: 16px; background: var(--bg-elevated); }
.mcp-panel h1,.mcp-panel h2 { margin-block: 0 10px; }
.mcp-panel button { padding: 7px 12px; margin: 4px; cursor: pointer; border: 1px solid var(--line); background: var(--bg-muted); color: var(--text); }
.mcp-panel button:hover:not(:disabled) { border-color: var(--line-strong); color: var(--accent-soft); }
.mcp-panel .mcp-primary-button { background: var(--primary); border-color: var(--primary); color: var(--primary-text); }
.mcp-panel .mcp-primary-button:hover:not(:disabled) { background: var(--primary-strong); color: var(--primary-text); }
.mcp-panel .mcp-danger-button { color: var(--danger-text); border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); }
.mcp-panel .mcp-danger-button:hover:not(:disabled) { color: var(--danger-text); background: color-mix(in srgb, var(--danger) 12%, var(--bg)); }
.mcp-panel button:disabled { cursor: not-allowed; opacity: .6; }
.mcp-panel form { display: grid; gap: 12px; }
.mcp-panel input:not([type=checkbox]) { padding: 6px; width: min(100%, 300px); border: 1px solid var(--line); background: var(--bg-input); color: var(--text); }
.mcp-panel fieldset { border-color: var(--line); }
.mcp-panel input[type=checkbox] { accent-color: var(--accent); }
.mcp-panel [role="status"] { color: var(--success-text); }
.mcp-panel code,.mcp-key { overflow-wrap: anywhere; }
.mcp-device { display: block; margin: 6px; }
.mcp-key { border-bottom: 1px solid var(--line); padding: 10px 0; }
.mcp-error { color: var(--danger-text); }
</style>
