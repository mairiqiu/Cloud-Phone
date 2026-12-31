<script setup>
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Menu, X } from "lucide-vue-next";
import AppSidebar from "./AppSidebar.vue";

defineProps({
  activeTab: { type: String, required: true },
  readOnly: { type: Boolean, default: false },
});
const emit = defineEmits(["update:activeTab", "logout"]);
const { t } = useI18n();
const drawer = ref(null);
const expanded = ref(false);

function openDrawer() {
  if (drawer.value && !drawer.value.open) {
    drawer.value.showModal();
    expanded.value = true;
  }
}
function closeDrawer() {
  drawer.value?.close();
  expanded.value = false;
}
function selectTab(tab) {
  closeDrawer();
  emit("update:activeTab", tab);
}
function logout() {
  closeDrawer();
  emit("logout");
}
</script>

<template>
  <header class="mobile-nav-header">
    <button
      type="button"
      class="mobile-nav-button"
      :aria-label="t('sidebar.openMenu')"
      :aria-expanded="expanded"
      aria-controls="mobile-navigation-drawer"
      @click="openDrawer"
    ><Menu aria-hidden="true" /></button>
    <strong>Cloud Phone</strong>
  </header>
  <dialog
    id="mobile-navigation-drawer"
    ref="drawer"
    class="mobile-nav-drawer"
    :aria-label="t('sidebar.navLabel')"
    @close="expanded = Boolean(drawer?.open)"
    @click.self="closeDrawer"
  >
    <div class="mobile-nav-drawer__content">
      <button
        type="button"
        class="mobile-nav-button mobile-nav-drawer__close"
        :aria-label="t('sidebar.closeMenu')"
        autofocus
        @click="closeDrawer"
      ><X aria-hidden="true" /></button>
      <AppSidebar
        :active-tab="activeTab"
        :read-only="readOnly"
        @update:active-tab="selectTab"
        @logout="logout"
      />
    </div>
  </dialog>
</template>
