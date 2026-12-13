export interface ProofSummary {
  readonly name: string;
  readonly status: "covered" | "gap" | "unknown" | "not-applicable";
  readonly suite: string | null;
  readonly mode: "observe" | "required";
  readonly trigger: string | null;
  readonly reason: string | null;
  readonly requires: readonly string[];
}

export interface ProofRun {
  readonly head: string;
  readonly base: string;
  readonly source: "fresh" | "reused";
  readonly observations: readonly ProofSummary[];
}

export function proofObservations(output: string): ProofSummary[] {
  const rows: ProofSummary[] = [];
  const names = new Set<string>();
  const marker = "PLAYBOOK_PROOF ";
  if (!output.includes(marker)) return rows;
  for (const line of output.split("\n")) {
    const offset = line.indexOf(marker);
    if (
      offset < 0 ||
      line.length > 4096 ||
      !/^\s*(?:\+\s+[\d.]+\s+\|\s*)?$/.test(line.slice(0, offset))
    )
      continue;
    try {
      const row = JSON.parse(line.slice(offset + marker.length)) as Partial<ProofSummary>;
      const { name, status, suite, requires, mode, trigger, reason } = row;
      if (mode !== "observe" && mode !== "required") continue;
      if (trigger !== null && typeof trigger !== "string") continue;
      if (reason !== null && typeof reason !== "string") continue;
      if (typeof name !== "string" || !/^(resilience|optimization)\.[\w.-]+$/.test(name)) continue;
      if (
        status !== "covered" &&
        status !== "gap" &&
        status !== "unknown" &&
        status !== "not-applicable"
      )
        continue;
      if (status === "covered" ? typeof suite !== "string" || !/^\S+$/.test(suite) : suite !== null)
        continue;
      if (
        !Array.isArray(requires) ||
        !requires.length ||
        !requires.every((id) => typeof id === "string" && /^[\w.:-]+$/.test(id))
      )
        continue;
      if (names.has(name) || rows.length >= 128) return [];
      names.add(name);
      rows.push({ name, status, suite: suite ?? null, requires, mode, trigger, reason });
    } catch {
      continue;
    }
  }
  return rows;
}
