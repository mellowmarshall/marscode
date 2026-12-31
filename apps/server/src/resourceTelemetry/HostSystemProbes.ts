// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Context from "effect/Context";

export interface HostCpuSample {
  readonly times: {
    readonly user: number;
    readonly nice: number;
    readonly sys: number;
    readonly idle: number;
    readonly irq: number;
  };
}

export interface HostStatfsSample {
  readonly blocks: number;
  readonly bsize: number;
  readonly frsize?: number;
  readonly bavail: number;
}

export const HostSystemProbes = Context.Reference<{
  readonly statfs: (path: string) => Promise<HostStatfsSample>;
  readonly realpath: (path: string) => Promise<string>;
  readonly cpus: () => ReadonlyArray<HostCpuSample>;
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
}>("t3/resourceTelemetry/HostResources/HostSystemProbes", {
  defaultValue: () => ({
    statfs: (path) => NodeFSP.statfs(path),
    realpath: (path) => NodeFSP.realpath(path),
    cpus: () => NodeOS.cpus(),
    totalmem: () => NodeOS.totalmem(),
    freemem: () => NodeOS.freemem(),
    loadavg: () => NodeOS.loadavg(),
    availableParallelism: () => NodeOS.availableParallelism(),
  }),
});
