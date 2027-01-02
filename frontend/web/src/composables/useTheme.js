import { computed, ref } from "vue";

import { applyTheme, initTheme, saveTheme } from "../utils/theme-store.js";

const theme = ref(initTheme());

// Public preferences hydrate asynchronously before app.mount(). Keep the
// shared Vue ref used by Naive UI in sync with the resolved DOM theme, without
// writing anything back to the server merely because the application starts.
export function syncThemeFromStorage() {
  theme.value = initTheme();
}

export function useTheme() {
  const isDark = computed(() => theme.value === "dark");
  const isLight = computed(() => theme.value === "light");

  function setTheme(nextTheme) {
    theme.value = applyTheme(nextTheme);
    saveTheme(theme.value);
  }

  return {
    theme,
    isDark,
    isLight,
    setTheme,
  };
}
