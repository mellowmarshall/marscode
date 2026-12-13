const MIN_HOST_IPC_FACTOR = 0.1;
const MAX_HOST_IPC_FACTOR = 10;

export function parseHostIpcFactor(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly ok: true; readonly factor: number } | { readonly ok: false; readonly error: string } {
  const raw = env.PLAYBOOK_HOST_IPC_FACTOR?.trim();
  if (!raw) return { ok: true, factor: 1 };
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_HOST_IPC_FACTOR || parsed > MAX_HOST_IPC_FACTOR) {
    return {
      ok: false,
      error: `PLAYBOOK_HOST_IPC_FACTOR '${raw}' must be a finite number in [${MIN_HOST_IPC_FACTOR}, ${MAX_HOST_IPC_FACTOR}] (§14.2)`,
    };
  }
  return { ok: true, factor: parsed };
}
