import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";

export type Theme = PluginTheme;

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, Menlo, Consolas, monospace" });

export function Label({ theme, children }: { theme: Theme; children: ReactNode }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, letterSpacing: 0.4, textTransform: "uppercase" }}>
      {children}
    </Text>
  );
}

export function Body({ theme, muted, children, selectable }: { theme: Theme; muted?: boolean; children: ReactNode; selectable?: boolean }) {
  return (
    <Text selectable={selectable} style={{ color: muted ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
      {children}
    </Text>
  );
}

export function Button({
  theme,
  title,
  onPress,
  kind = "plain",
  disabled,
  icon,
}: {
  theme: Theme;
  title: string;
  onPress(): void;
  kind?: "primary" | "plain" | "danger";
  disabled?: boolean;
  icon?: string;
}) {
  const c = theme.colors;
  const color = kind === "primary" ? c.accentForeground : kind === "danger" ? c.statusDanger : c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        minHeight: 34,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: kind === "primary" ? c.accent : c.border,
        backgroundColor: kind === "primary" ? c.accent : c.surface1,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={14} color={color} /> : null}
      <Text style={{ color, fontSize: 13, fontWeight: "500" }}>{title}</Text>
    </Pressable>
  );
}

export function Check({
  theme,
  value,
  onChange,
  title,
  hint,
  disabled,
}: {
  theme: Theme;
  value: boolean;
  onChange(value: boolean): void;
  title: string;
  hint?: string;
  disabled?: boolean;
}) {
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={title}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={{ flexDirection: "row", gap: 10, alignItems: "flex-start", opacity: disabled ? 0.5 : 1 }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          marginTop: 1,
          borderRadius: 4,
          borderWidth: 1.5,
          borderColor: value ? c.accent : c.foregroundMuted,
          backgroundColor: value ? c.accent : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {value ? <Icon name="Check" size={12} color={c.accentForeground} /> : null}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: c.foreground, fontSize: 13 }}>{title}</Text>
        {hint ? <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{hint}</Text> : null}
      </View>
    </Pressable>
  );
}

export function Radio({ theme, selected, onPress, title, hint }: { theme: Theme; selected: boolean; onPress(): void; title: string; hint?: string }) {
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={title}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        flexDirection: "row",
        gap: 10,
        alignItems: "flex-start",
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? c.accent : c.border,
        backgroundColor: selected ? c.surface2 : "transparent",
      }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          marginTop: 2,
          borderRadius: 8,
          borderWidth: 1.5,
          borderColor: selected ? c.accent : c.foregroundMuted,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {selected ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.accent }} /> : null}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500" }}>{title}</Text>
        {hint ? <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{hint}</Text> : null}
      </View>
    </Pressable>
  );
}

export function Input({
  theme,
  value,
  onChangeText,
  placeholder,
  multiline,
  minHeight,
  autoFocus,
  onSubmit,
  mono,
}: {
  theme: Theme;
  value: string;
  onChangeText(text: string): void;
  placeholder?: string;
  multiline?: boolean;
  minHeight?: number;
  autoFocus?: boolean;
  onSubmit?(): void;
  mono?: boolean;
}) {
  const c = theme.colors;
  return (
    <TextInput
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={c.foregroundMuted}
      multiline={multiline}
      autoFocus={autoFocus}
      autoCapitalize="sentences"
      onSubmitEditing={multiline ? undefined : onSubmit}
      accessibilityLabel={placeholder}
      style={{
        color: c.foreground,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 9,
        fontSize: 13,
        lineHeight: 19,
        minHeight: minHeight ?? 38,
        textAlignVertical: multiline ? "top" : "center",
        ...(mono ? { fontFamily: MONO } : {}),
      }}
    />
  );
}

export interface Option {
  value: string;
  label: string;
}

/** A value that opens into a list of choices, in place. */
export function Picker({
  theme,
  title,
  value,
  options,
  onChange,
  placeholder,
}: {
  theme: Theme;
  title: string;
  value: string | null;
  options: readonly Option[];
  onChange(value: string): void;
  placeholder?: string;
}) {
  const c = theme.colors;
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.value === value);
  return (
    <View style={{ gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${current?.label ?? placeholder ?? "not set"}`}
        onPress={() => setOpen((was) => !was)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 12,
          minHeight: 36,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: open ? c.accent : c.border,
          backgroundColor: c.surface1,
        }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{title}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13, flexShrink: 1 }}>
            {current?.label ?? placeholder ?? "Not set"}
          </Text>
          <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={c.foregroundMuted} />
        </View>
      </Pressable>
      {open ? (
        <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: 8, overflow: "hidden" }}>
          {options.length === 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 12, padding: 10 }}>Nothing to choose from.</Text>
          ) : null}
          {options.map((option) => (
            <Pressable
              key={option.value}
              accessibilityRole="button"
              accessibilityLabel={`${title}: ${option.label}`}
              onPress={() => {
                onChange(option.value);
                setOpen(false);
              }}
              style={{
                paddingHorizontal: 12,
                minHeight: 32,
                justifyContent: "center",
                backgroundColor: option.value === value ? c.surface2 : c.surface0,
              }}
            >
              <Text style={{ color: c.foreground, fontSize: 13 }}>{option.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function ErrorText({ theme, children }: { theme: Theme; children: ReactNode }) {
  if (!children) return null;
  return <Text style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 17 }}>{children}</Text>;
}

export function Row({ children, gap = 8, wrap }: { children: ReactNode; gap?: number; wrap?: boolean }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap, flexWrap: wrap ? "wrap" : "nowrap" }}>{children}</View>;
}
