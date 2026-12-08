import { useAtomValue } from "@effect/atom-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { T } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { ProjectPinButton } from "../ProjectPinButton";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

export interface SettingsScopeOption {
  value: string;
  label: string;
  secondary?: string;
  icon?: ReactNode;
  offline?: boolean;
  pin?: {
    readonly name: string;
    readonly pinned: boolean;
    readonly onToggle: () => void;
  };
}

function ScopeOptionLabel({
  option,
  pinShortcutLabel,
}: {
  option: SettingsScopeOption;
  pinShortcutLabel: string | null;
}) {
  return (
    <>
      {option.icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{option.label}</span>
        {option.secondary ? (
          <span className="block truncate text-xs text-muted-foreground">{option.secondary}</span>
        ) : null}
      </span>
      {option.offline ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          <T>Offline</T>
        </span>
      ) : null}
      {option.pin ? (
        <ProjectPinButton
          name={option.pin.name}
          pinned={option.pin.pinned}
          shortcutLabel={pinShortcutLabel}
          onToggle={option.pin.onToggle}
        />
      ) : null}
    </>
  );
}

export function SettingsScopeMenu({
  ariaLabel,
  icon,
  label,
  value,
  options,
  allOption,
  searchLabel,
  onChange,
}: {
  ariaLabel: string;
  icon: ReactNode;
  label: string;
  value: string;
  options: SettingsScopeOption[];
  allOption: SettingsScopeOption | null;
  searchLabel: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedOptions = useOrderWhileOpen(options, (option) => option.value, open);
  const Trigger = orderedOptions.length > 6 ? ComboboxTrigger : MenuTrigger;
  const trigger = (
    <Trigger
      aria-label={`${ariaLabel}: ${label}`}
      render={<Button variant="outline" size="sm" />}
      className="min-w-0 max-w-72"
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <ChevronDownIcon
        aria-hidden
        strokeWidth={1.75}
        className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70"
      />
    </Trigger>
  );
  const choices = allOption ? [allOption, ...orderedOptions] : orderedOptions;
  if (orderedOptions.length > 6) {
    const needle = query.trim().toLowerCase();
    const filteredItems = choices.filter((option) =>
      `${option.label} ${option.secondary ?? ""} ${option.value}`.toLowerCase().includes(needle),
    );
    return (
      <Combobox
        items={choices}
        filteredItems={filteredItems}
        filter={null}
        autoHighlight
        open={open}
        itemToStringLabel={(option) => option.label}
        isItemEqualToValue={(a, b) => a.value === b.value}
        value={choices.find((option) => option.value === value) ?? null}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
        onValueChange={(option) => {
          if (option) onChange(option.value);
        }}
      >
        {trigger}
        <ComboboxPopup
          align="start"
          className="w-80"
          onKeyDown={(event) =>
            handleHighlightedPinKeyDown(
              event,
              keybindings,
              orderedOptions,
              (option) => option.value,
              (option) => option.pin?.onToggle(),
            )
          }
        >
          <ComboboxSearchInput
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ComboboxEmpty>
            <T>No matches found.</T>
          </ComboboxEmpty>
          <ComboboxList>
            {(option: SettingsScopeOption) => {
              const optionIndex =
                needle.length === 0
                  ? orderedOptions.findIndex((candidate) => candidate.value === option.value)
                  : -1;
              const showPinnedBreak =
                optionIndex > 0 &&
                isPinnedSectionBoundary(
                  orderedOptions,
                  optionIndex,
                  (candidate) => candidate.pin?.pinned === true,
                );
              return (
                <Fragment key={option.value}>
                  {showPinnedBreak ? (
                    <div aria-hidden="true" className="mx-2 my-1 h-px bg-border" />
                  ) : null}
                  <ComboboxItem
                    value={option}
                    data-pin-item-id={option.pin ? option.value : undefined}
                  >
                    <ScopeOptionLabel option={option} pinShortcutLabel={pinShortcutLabel} />
                    {option.value === value ? (
                      <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                    ) : null}
                  </ComboboxItem>
                </Fragment>
              );
            }}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
    );
  }
  return (
    <Menu open={open} onOpenChange={setOpen}>
      {trigger}
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedOptions,
            (option) => option.value,
            (option) => option.pin?.onToggle(),
          )
        }
      >
        <div className="w-72 max-w-full">
          <MenuRadioGroup
            value={value}
            onValueChange={(next) => {
              if (typeof next === "string") onChange(next);
            }}
          >
            {choices.map((option, index) => {
              const optionIndex = allOption ? index - 1 : index;
              const showPinnedBreak =
                optionIndex > 0 &&
                isPinnedSectionBoundary(
                  orderedOptions,
                  optionIndex,
                  (candidate) => candidate.pin?.pinned === true,
                );
              return (
                <Fragment key={option.value}>
                  {showPinnedBreak ? <MenuSeparator /> : null}
                  <MenuRadioItem
                    value={option.value}
                    data-pin-item-id={option.pin ? option.value : undefined}
                    closeOnClick
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ScopeOptionLabel option={option} pinShortcutLabel={pinShortcutLabel} />
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                  {index === 0 && allOption ? <MenuSeparator /> : null}
                </Fragment>
              );
            })}
          </MenuRadioGroup>
        </div>
      </MenuPopup>
    </Menu>
  );
}
