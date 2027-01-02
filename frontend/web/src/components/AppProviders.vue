<script setup>
import { computed } from "vue";
import { NConfigProvider, NMessageProvider, darkTheme, lightTheme } from "naive-ui";

import { useTheme } from "../composables/useTheme.js";
import { naiveThemeOverrides, naiveDarkThemeOverrides } from "../utils/naive-theme.js";

const { theme } = useTheme();

const naiveTheme = computed(() => (theme.value === "dark" ? darkTheme : lightTheme));

const themeOverrides = computed(() => (theme.value === "dark" ? naiveDarkThemeOverrides : naiveThemeOverrides));
const messagePlacement = "top";
</script>

<template>
  <NConfigProvider :theme="naiveTheme" :theme-overrides="themeOverrides">
    <NMessageProvider :placement="messagePlacement" :max="4" keep-alive-on-hover>
      <slot />
    </NMessageProvider>
  </NConfigProvider>
</template>
