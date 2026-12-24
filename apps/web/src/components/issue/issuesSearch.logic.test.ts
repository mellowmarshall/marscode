import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { issueListTargets, issuesSearchFromUrl, mergeIssuesSearch } from "./issuesSearch.logic";

describe("issueListTargets", () => {
  it("leaves hidden projects out and skips an environment with every project hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const projects = [
      { environmentId: laptop, id: ProjectId.make("web") },
      { environmentId: laptop, id: ProjectId.make("api") },
      { environmentId: vps, id: ProjectId.make("docs") },
    ];
    const input = { state: "open" } as const;
    const hidden = [
      [laptop, ProjectId.make("api")],
      [laptop, ProjectId.make("removed")],
      [vps, ProjectId.make("docs")],
    ] as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api"] } },
    ]);
    // Before the project list loads, the saved choice still leaves its projects out.
    expect(issueListTargets([laptop, vps], [], hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api", "removed"] } },
      { environmentId: vps, input: { state: "open", excludeProjectIds: ["docs"] } },
    ]);
    expect(issueListTargets([laptop, vps], projects, undefined, input)).toEqual([
      { environmentId: laptop, input },
      { environmentId: vps, input },
    ]);
  });

  it("preserves and clears view=ship-queue and shipEnv in mergeIssuesSearch", () => {
    const base = issuesSearchFromUrl({});
    const remoteEnv = EnvironmentId.make("remote-1");
    const toShip = mergeIssuesSearch(base, { view: "ship-queue", shipEnv: remoteEnv });
    expect(toShip.view).toBe("ship-queue");
    expect(toShip.shipEnv).toBe(remoteEnv);
    expect(mergeIssuesSearch(toShip, { q: "exp" })).toMatchObject({
      view: "ship-queue",
      shipEnv: remoteEnv,
    });
    expect(mergeIssuesSearch(toShip, { view: undefined }).view).toBeUndefined();
    expect(issuesSearchFromUrl({ view: "ship-queue", shipEnv: "remote-1" }).shipEnv).toBe(
      remoteEnv,
    );
  });
});
