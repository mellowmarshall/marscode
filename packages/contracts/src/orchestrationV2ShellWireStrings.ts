import type { OrchestrationProjectShell } from "./orchestrationProject.ts";
import type { OrchestrationV2ThreadShell } from "./orchestrationV2.ts";

type JsonObject = { [key: string]: unknown };
type ThreadShellEncoded = typeof OrchestrationV2ThreadShell.Encoded;
type ProjectShellEncoded = typeof OrchestrationProjectShell.Encoded;

type StringFieldKey<T> = {
  readonly [K in keyof T]-?: string extends Extract<T[K], string> ? K : never;
}[keyof T];

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PROJECT_INTERN_KEYS: ReadonlyArray<StringFieldKey<ProjectShellEncoded>> = [
  "id",
  "workspaceRoot",
];
const THREAD_INTERN_KEYS: ReadonlyArray<StringFieldKey<ThreadShellEncoded>> = [
  "id",
  "projectId",
  "providerInstanceId",
  "branch",
  "worktreePath",
  "activeProviderThreadId",
  "latestRunId",
  "activeRunId",
];

function collectStrings(container: JsonObject, counts: Map<string, number>): void {
  const observe = (value: unknown) => {
    if (typeof value === "string" && value.length >= 2) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  };
  const observeModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return;
    observe(selection.instanceId);
    observe(selection.model);
  };
  const observeProject = (project: JsonObject) => {
    for (const key of PROJECT_INTERN_KEYS) observe(project[key]);
    observeModelSelection(project.defaultModelSelection);
  };
  const observeThread = (thread: JsonObject) => {
    for (const key of THREAD_INTERN_KEYS) observe(thread[key]);
    observeModelSelection(thread.modelSelection);
    if (isObject(thread.lineage)) {
      observe(thread.lineage.parentThreadId);
      observe(thread.lineage.rootThreadId);
    }
    if (Array.isArray(thread.providerInstanceHistory)) {
      for (const entry of thread.providerInstanceHistory) observe(entry);
    }
  };
  const observeCounts = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (isObject(entry)) observe(entry.projectId);
    }
  };

  if (Array.isArray(container.projects)) {
    for (const project of container.projects) if (isObject(project)) observeProject(project);
  }
  if (Array.isArray(container.threads)) {
    for (const thread of container.threads) if (isObject(thread)) observeThread(thread);
  }
  if (Array.isArray(container.archivedThreads)) {
    for (const thread of container.archivedThreads) if (isObject(thread)) observeThread(thread);
  }
  if (isObject(container.olderSettled)) {
    observeCounts(container.olderSettled.counts);
  }
  observeCounts(container.counts);
}

