const SETTING_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export const PLAYBOOK_CI_KEYS: Readonly<Record<string, string>> = {
  tools: "ship_ci_tool",
  services: "ship_ci_service",
  secrets: "ship_ci_secret",
  paths: "ship_ci_path",
  evidence: "ship_ci_evidence",
  settings: "ship_ci_setting",
  doppler: "ship_ci_doppler",
  arch: "ship_ci_arch",
};

const PLAYBOOK_CI_STANDARDS_KEYS = new Set([
  "none",
  "parallel",
  "select",
  "full",
  "always",
  "adaptive",
  "planner",
  "probes",
  "proofs",
  "granularThresholdMs",
  "maxTier1Ms",
  "maxTier2Ms",
  "maxTier3Ms",
  "exceptions",
]);

export function parsePlaybookCiBlock(
  ci: unknown,
):
  | { readonly ok: true; readonly entries: ReadonlyArray<readonly [string, string]> }
  | { readonly ok: false; readonly warning: string } {
  if (!ci || typeof ci !== "object" || Array.isArray(ci)) {
    return { ok: false, warning: "playbook.json=ci is not an object" };
  }
  const obj = ci as Record<string, unknown>;
  const extra = Object.keys(obj)
    .filter((k) => !(k in PLAYBOOK_CI_KEYS) && !PLAYBOOK_CI_STANDARDS_KEYS.has(k))
    .toSorted();
  if (extra.length > 0) {
    return {
      ok: false,
      warning: `playbook.json=ci has unknown key ${extra.join(", ")} (allowed: ${[...Object.keys(PLAYBOOK_CI_KEYS), ...PLAYBOOK_CI_STANDARDS_KEYS].join(", ")})`,
    };
  }
  const entries: Array<readonly [string, string]> = [];
  for (const [k, confKey] of Object.entries(PLAYBOOK_CI_KEYS)) {
    const raw = obj[k];
    if (raw === undefined) continue;
    if (k === "evidence" && typeof raw === "string") continue;
    if (k === "settings") {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, warning: "playbook.json=ci.settings is not an object of tool lists" };
      }
      for (const [name, list] of Object.entries(raw as Record<string, unknown>)) {
        if (
          !SETTING_NAME_RE.test(name) ||
          !Array.isArray(list) ||
          list.length === 0 ||
          !list.every((x) => typeof x === "string" && x.trim().length > 0 && !x.includes("\n"))
        ) {
          return {
            ok: false,
            warning: `playbook.json=ci.settings ${JSON.stringify(name)} is not NAME (a-z, 0-9 and -) with one tool or more`,
          };
        }
        for (const spec of list as string[]) {
          entries.push([confKey, `${name} ${spec.trim()}`]);
        }
      }
      continue;
    }
    if (
      !Array.isArray(raw) ||
      !raw.every((x) => typeof x === "string" && x.trim().length > 0 && !x.includes("\n"))
    ) {
      return { ok: false, warning: `playbook.json=ci.${k} is not a list of strings` };
    }
    for (const item of raw as string[]) entries.push([confKey, item.trim()]);
  }
  return { ok: true, entries };
}
