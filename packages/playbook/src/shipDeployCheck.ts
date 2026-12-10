// @effect-diagnostics nodeBuiltinImport:off - Static check requiring ship_deploy* declarations in .tree-guard.conf for live hosted fleet apps.
import { parseConf, readWorktreeFile } from "./git.ts";
import { failed, type CheckResult } from "./result.ts";
import { isRecord } from "./strictJson.ts";

const TREE_GUARD = ".tree-guard.conf";

const HOSTED_CLOUD_PROVIDERS = new Set([
  "fly",
  "cloudflare",
  "vercel",
  "hetzner",
  "railway",
  "render",
  "aws",
  "gcp",
  "digitalocean",
]);

const NON_LIVE_STATUSES = new Set(["planned", "defined", "retired"]);

const DEPLOY_DECLARATION_KEYS = [
  "ship_deploy",
  "ship_deploy_test",
  "ship_deploy_prod",
  "ship_post_merge",
] as const;

function fleetExceptionSubjects(settings: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  const out = new Set<string>();
  const raw = settings.exceptions;
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!isRecord(item) || typeof item.subject !== "string") continue;
    const subject = item.subject.trim().toLowerCase();
    if (subject) out.add(subject);
  }
  return out;
}

function fleetShapeRelPath(settings: Readonly<Record<string, unknown>>): string {
  return typeof settings.file === "string" && settings.file.trim()
    ? settings.file.trim()
    : "fleet-shape.json";
}

function findUncoveredHostedApps(
  shapeText: string,
  exemptSubjects: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (exemptSubjects.has("ship-deploy:*")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(shapeText);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.apps)) return [];

  const uncovered: string[] = [];
  for (const [appKey, rawApp] of Object.entries(parsed.apps)) {
    if (!isRecord(rawApp)) continue;
    const status = typeof rawApp.status === "string" ? rawApp.status.trim().toLowerCase() : "";
    if (NON_LIVE_STATUSES.has(status)) continue;

    let provider = typeof rawApp.provider === "string" ? rawApp.provider.trim().toLowerCase() : "";
    if (!provider && isRecord(rawApp.fly)) {
      provider = "fly";
    }
    if (!HOSTED_CLOUD_PROVIDERS.has(provider)) continue;

    const normalizedKey = appKey.trim().toLowerCase();
    if (exemptSubjects.has(`ship-deploy:${normalizedKey}`)) continue;
    uncovered.push(appKey.trim());
  }
  return uncovered.toSorted();
}

function hasShipDeployDeclaration(confText: string): boolean {
  const conf = parseConf(confText);
  return DEPLOY_DECLARATION_KEYS.some((key) =>
    (conf[key] ?? []).some((val) => val.trim().length > 0),
  );
}

/**
 * Verifies that any repo with `.tree-guard.conf` and ≥1 live hosted cloud app in `fleet-shape.json`
 * declares at least one `ship_deploy*` (or `ship_post_merge`) step, unless exempted via
 * `contracts.fleet.exceptions` (`subject: "ship-deploy:<app>"` or `"ship-deploy:*"`).
 *
 * Returns `null` when not applicable or passing so existing fleet check reports stay unchanged.
 */
export function checkShipDeployDeclaration(
  root: string,
  fleetSettings: Readonly<Record<string, unknown>>,
): CheckResult | null {
  const confText = readWorktreeFile(root, TREE_GUARD);
  if (confText === null) return null;

  const shapeFile = fleetShapeRelPath(fleetSettings);
  const shapeText = readWorktreeFile(root, shapeFile);
  if (shapeText === null) return null;

  const exempt = fleetExceptionSubjects(fleetSettings);
  const uncovered = findUncoveredHostedApps(shapeText, exempt);
  if (uncovered.length === 0) return null;

  if (hasShipDeployDeclaration(confText)) return null;

  const preview =
    uncovered.length <= 4
      ? uncovered.join(", ")
      : `${uncovered.slice(0, 4).join(", ")} (+${uncovered.length - 4} more)`;
  return failed(
    "ship-deploy",
    `live hosted app(s) (${preview}) in ${shapeFile} have no ship_deploy* declaration in ${TREE_GUARD}`,
    {
      files: [TREE_GUARD, shapeFile],
      errors: uncovered.map(
        (app) =>
          `${app}: declared as a live hosted app in ${shapeFile} without ship_deploy* in ${TREE_GUARD}`,
      ),
      fix:
        `declare ship_deploy, ship_deploy_test, or ship_deploy_prod in ${TREE_GUARD}, ` +
        `or add a scoped contracts.fleet.exceptions entry with subject "ship-deploy:<app>" (or "ship-deploy:*") in playbook.json`,
    },
  );
}
