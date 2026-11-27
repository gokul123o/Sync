import {
  AlarmClock,
  ArrowRight,
  Bell,
  Cake,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  CloudOff,
  Ellipsis,
  History,
  House,
  Info,
  Leaf,
  ListChecks,
  Pencil,
  Pill as PillIcon,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Settings,
  SkipForward,
  Trash2,
  TriangleAlert,
  Video,
  X,
  Share2,
  Send,
  Smartphone,
  Monitor,
  Folder,
  FileText,
  Wifi,
  Music,
  Play,
  Square,
  Volume2,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { radius, space, TOUCH, type, usePalette } from './theme';

/** One consistent icon set (Lucide, 1.75 stroke). Add names here; screens never import lucide directly. */
export const ICONS = {
  today: House,
  calendar: CalendarDays,
  reminders: ListChecks,
  more: Ellipsis,
  add: Plus,
  check: Check,
  clock: Clock,
  bell: Bell,
  birthday: Cake,
  meeting: Video,
  alarm: AlarmClock,
  medication: PillIcon,
  repeat: Repeat,
  back: ChevronLeft,
  next: ChevronRight,
  down: ChevronDown,
  search: Search,
  close: X,
  settings: Settings,
  sync: RefreshCw,
  offline: CloudOff,
  warn: TriangleAlert,
  alert: CircleAlert,
  info: Info,
  edit: Pencil,
  trash: Trash2,
  history: History,
  skip: SkipForward,
  go: ArrowRight,
  leaf: Leaf,
  share: Share2,
  send: Send,
  phone: Smartphone,
  desktop: Monitor,
  folder: Folder,
  file: FileText,
  wifi: Wifi,
  music: Music,
  play: Play,
  stop: Square,
  volume: Volume2,
} satisfies Record<string, LucideIcon>;
export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 20,
  color,
  strokeWidth = 1.75,
}: {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
}) {
  const p = usePalette();
  const C = ICONS[name];
  // Decorative: every icon-only control carries its own accessibilityLabel.
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <C size={size} color={color ?? p.text} strokeWidth={strokeWidth} />
    </View>
  );
}

