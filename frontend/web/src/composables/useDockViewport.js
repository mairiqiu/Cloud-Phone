import { onBeforeUnmount, onMounted, ref, watch } from "vue";

// Safari can resize only the visual viewport for the keyboard. Keep the dock
// above it, but never chase a pinched/zoomed viewport or change desktop sizing.
export function useDockViewport(isMobile) {
  const dockInset = ref(0);
  let viewport;
  function update() {
    dockInset.value = isMobile.value && viewport && Math.abs(viewport.scale - 1) < 0.01
      ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))
      : 0;
  }
  onMounted(() => {
    viewport = window.visualViewport;
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
  });
  watch(isMobile, update);
  onBeforeUnmount(() => {
    viewport?.removeEventListener("resize", update);
    viewport?.removeEventListener("scroll", update);
  });
  return { dockInset };
}
