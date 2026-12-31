import { useRef, useState } from "react";
import { T, plural, useGT } from "gt-react";

import { useDebouncedValue } from "../../state/queries";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { AnimatedHeight } from "../AnimatedHeight";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const DEFAULT_LIMIT_DAYS = 92;
const MAX_LIMIT_DAYS = 36500;

export function UsageHistoryRetentionControl({
  value,
  onChange,
}: {
  readonly value: number | "unlimited";
  readonly onChange: (value: number | "unlimited", onFailed: () => void) => void;
}) {
  const gt = useGT();
  const numericValue = typeof value === "number" ? value : null;
  const [draft, setDraft] = useState(numericValue);
  const [savedValue, setSavedValue] = useState(value);
  const [enabling, setEnabling] = useState<"draft" | "edited" | { days: number } | null>(null);
  const [held, setHeld] = useState(false);
  const [switchedOff, setSwitchedOff] = useState(false);
  const [edited, setEdited] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(numericValue);
    setEnabling(null);
    setHeld(false);
    setSwitchedOff(false);
  }
  const pending = typeof enabling === "object" ? enabling : null;
  const on = (numericValue !== null && !switchedOff) || enabling !== null;
  if (!on && edited) setEdited(false);
  const row = useRef<HTMLDivElement>(null);
  const refocusInput = useRef(false);
  const label = gt`Limit usage history`;

  const commit = (next: number) => {
    const days = Math.min(MAX_LIMIT_DAYS, Math.max(1, Math.round(next)));
    setDraft(days);
    setHeld(false);
    if (days === pending?.days) return;
    if (numericValue !== null) {
      onChange(days, () => setDraft((current) => (current === days ? numericValue : current)));
      return;
    }
    const submission = { days };
    setEnabling(submission);
    onChange(days, () => setEnabling((current) => (current === submission ? null : current)));
  };

  const switchOff = () => {
    setDraft(numericValue);
    setHeld(false);
    setEnabling(null);
    if (numericValue === null && pending === null) return;
    setSwitchedOff(true);
    onChange("unlimited", () => setSwitchedOff(false));
  };

  return (
    <div
      ref={row}
      className="flex items-center gap-3"
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        const untouched = enabling === "draft";
        if (untouched && event.target === event.target.ownerDocument.activeElement) return;
        if ((held || untouched) && draft !== null) commit(draft);
        else setEnabling((current) => (typeof current === "string" ? null : current));
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          (!held && !edited && typeof enabling !== "string")
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setDraft(pending?.days ?? numericValue);
        setHeld(false);
        setEdited(false);
        setEnabling((current) => (typeof current === "string" ? null : current));
        if (edited && typeof enabling !== "string") {
          refocusInput.current = event.target instanceof HTMLInputElement;
          setResetKey((current) => current + 1);
        }
      }}
    >
      {on ? (
        <NumberField
          key={resetKey}
          value={draft}
          min={1}
          max={MAX_LIMIT_DAYS}
          step={1}
          size="sm"
          className="w-auto"
          onValueChange={(next, { reason }) => {
            setDraft(next);
            if (reason === "input-paste") setEdited(true);
            setEnabling((current) => (current === "draft" ? "edited" : current));
          }}
          onValueCommitted={(next, { reason, event }) => {
            setEdited(false);
            if (next === null) setDraft(numericValue);
            else if (
              reason === "input-blur"
                ? event instanceof FocusEvent &&
                  event.relatedTarget instanceof Node &&
                  row.current?.contains(event.relatedTarget)
                : numericValue === null
            ) {
              setDraft(next);
              setHeld(true);
            } else commit(next);
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease ${{ label }}`} />
            <NumberFieldInput
              ref={(node) => {
                if (!node || !refocusInput.current) return;
                refocusInput.current = false;
                node.focus();
                node.select();
              }}
              aria-label={gt`${{ label }} in days`}
              autoFocus={numericValue === null}
              size={5}
              className="w-auto grow-0 text-right"
              onChange={() => {
                setHeld(false);
                setEnabling((current) => (current === "draft" ? "edited" : current));
                setEdited(true);
              }}
              onPaste={() => setHeld(false)}
              onBlur={() => setEdited(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  if (event.key === "Escape") event.stopPropagation();
                  return;
                }
                commitNumberFieldOnEnter(event);
              }}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              {gt`${plural({ count: draft ?? 0 }, { one: "day", other: "days" })}`}
            </span>
            <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
          </NumberFieldGroup>
        </NumberField>
      ) : (
        <span className="text-xs text-muted-foreground">
          <T>Keep all</T>
        </span>
      )}
      <Switch
        aria-label={label}
        checked={on}
        onMouseDown={(event) => event.preventDefault()}
        onCheckedChange={(enabled) => {
          if (enabled) {
            setDraft(DEFAULT_LIMIT_DAYS);
            setEnabling("draft");
          } else switchOff();
        }}
      />
    </div>
  );
}

/** Retention setting for the server's indexed token and cost history. */
export function UsageHistoryRetentionSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, targets } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["usageHistoryRetentionDays"]);
  const targetIdsKey = environmentIdsKey(targets.map((target) => target.environmentId).sort());
  const settledMixed = useDebouncedValue(`${targetIdsKey}:${mixed}`, 300);
  if (scope.kind === "project" || scope.kind === "checkout") return null;

  const status =
    targets.length > 1 && settledMixed === `${targetIdsKey}:true`
      ? gt`Mixed across selected machines`
      : undefined;

  return (
    <SettingsSection {...setting("storage-usage-history")}>
      <AnimatedHeight>
        <SettingsRow
          title={gt`Limit usage history`}
          status={status}
          settingKeys={["usageHistoryRetentionDays"]}
          description={gt`Keep all scanned token and cost history, or prune entries older than this many days. Widening this re-scans archived sessions.`}
          serverScoped
          control={
            <UsageHistoryRetentionControl
              value={scopedSettings.usageHistoryRetentionDays}
              onChange={(usageHistoryRetentionDays, onFailed) =>
                updateSettings({ usageHistoryRetentionDays }, { onFailed })
              }
            />
          }
        />
      </AnimatedHeight>
    </SettingsSection>
  );
}