export function IconButton({
  name,
  label,
  onPress,
  color,
  size = 22,
  disabled,
  filled,
}: {
  name: IconName;
  /** Required: read by screen readers. */
  label: string;
  onPress: () => unknown;
  color?: string;
  size?: number;
  disabled?: boolean;
  filled?: boolean;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={() => void onPress()}
      style={({ pressed }) => ({
        width: TOUCH,
        height: TOUCH,
        borderRadius: radius.pill,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: filled ? p.primary : pressed ? p.chip : 'transparent',
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Icon name={name} size={size} color={color ?? (filled ? p.onPrimary : p.text)} />
    </Pressable>
  );
}

export function Screen({
  children,
  scroll = true,
  onRefresh,
  refreshing = false,
  style,
}: {
  children: React.ReactNode;
  scroll?: boolean;
  onRefresh?: () => void;
  refreshing?: boolean;
  style?: ViewStyle;
}) {
  const p = usePalette();
  const body = scroll ? (
    <ScrollView
      contentContainerStyle={[{ padding: space.lg, gap: space.md, paddingBottom: 40 }, style]}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        onRefresh ? (
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={p.primary}
            colors={[p.primary]}
          />
        ) : undefined
      }
    >
      {children}
    </ScrollView>
  ) : (
    <View style={[{ flex: 1 }, style]}>{children}</View>
  );
  return (
    <SafeAreaView edges={['left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: p.bg }}>
      {body}
    </SafeAreaView>
  );
}

/** Flat grouped surface: hairline border, no shadow. */
export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  const p = usePalette();
  return (
    <View
      style={[
        {
          backgroundColor: p.card,
          borderColor: p.border,
          borderWidth: StyleSheet.hairlineWidth,
          borderRadius: radius.md,
          padding: space.lg,
          gap: space.sm,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function Divider() {
  const p = usePalette();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: p.divider }} />;
}

export function H({ children }: { children: React.ReactNode }) {
  const p = usePalette();
  return (
    <Text accessibilityRole="header" style={{ ...type.bodyStrong, fontSize: 18, color: p.text }}>
      {children}
    </Text>
  );
}

/** Small-caps section label ("OVERDUE"). The count, when given, is read out too. */
export function SectionLabel({
  children,
  count,
  tone,
}: {
  children: string;
  count?: number;
  tone?: 'danger';
}) {
  const p = usePalette();
  const color = tone === 'danger' ? p.danger : p.muted;
  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={count === undefined ? children : `${children}, ${count}`}
      style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, marginTop: space.sm }}
    >
      <Text style={{ ...type.heading, color }}>{children.toUpperCase()}</Text>
      {count !== undefined ? (
        <Text style={{ ...type.meta, color, fontVariant: ['tabular-nums'] }}>{count}</Text>
      ) : null}
    </View>
  );
}

export function T({
  children,
  muted,
  small,
  tone,
  bold,
  numberOfLines,
}: {
  children: React.ReactNode;
  muted?: boolean;
  small?: boolean;
  tone?: 'danger' | 'warn' | 'ok';
  bold?: boolean;
  numberOfLines?: number;
}) {
  const p = usePalette();
  const color = tone ? p[tone] : muted ? p.muted : p.text;
  const base = small ? type.meta : bold ? type.bodyStrong : type.body;
  return (
    <Text
      numberOfLines={numberOfLines}
      style={{ ...base, color, fontWeight: bold ? '600' : base.fontWeight }}
    >
      {children}
    </Text>
  );
}

export function Button({
  title,
  onPress,
  kind = 'primary',
  disabled,
  loading,
  small,
  accessibilityLabel,
  icon,
}: {
  title: string;
  onPress: () => unknown;
  kind?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  loading?: boolean;
  small?: boolean;
  accessibilityLabel?: string;
  icon?: IconName;
}) {
  const p = usePalette();
  const filled = kind === 'primary' || kind === 'danger';
  const bg = kind === 'primary' ? p.primary : kind === 'danger' ? p.danger : 'transparent';
  const fg =
    kind === 'primary'
      ? p.onPrimary
      : kind === 'danger'
        ? p.card
        : kind === 'ghost'
          ? p.primary
          : p.text;
  const off = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: !!off, busy: !!loading }}
      disabled={off}
      onPress={() => void onPress()}
      style={({ pressed }) => ({
        backgroundColor: pressed && !filled ? p.chip : bg,
        borderColor: kind === 'secondary' ? p.border : 'transparent',
        borderWidth: kind === 'secondary' ? 1 : 0,
        opacity: off ? 0.5 : pressed && filled ? 0.88 : 1,
        paddingHorizontal: small ? 14 : 18,
        minHeight: small ? 40 : TOUCH,
        borderRadius: radius.sm + 2,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 8,
      })}
    >
      {loading ? <ActivityIndicator color={fg} /> : null}
      {!loading && icon ? <Icon name={icon} size={small ? 16 : 18} color={fg} /> : null}
      <Text style={{ color: fg, fontWeight: '600', fontSize: small ? 14 : 16 }}>{title}</Text>
    </Pressable>
  );
}

