import { useColorScheme, type TextStyle } from 'react-native';

/**
 * "Quiet Utility" design tokens.
 *
 * Warm ivory + forest green, terracotta only for things that need attention.
 * Key names from the previous palette (bg, card, text, muted, border, primary, onPrimary, danger,
 * warn, ok, chip) are kept so every screen picks the new identity up; new keys are additive.
 *
 * Contrast (WCAG): text on bg >= 12:1, muted on bg >= 5:1, primary/onPrimary >= 7:1,
 * danger/warn/ok on card >= 4.5:1 in both schemes.
 */
export interface Palette {
  bg: string;
  card: string;
  text: string;
  muted: string;
  border: string;
  primary: string;
  onPrimary: string;
  danger: string;
  warn: string;
  ok: string;
  chip: string;
  /** Soft sage wash: selected day, current item, success surfaces. */
  highlight: string;
  /** Terracotta: decorative / non-text accent (e.g. the "now" marker). */
  accent: string;
  /** Hairline between rows. Lighter than `border`. */
  divider: string;
  /** Boundary of an interactive control (input, checkbox ring): >= 3:1 against its surface. */
  control: string;
  /** Modal scrim. */
  scrim: string;
}

export const light: Palette = {
  bg: '#F7F6F2',
  card: '#FFFFFF',
  text: '#202923',
  muted: '#5E6862',
  border: '#DAD8CE',
  primary: '#315C49',
  onPrimary: '#FFFFFF',
  danger: '#A5402D',
  warn: '#80540F',
  ok: '#2C6A49',
  chip: '#ECEBE4',
  highlight: '#DCE8DC',
  accent: '#C87960',
  divider: '#E5E4DC',
  control: '#7F8780',
  scrim: '#202923AA',
};

export const dark: Palette = {
  bg: '#151B18',
  card: '#1E2722',
  text: '#F0F3EF',
  muted: '#A6B0A8',
  border: '#33423A',
  primary: '#A8C9AD',
  onPrimary: '#14201A',
  danger: '#EBA28F',
  warn: '#E3C27A',
  ok: '#A8D8B5',
  chip: '#27322C',
  highlight: '#26382E',
  accent: '#D98F76',
  divider: '#2A3530',
  control: '#6B7A71',
  scrim: '#000000B3',
};

export function usePalette(): Palette {
  return useColorScheme() === 'dark' ? dark : light;
}

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 };

export const radius = { sm: 8, md: 12, lg: 16, pill: 999 };

/** Minimum touch target (dp). */
export const TOUCH = 48;

/**
 * Type scale. Numerals that line up (times, dates) use tabular figures. `display` uses the
 * platform serif so dates read like a printed planner page rather than UI chrome.
 */
export const type = {
  display: {
    fontFamily: 'serif',
    fontSize: 44,
    lineHeight: 48,
    fontWeight: '500',
    letterSpacing: -0.5,
  },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '600', letterSpacing: -0.2 },
  heading: { fontSize: 13, lineHeight: 18, fontWeight: '600', letterSpacing: 0.8 },
  body: { fontSize: 16, lineHeight: 23, fontWeight: '400' },
  bodyStrong: { fontSize: 16, lineHeight: 23, fontWeight: '600' },
  meta: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  time: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
} satisfies Record<string, TextStyle>;

/** Respect the OS "reduce motion" request: callers pass this to Animated/LayoutAnimation. */
export const MOTION_MS = 160;

/** Muted per-kind tints for the round badge on a row. Four hues at most, all low-chroma. */
export interface Tint {
  bg: string;
  fg: string;
}
const TINTS_LIGHT: Record<string, Tint> = {
  reminder: { bg: '#DCE8DC', fg: '#315C49' },
  daily_alert: { bg: '#DCE8DC', fg: '#315C49' },
  meeting: { bg: '#DCE7EE', fg: '#2F5D75' },
  birthday: { bg: '#F4E0D8', fg: '#A5402D' },
  medication: { bg: '#F3E7CF', fg: '#80540F' },
  alarm: { bg: '#E4E3DB', fg: '#3D4640' },
};
const TINTS_DARK: Record<string, Tint> = {
  reminder: { bg: '#26382E', fg: '#A8C9AD' },
  daily_alert: { bg: '#26382E', fg: '#A8C9AD' },
  meeting: { bg: '#233440', fg: '#9CC4DD' },
  birthday: { bg: '#40302B', fg: '#EBA28F' },
  medication: { bg: '#3F3726', fg: '#E3C27A' },
  alarm: { bg: '#2E3732', fg: '#C5CEC7' },
};
export function useKindTint(kind: string): Tint {
  const t = useColorScheme() === 'dark' ? TINTS_DARK : TINTS_LIGHT;
  return t[kind] ?? t.reminder;
}
