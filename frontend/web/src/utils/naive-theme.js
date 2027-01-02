/** Naive UI overrides use the same brand tokens as assets/base.css.
 * Use real colors rather than CSS var() strings: Naive UI derives component
 * states from these values in JS. Keep semantic success/warning/error separate.
 */
export const naiveThemeOverrides = {
  common: {
    // 与 base.css 的蓝白品牌色同步。
    primaryColor: "#356ea7",
    primaryColorHover: "#285986",
    primaryColorPressed: "#193a5b",
    primaryColorSuppl: "#356ea7",
    bodyColor: "#f7fafe",
    textColor1: "#0f172a",
    textColor2: "#334155",
    textColor3: "#475569",
    borderColor: "#d6e0ed",
    dividerColor: "#e2eaf3",
    infoColor: "#356ea7",
    infoColorHover: "#285986",
    infoColorPressed: "#193a5b",
    infoColorSuppl: "#356ea7",
    successColor: "#166534",
    successColorHover: "#15803d",
    successColorPressed: "#14532d",
    successColorSuppl: "#166534",
    warningColor: "#b45309",
    warningColorHover: "#92400e",
    warningColorPressed: "#78350f",
    warningColorSuppl: "#b45309",
    errorColor: "#b91c1c",
    errorColorHover: "#991b1b",
    errorColorPressed: "#7f1d1d",
    errorColorSuppl: "#b91c1c",
    borderRadius: "0.65rem",
    borderRadiusSmall: "0.55rem",
    fontSize: "13px",
    fontSizeSmall: "12px",
    heightMedium: "36px",
    heightSmall: "32px",
  },
  Button: {
    // 浅色主按钮白字 on #356EA7 为 5.33:1，满足 AA
    textColorPrimary: "#ffffff",
    borderRadiusMedium: "0.65rem",
    borderRadiusSmall: "0.55rem",
    fontWeightStrong: "600",
  },
  Card: {
    borderRadius: "0.75rem",
  },
  Collapse: {
    titleFontSize: "13px",
    titleFontWeight: "600",
  },
  Form: {
    labelFontSizeTop: "13px",
    labelFontWeight: "500",
  },
  Input: {
    borderRadius: "0.65rem",
  },
  Tabs: {
    tabBorderRadius: "0.55rem",
    tabFontWeightActive: "600",
    tabGapMediumLine: "0.35rem",
    tabPaddingMediumLine: "0.35rem",
  },
  Tag: {
    borderRadius: "999px",
  },
};

// NConfigProvider switches this object on a theme change; semantic colors
// remain green/amber/red but become sufficiently bright on dark surfaces.
export const naiveDarkThemeOverrides = {
  ...naiveThemeOverrides,
  common: {
    ...naiveThemeOverrides.common,
    primaryColor: "#80b6e8",
    primaryColorHover: "#a6ccf0",
    primaryColorPressed: "#72a7d9",
    primaryColorSuppl: "#80b6e8",
    bodyColor: "#101d2b",
    cardColor: "#1c2c40",
    tableColor: "#1c2c40",
    modalColor: "#1c2c40",
    popoverColor: "#223a52",
    textColor1: "#f8fafc",
    textColor2: "#d8e2ef",
    textColor3: "#a8b9cc",
    borderColor: "#42546a",
    dividerColor: "#34465d",
    infoColor: "#80b6e8",
    infoColorHover: "#a6ccf0",
    infoColorPressed: "#72a7d9",
    infoColorSuppl: "#80b6e8",
    successColor: "#4ade80",
    successColorHover: "#86efac",
    successColorPressed: "#22c55e",
    successColorSuppl: "#4ade80",
    warningColor: "#fbbf24",
    warningColorHover: "#fcd34d",
    warningColorPressed: "#f59e0b",
    warningColorSuppl: "#fbbf24",
    errorColor: "#fda4af",
    errorColorHover: "#fecdd3",
    errorColorPressed: "#fb7185",
    errorColorSuppl: "#fda4af",
  },
  Button: {
    ...naiveThemeOverrides.Button,
    textColorPrimary: "#172b40",
    textColorSuccess: "#103925",
    textColorWarning: "#3e260a",
    textColorError: "#4a1022",
    textColorInfo: "#172b40",
  },
};
