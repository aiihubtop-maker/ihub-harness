// 视觉令牌：浅色侧栏 + 靛蓝主色 + 柔和灰白面板。
// 靛蓝比常见的 AntD 蓝更清爽；状态色用低饱和底 + 深色字，避免大面积高饱和色块。

export const palette = {
  brand: '#4f46e5',
  brandStrong: '#4338ca',
  brandTint: '#eef0ff',
  brandTintStrong: '#dfe2ff',
  page: '#f6f7fb',
  surface: '#ffffff',
  sunken: '#f9fafb',
  line: '#e8eaf0',
  lineSoft: '#f0f1f5',
  text: '#111827',
  text2: '#4b5563',
  text3: '#9ca3af',
  ok: '#059669',
  warn: '#b45309',
  danger: '#dc2626',
  violet: '#6d28d9',
};

const fontSans =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'HarmonyOS Sans SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
const fontMono = "'JetBrains Mono', 'Cascadia Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export const fonts = { sans: fontSans, mono: fontMono };

export const theme = {
  token: {
    colorPrimary: palette.brand,
    colorInfo: palette.brand,
    colorSuccess: palette.ok,
    colorWarning: '#d97706',
    colorError: palette.danger,
    colorLink: palette.brand,
    colorTextBase: palette.text,
    colorBgBase: palette.surface,
    colorBorder: palette.line,
    colorBorderSecondary: palette.lineSoft,
    borderRadius: 8,
    fontSize: 14,
    fontFamily: fontSans,
    fontFamilyCode: fontMono,
    controlHeight: 36,
    boxShadowSecondary: '0 1px 2px rgba(17, 24, 39, 0.04), 0 12px 32px rgba(17, 24, 39, 0.08)',
  },
  components: {
    Layout: {
      headerBg: palette.surface,
      headerHeight: 56,
      headerPadding: '0 24px',
      siderBg: palette.surface,
      bodyBg: palette.page,
    },
    Menu: {
      itemColor: palette.text2,
      itemHoverColor: palette.text,
      itemHoverBg: '#f5f6fa',
      itemSelectedColor: palette.brandStrong,
      itemSelectedBg: palette.brandTint,
      groupTitleColor: palette.text3,
      itemHeight: 40,
    },
    Table: {
      headerBg: '#fafbfc',
      headerColor: '#6b7280',
      headerSplitColor: 'transparent',
      borderColor: palette.lineSoft,
      rowHoverBg: '#f9fafb',
      cellPaddingBlock: 14,
      cellPaddingInline: 16,
    },
    Button: {
      primaryShadow: '0 1px 2px rgba(79, 70, 229, 0.35)',
      defaultShadow: 'none',
      dangerShadow: 'none',
      fontWeight: 500,
    },
    Tag: {
      defaultBg: '#f3f4f6',
      defaultColor: palette.text2,
    },
    Modal: {
      titleFontSize: 16,
      borderRadiusLG: 12,
    },
    Input: {
      hoverBorderColor: '#c7c9d1',
      activeBorderColor: palette.brand,
    },
    Select: {
      hoverBorderColor: '#c7c9d1',
    },
  },
};
