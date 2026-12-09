import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { commandForProjectScript } from "../projectScripts";
import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
  PROJECT_SCRIPT_KEYBINDING_INVALID_MESSAGE,
} from "./projectScriptKeybindings";

describe("projectScriptKeybindings", () => {
  it("can edit or delete a legacy script without a shortcut", () => {
    const command = commandForProjectScript("install-javascript-dependencies");
    expect(keybindingValueForCommand([], command)).toBeNull();
    expect(decodeProjectScriptKeybindingRule({ keybinding: null, command })).toBeNull();
    expect(() => decodeProjectScriptKeybindingRule({ keybinding: "mod+k", command })).toThrowError(
      PROJECT_SCRIPT_KEYBINDING_INVALID_MESSAGE,
    );
  });

  it("ignores conditional rules the script editors cannot edit or remove", () => {
    const command = "script.test.run" as const;
    expect(
      keybindingValueForCommand(
        compileResolvedKeybindingsConfig([
          { key: "mod+1", command },
          { key: "mod+2", command, when: "terminalFocus" },
        ]),
        command,
      ),
    ).toBe("mod+1");
    expect(
      keybindingValueForCommand(
        compileResolvedKeybindingsConfig([{ key: "mod+2", command, when: "false" }]),
        command,
      ),
    ).toBeNull();
  });
});