export function Field({
  label,
  error,
  ...props
}: TextInputProps & { label: string; error?: string }) {
  const p = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ ...type.meta, fontWeight: '600', color: p.muted }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={p.muted}
        {...props}
        onFocus={(e) => {
          setFocused(true);
          props.onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          props.onBlur?.(e);
        }}
        style={{
          ...type.body,
          color: p.text,
          borderColor: error ? p.danger : focused ? p.primary : p.control,
          borderWidth: focused || error ? 2 : 1,
          borderRadius: radius.sm + 2,
          paddingHorizontal: 12,
          paddingVertical: 10,
          minHeight: TOUCH,
          backgroundColor: p.card,
          ...(props.multiline ? { minHeight: 96, textAlignVertical: 'top' as const } : {}),
        }}
      />
      {error ? (
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <Icon name="alert" size={14} color={p.danger} />
          <Text accessibilityLiveRegion="polite" style={{ ...type.meta, color: p.danger }}>
            {error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Inline notice. A tone-colored edge plus an icon, never color alone. */
export function Banner({
  tone = 'info',
  text,
  action,
}: {
  tone?: 'info' | 'warn' | 'danger' | 'ok';
  text: string;
  action?: { label: string; onPress: () => void };
}) {
  const p = usePalette();
  const color =
    tone === 'danger' ? p.danger : tone === 'warn' ? p.warn : tone === 'ok' ? p.ok : p.primary;
  const icon: IconName =
    tone === 'danger' ? 'alert' : tone === 'warn' ? 'warn' : tone === 'ok' ? 'check' : 'info';
  return (
    <View
      accessibilityRole="alert"
      style={{
        flexDirection: 'row',
        gap: space.md,
        borderColor: p.border,
        borderWidth: StyleSheet.hairlineWidth,
        borderLeftColor: color,
        borderLeftWidth: 4,
        borderRadius: radius.sm + 2,
        paddingVertical: space.md,
        paddingHorizontal: space.md,
        backgroundColor: p.card,
      }}
    >
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={18} color={color} />
      </View>
      <View style={{ flex: 1, gap: 6 }}>
        <Text style={{ ...type.body, fontSize: 15, lineHeight: 21, color: p.text }}>{text}</Text>
        {action ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={action.onPress}
            style={{ minHeight: 32, justifyContent: 'center' }}
          >
            <Text style={{ color, fontWeight: '600', fontSize: 14 }}>{action.label}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  const p = usePalette();
  return (
    <View
      accessibilityLabel={label}
      accessibilityRole="progressbar"
      style={{ padding: space.xl, alignItems: 'center' }}
    >
      <ActivityIndicator color={p.primary} />
    </View>
  );
}

/** Shimmer-free pulse placeholder; static when the user asked to reduce motion. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  const p = usePalette();
  const pulse = useRef(new Animated.Value(0.55)).current;
  useEffect(() => {
    let stop = false;
    let loop: Animated.CompositeAnimation | null = null;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduce) => {
      if (reduce || stop) return;
      loop = Animated.loop(
        Animated.sequence([
          Animated.timing(pulse, { toValue: 1, duration: 800, useNativeDriver: true }),
          Animated.timing(pulse, { toValue: 0.55, duration: 800, useNativeDriver: true }),
        ]),
      );
      loop.start();
    });
    return () => {
      stop = true;
      loop?.stop();
    };
  }, [pulse]);
  return (
    <Animated.View
      accessibilityLabel="Loading"
      accessibilityRole="progressbar"
      style={{ opacity: pulse, gap: space.lg, paddingVertical: space.sm }}
    >
      {Array.from({ length: lines }, (_, i) => (
        <View key={i} style={{ flexDirection: 'row', gap: space.md }}>
          <View style={{ width: 52, height: 14, borderRadius: 4, backgroundColor: p.chip }} />
          <View style={{ flex: 1, gap: 8 }}>
            <View style={{ height: 16, width: '70%', borderRadius: 4, backgroundColor: p.chip }} />
            <View style={{ height: 12, width: '40%', borderRadius: 4, backgroundColor: p.chip }} />
          </View>
        </View>
      ))}
    </Animated.View>
  );
}

export function Empty({
  title,
  hint,
  action,
  icon = 'check',
}: {
  title: string;
  hint?: string;
  action?: React.ReactNode;
  icon?: IconName;
}) {
  const p = usePalette();
  return (
    <View style={{ padding: space.xl, alignItems: 'center', gap: space.sm }}>
      <View
        style={{
          width: 56,
          height: 56,
          borderRadius: 28,
          backgroundColor: p.highlight,
          alignItems: 'center',
          justifyContent: 'center',
          marginBottom: 4,
        }}
      >
        <Icon name={icon} size={24} color={p.primary} />
      </View>
      <Text style={{ ...type.bodyStrong, color: p.text, textAlign: 'center' }}>{title}</Text>
      {hint ? (
        <Text style={{ ...type.meta, color: p.muted, textAlign: 'center', maxWidth: 280 }}>
          {hint}
        </Text>
      ) : null}
      {action ? <View style={{ marginTop: space.sm }}>{action}</View> : null}
    </View>
  );
}

export function Chip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected?: boolean;
  onPress: () => void;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: !!selected }}
      onPress={onPress}
      style={{
        backgroundColor: selected ? p.highlight : 'transparent',
        borderColor: selected ? p.primary : p.border,
        borderWidth: selected ? 1.5 : 1,
        paddingHorizontal: 14,
        borderRadius: radius.pill,
        minHeight: 40,
        justifyContent: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
      }}
    >
      {selected ? <Icon name="check" size={14} color={p.primary} strokeWidth={2.4} /> : null}
      <Text style={{ color: selected ? p.primary : p.text, fontWeight: '600', fontSize: 14 }}>
        {label}
      </Text>
    </Pressable>
  );
}

/** Connected options ("Today | Upcoming | Overdue | Done"). One selected, equal widths. */
export function Segmented<V extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: V; label: string; count?: number }[];
  value: V;
  onChange: (v: V) => void;
}) {
  const p = usePalette();
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: 'row',
        backgroundColor: p.chip,
        borderRadius: radius.sm + 2,
        padding: 3,
      }}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={o.count === undefined ? o.label : `${o.label}, ${o.count}`}
            onPress={() => onChange(o.value)}
            style={{
              flex: 1,
              minHeight: 40,
              borderRadius: radius.sm,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: on ? p.card : 'transparent',
              borderColor: on ? p.border : 'transparent',
              borderWidth: StyleSheet.hairlineWidth,
            }}
          >
            <Text
              style={{ fontSize: 13, fontWeight: on ? '700' : '500', color: on ? p.text : p.muted }}
            >
              {o.label}
              {o.count ? ` ${o.count}` : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Row({ children }: { children: React.ReactNode }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
      {children}
    </View>
  );
}

/** Small status label. The text carries the meaning; color only reinforces it. */
export function Pill({ label, tone }: { label: string; tone?: 'danger' | 'warn' | 'ok' }) {
  const p = usePalette();
  const color = tone ? p[tone] : p.muted;
  return (
    <View
      style={{
        borderColor: tone ? color : p.border,
        borderWidth: 1,
        borderRadius: radius.pill,
        paddingHorizontal: 8,
        paddingVertical: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
      }}
    >
      {tone ? (
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      ) : null}
      <Text style={{ color, fontSize: 12, fontWeight: '600' }}>{label}</Text>
    </View>
  );
}

/** Bottom sheet option list (Alert is limited to 3 buttons on Android). */
export function OptionSheet({
  visible,
  title,
  options,
  onClose,
}: {
  visible: boolean;
  title: string;
  options: { label: string; onPress: () => void; icon?: IconName }[];
  onClose: () => void;
}) {
  const p = usePalette();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        accessibilityLabel="Close"
        style={{ flex: 1, backgroundColor: p.scrim, justifyContent: 'flex-end' }}
        onPress={onClose}
      >
        <Pressable
          style={{
            backgroundColor: p.card,
            paddingTop: space.sm,
            paddingBottom: space.xl,
            paddingHorizontal: space.lg,
            borderTopLeftRadius: radius.lg + 4,
            borderTopRightRadius: radius.lg + 4,
          }}
        >
          <View
            style={{
              alignSelf: 'center',
              width: 36,
              height: 4,
              borderRadius: 2,
              backgroundColor: p.border,
              marginBottom: space.md,
            }}
          />
          <H>{title}</H>
          <View style={{ marginTop: space.sm }}>
            {options.map((o, i) => (
              <Pressable
                key={o.label}
                accessibilityRole="button"
                onPress={() => {
                  onClose();
                  o.onPress();
                }}
                style={({ pressed }) => ({
                  minHeight: TOUCH,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  borderTopColor: p.divider,
                  borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
                  backgroundColor: pressed ? p.chip : 'transparent',
                })}
              >
                {o.icon ? <Icon name={o.icon} size={18} color={p.muted} /> : null}
                <Text style={{ ...type.body, color: p.text }}>{o.label}</Text>
              </Pressable>
            ))}
          </View>
          <View style={{ marginTop: space.sm }}>
            <Button title="Cancel" kind="secondary" onPress={onClose} />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** The LifeSync mark: a leaf in a forest-green disc. */
export function BrandMark({ size = 40 }: { size?: number }) {
  const p = usePalette();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: p.primary,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Icon name="leaf" size={Math.round(size * 0.52)} color={p.onPrimary} strokeWidth={1.75} />
    </View>
  );
}