export function internSnapshotStrings(container: JsonObject): {
  readonly container: JsonObject;
  readonly ids: Array<string>;
} {
  const counts = new Map<string, number>();
  collectStrings(container, counts);

  const ids: Array<string> = [];
  const index = new Map<string, number>();
  const ref = (value: unknown) => {
    if (typeof value !== "string" || (counts.get(value) ?? 0) < 2) return value;
    let position = index.get(value);
    if (position === undefined) {
      position = ids.length;
      ids.push(value);
      index.set(value, position);
    }
    return position;
  };
  const internModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return selection;
    const instanceId = ref(selection.instanceId);
    const model = ref(selection.model);
    if (instanceId === selection.instanceId && model === selection.model) return selection;
    return { ...selection, instanceId, model };
  };
  const internProject = (project: JsonObject): JsonObject => {
    const out: JsonObject = { ...project };
    for (const key of PROJECT_INTERN_KEYS) {
      if (key in out) out[key] = ref(out[key]);
    }
    if ("defaultModelSelection" in out) {
      out.defaultModelSelection = internModelSelection(out.defaultModelSelection);
    }
    return out;
  };
  const internThread = (thread: JsonObject): JsonObject => {
    const out: JsonObject = { ...thread };
    for (const key of THREAD_INTERN_KEYS) {
      if (key in out) out[key] = ref(out[key]);
    }
    if ("modelSelection" in out) {
      out.modelSelection = internModelSelection(out.modelSelection);
    }
    if (isObject(out.lineage)) {
      const lineage: JsonObject = { ...out.lineage };
      if ("parentThreadId" in lineage) lineage.parentThreadId = ref(lineage.parentThreadId);
      if ("rootThreadId" in lineage) lineage.rootThreadId = ref(lineage.rootThreadId);
      out.lineage = lineage;
    }
    if (Array.isArray(out.providerInstanceHistory)) {
      out.providerInstanceHistory = out.providerInstanceHistory.map(ref);
    }
    return out;
  };
  const internCounts = (entries: ReadonlyArray<unknown>) =>
    entries.map((entry) =>
      isObject(entry) && "projectId" in entry
        ? { ...entry, projectId: ref(entry.projectId) }
        : entry,
    );

  const out: JsonObject = { ...container };
  if (Array.isArray(out.projects)) {
    out.projects = out.projects.map((project) =>
      isObject(project) ? internProject(project) : project,
    );
  }
  if (Array.isArray(out.threads)) {
    out.threads = out.threads.map((thread) => (isObject(thread) ? internThread(thread) : thread));
  }
  if (Array.isArray(out.archivedThreads)) {
    out.archivedThreads = out.archivedThreads.map((thread) =>
      isObject(thread) ? internThread(thread) : thread,
    );
  }
  if (isObject(out.olderSettled) && Array.isArray(out.olderSettled.counts)) {
    out.olderSettled = {
      ...out.olderSettled,
      counts: internCounts(out.olderSettled.counts),
    };
  }
  if (Array.isArray(out.counts)) {
    out.counts = internCounts(out.counts);
  }
  return { container: out, ids };
}

export function expandSnapshotStrings(container: JsonObject, ids: ReadonlyArray<unknown>): void {
  const resolve = (value: unknown): unknown => {
    if (typeof value !== "number") return value;
    return Number.isInteger(value) &&
      value >= 0 &&
      value < ids.length &&
      typeof ids[value] === "string"
      ? ids[value]
      : value;
  };
  const expandModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return;
    if ("instanceId" in selection) selection.instanceId = resolve(selection.instanceId);
    if ("model" in selection) selection.model = resolve(selection.model);
  };
  const expandProject = (project: JsonObject) => {
    for (const key of PROJECT_INTERN_KEYS) {
      if (key in project) project[key] = resolve(project[key]);
    }
    expandModelSelection(project.defaultModelSelection);
  };
  const expandThread = (thread: JsonObject) => {
    for (const key of THREAD_INTERN_KEYS) {
      if (key in thread) thread[key] = resolve(thread[key]);
    }
    expandModelSelection(thread.modelSelection);
    if (isObject(thread.lineage)) {
      if ("parentThreadId" in thread.lineage) {
        thread.lineage.parentThreadId = resolve(thread.lineage.parentThreadId);
      }
      if ("rootThreadId" in thread.lineage) {
        thread.lineage.rootThreadId = resolve(thread.lineage.rootThreadId);
      }
    }
    if (Array.isArray(thread.providerInstanceHistory)) {
      for (let i = 0; i < thread.providerInstanceHistory.length; i++) {
        thread.providerInstanceHistory[i] = resolve(thread.providerInstanceHistory[i]);
      }
    }
  };
  const expandCounts = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (isObject(entry) && "projectId" in entry) entry.projectId = resolve(entry.projectId);
    }
  };

  if (Array.isArray(container.projects)) {
    for (const project of container.projects) if (isObject(project)) expandProject(project);
  }
  if (Array.isArray(container.threads)) {
    for (const thread of container.threads) if (isObject(thread)) expandThread(thread);
  }
  if (Array.isArray(container.archivedThreads)) {
    for (const thread of container.archivedThreads) if (isObject(thread)) expandThread(thread);
  }
  if (isObject(container.olderSettled)) {
    expandCounts(container.olderSettled.counts);
  }
  expandCounts(container.counts);
}
