import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { parse, compileScript } from "@vue/compiler-sfc";
import { createRenderer, defineComponent, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import messages from "../src/i18n/messages/zh-CN/common.js";

const WEB = fileURLToPath(new URL("../", import.meta.url));
const SERIAL = "192.168.10.206:45843";
const ENDPOINT = "/api/devices/" + encodeURIComponent(SERIAL) + "/adb-relay";
function element(tag) {
  return { tag, addEventListener() {}, removeEventListener() {}, props: {}, children: [], parent: null, open: false, showModal() { this.open = true; }, close() { this.open = false; this.props.onClose?.(); } };
}
function find(n, predicate) { return predicate(n) ? n : n.children.map(c => find(c,predicate)).find(Boolean); }
function str(n) { return (n.text || "") + n.children.map(str).join(""); }
async function settle() { await new Promise(resolve => setImmediate(resolve)); await nextTick(); }

test("device relay dialog uses authenticated per-device operations and requires consent", async () => {
  const temp = await mkdtemp(join(WEB, ".relay-ui-test-"));
  const calls = [], copied = [];
  let enabled = false, broken = false;
  const timers = new Map();
  let timerId = 0;
  globalThis.window = {
    location: { protocol: "https:", origin: "https://phone.example.test" },
    setInterval(fn) { timers.set(++timerId, fn); return timerId; },
    clearInterval(id) { timers.delete(id); },
  };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async value => copied.push(value) } } });
  globalThis.__relayTestRequest = async (path, options) => {
    calls.push({ path, method: options?.method ?? "GET", body: options?.body });
    if (broken) return { success: true, deviceSerial: "different-device", enabled: true, expiresAt: Date.now() + 60000, activeConnections: 1, maxConnections: 8 };
    if (options?.method === "POST") enabled = true;
    if (options?.method === "DELETE") enabled = false;
    return { success: true, deviceSerial: SERIAL, enabled, expiresAt: enabled ? Date.now() + 1800000 : null, activeConnections: enabled ? 1 : 0, maxConnections: 8 };
  };
  let app;
  try {
    const source = await readFile(join(WEB, "src/components/AdbRelayDialog.vue"), "utf8");
    const { descriptor } = parse(source);
    const code = compileScript(descriptor, { id: "relay-test", inlineTemplate: true }).content
      .replace('import { getErrorMessage, requestJson } from "../utils/api.js";',
        "const getErrorMessage = (e, fallback) => e?.message || fallback; const requestJson = (...args) => globalThis.__relayTestRequest(...args);");
    const modulePath = join(temp, "AdbRelayDialog.mjs");
    await writeFile(modulePath, code);
    const { default: Dialog } = await import(pathToFileURL(modulePath).href);
    const root = element("root"), body = element("body");
    const renderer = createRenderer({
      createElement: element, createText: text => ({...element("#text"), text}), createComment: () => element("#comment"),
      insert(n,p,anchor) { if(n.parent){const i=n.parent.children.indexOf(n);if(i>=0)n.parent.children.splice(i,1)} n.parent=p;const idx=p.children.indexOf(anchor);if(idx<0)p.children.push(n);else p.children.splice(idx,0,n); },
      remove(n) { if(n.parent){const i=n.parent.children.indexOf(n);if(i>=0)n.parent.children.splice(i,1);n.parent=null;} },
      setText(n,v){n.text=v;},setElementText(n,v){n.text=v;n.children=[];},parentNode:n=>n.parent,nextSibling:n=>n.parent?.children[n.parent.children.indexOf(n)+1]||null,
      patchProp(n,k,_,v){n.props[k]=v;},querySelector:()=>body,
    });
    const device = ref({serial:SERIAL, displayName:"Demo phone", connected:true});
    app = renderer.createApp(defineComponent({setup(){return()=>h(Dialog,{device:device.value});}}));
    app.use(createI18n({legacy:false,locale:"zh-CN",messages:{"zh-CN":messages}}));
    app.mount(root);
    await settle();
    const button = text => find(body, n => n.tag === "button" && str(n).includes(text));
    assert.deepEqual(calls.map(x=>x.method),["GET"]);
    assert.equal(calls[0].path,ENDPOINT);
    assert.ok(button("开启 30 分钟").props.disabled);
    const checkbox = find(body, n=>n.tag==="input");
    // v-model checkbox is compiled into an update:modelValue listener.
    checkbox.props["onUpdate:modelValue"](true);
    await nextTick();
    assert.equal(button("开启 30 分钟").props.disabled,false);
    button("开启 30 分钟").props.onClick();
    await settle();
    assert.deepEqual(calls[1],{path:ENDPOINT,method:"POST",body:{}});
    assert.ok(str(body).includes("已授权"));
    assert.ok(str(body).includes('cloud-phone-adb connect --url "https://phone.example.test" --device "'+SERIAL+'"'));
    button("复制命令").props.onClick();
    await settle();
    assert.match(copied[0], /cloud-phone-adb connect/);
    assert.ok(str(body).includes("1 / 8"));
    device.value = {...device.value,connected:false};
    await nextTick();
    assert.ok(button("关闭授权并断开连接"));
    button("关闭授权并断开连接").props.onClick();
    await settle();
    assert.deepEqual(calls[2],{path:ENDPOINT,method:"DELETE",body:{}});
    assert.equal(button("开启 30 分钟"),undefined);
    broken=true;
    for(const poll of timers.values()) poll();
    await settle();
    assert.ok(str(body).includes("服务器返回的中转状态无效"));
    assert.equal(button("关闭授权并断开连接"),undefined);
    assert.deepEqual(calls.map(x=>x.method),["GET","POST","DELETE","GET"]);
  } finally {
    app?.unmount();
    delete globalThis.window; delete globalThis.__relayTestRequest;
    if(originalNavigator) Object.defineProperty(globalThis,"navigator",originalNavigator); else delete globalThis.navigator;
    await rm(temp,{recursive:true,force:true});
  }
  assert.equal(timers.size,0);
});
