import type {
  KeybindingShortcut,
  KeybindingWhenNode,
  ResolvedKeybindingRule,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";

import { DEFAULT_RESOLVED_KEYBINDINGS, mergeWithDefaultKeybindings } from "./keybindings.ts";

export function resolveShortcutForComposerModifier(
  binding: ResolvedKeybindingRule,
  composerRequiresModifier: boolean,
): KeybindingShortcut {
  const { shortcut } = binding;
  // Resolve persisted Mod+Enter against send preference without rewriting saved shortcuts.
  if (
    composerRequiresModifier &&
    (binding.command === "composer.sendAlternate" ||
      binding.command === "composer.sendBackground" ||
      binding.command === "composer.sendAndNextThread") &&
    shortcut.key === "enter" &&
    shortcut.modKey &&
    !shortcut.metaKey &&
    !shortcut.ctrlKey &&
    !shortcut.altKey &&
    !shortcut.shiftKey
  ) {
    return { ...shortcut, shiftKey: true };
  }
  return shortcut;
}

function sameWhenAst(
  left: KeybindingWhenNode | undefined,
  right: KeybindingWhenNode | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.type !== right.type) return false;
  switch (left.type) {
    case "identifier":
      return right.type === "identifier" && left.name === right.name;
    case "not":
      return right.type === "not" && sameWhenAst(left.node, right.node);
    case "and":
      return (
        right.type === "and" &&
        sameWhenAst(left.left, right.left) &&
        sameWhenAst(left.right, right.right)
      );
    case "or":
      return (
        right.type === "or" &&
        sameWhenAst(left.left, right.left) &&
        sameWhenAst(left.right, right.right)
      );
  }
}

function sameResolvedKeybindingRule(
  left: ResolvedKeybindingRule,
  right: ResolvedKeybindingRule,
): boolean {
  return (
    left.command === right.command &&
    left.shortcut.key === right.shortcut.key &&
    left.shortcut.metaKey === right.shortcut.metaKey &&
    left.shortcut.ctrlKey === right.shortcut.ctrlKey &&
    left.shortcut.shiftKey === right.shortcut.shiftKey &&
    left.shortcut.altKey === right.shortcut.altKey &&
    left.shortcut.modKey === right.shortcut.modKey &&
    sameWhenAst(left.whenAst, right.whenAst)
  );
}

function sameResolvedKeybindingList(
  left: ReadonlyArray<ResolvedKeybindingRule>,
  right: ReadonlyArray<ResolvedKeybindingRule>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameResolvedKeybindingRule(left[index]!, right[index]!)) return false;
  }
  return true;
}

function groupByCommand(
  bindings: ReadonlyArray<ResolvedKeybindingRule>,
): Map<string, Array<ResolvedKeybindingRule>> {
  const grouped = new Map<string, Array<ResolvedKeybindingRule>>();
  for (const binding of bindings) {
    const entries = grouped.get(binding.command);
    if (entries) {
      entries.push(binding);
    } else {
      grouped.set(binding.command, [binding]);
    }
  }
  return grouped;
}

// Group by modifiers only: resolveEventKeys can match one event to distinct key strings (e.g. "ü"/"[", "!"/"1").
function shortcutModifierKey(shortcut: KeybindingShortcut, isMac: boolean): string {
  const meta = shortcut.metaKey || (isMac && shortcut.modKey);
  const ctrl = shortcut.ctrlKey || (!isMac && shortcut.modKey);
  return `${meta ? 1 : 0}|${ctrl ? 1 : 0}|${shortcut.shiftKey ? 1 : 0}|${shortcut.altKey ? 1 : 0}`;
}

function groupByShortcutModifiers(
  bindings: ReadonlyArray<ResolvedKeybindingRule>,
  isMac: boolean,
  composerRequiresModifier: boolean,
): Map<string, Array<ResolvedKeybindingRule>> {
  const grouped = new Map<string, Array<ResolvedKeybindingRule>>();
  for (const binding of bindings) {
    const modifiers = shortcutModifierKey(
      resolveShortcutForComposerModifier(binding, composerRequiresModifier),
      isMac,
    );
    const entries = grouped.get(modifiers);
    if (entries) {
      entries.push(binding);
    } else {
      grouped.set(modifiers, [binding]);
    }
  }
  return grouped;
}

function sameGroupedRules(
  left: ReadonlyMap<string, ReadonlyArray<ResolvedKeybindingRule>>,
  right: ReadonlyMap<string, ReadonlyArray<ResolvedKeybindingRule>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, leftEntries] of left) {
    const rightEntries = right.get(key);
    if (rightEntries === undefined || !sameResolvedKeybindingList(leftEntries, rightEntries)) {
      return false;
    }
  }
  return true;
}

const DEFAULT_KEYBINDINGS_BY_COMMAND: ReadonlyMap<
  string,
  ReadonlyArray<ResolvedKeybindingRule>
> = groupByCommand(DEFAULT_RESOLVED_KEYBINDINGS);

/**
 * Strips commands whose resolved rules match `DEFAULT_RESOLVED_KEYBINDINGS` so wire payloads
 * carry only overrides; falls back to `resolved` if re-merging would alter shortcut precedence.
 */
export function extractKeybindingOverrides(
  resolved: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  const resolvedByCommand = groupByCommand(resolved);
  const overriddenCommands = new Set<string>();
  for (const [command, bindings] of resolvedByCommand) {
    const defaults = DEFAULT_KEYBINDINGS_BY_COMMAND.get(command);
    if (defaults === undefined || !sameResolvedKeybindingList(bindings, defaults)) {
      overriddenCommands.add(command);
    }
  }
  if (overriddenCommands.size === 0 && resolved.length === DEFAULT_RESOLVED_KEYBINDINGS.length) {
    if (sameResolvedKeybindingList(resolved, DEFAULT_RESOLVED_KEYBINDINGS)) {
      return [];
    }
  }
  const overrides = resolved.filter((binding) => overriddenCommands.has(binding.command));
  if (overrides.length >= resolved.length) {
    return resolved;
  }
  const merged = mergeWithDefaultKeybindings(overrides);
  if (
    merged.length === resolved.length &&
    sameGroupedRules(groupByCommand(merged), resolvedByCommand) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, true, false),
      groupByShortcutModifiers(resolved, true, false),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, true, true),
      groupByShortcutModifiers(resolved, true, true),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, false, false),
      groupByShortcutModifiers(resolved, false, false),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, false, true),
      groupByShortcutModifiers(resolved, false, true),
    )
  ) {
    return overrides;
  }
  return resolved;
}
