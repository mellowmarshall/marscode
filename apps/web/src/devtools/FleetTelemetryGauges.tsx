/** Selected-host telemetry gauges for the Fleet Console strip: CPU, memory, GPU, VRAM, and disks. */
import { useId } from "react";
import { useGT } from "gt-react";

import { formatBinaryBytes } from "../lib/formatBytes";
import type { MergedFleetHost } from "./devdeckTypes";

type GaugeTone = "warn" | "bad" | undefined;

interface GaugeSpec {
  readonly key: string;
  readonly label: string;
  readonly pct: number | null;
  readonly tone: GaugeTone;
  readonly sub: string;
  readonly history?: ReadonlyArray<number> | undefined;
  readonly testId?: string | undefined;
}

const SPARK_W = 120;
const SPARK_H = 24;
const NBSP = " ";

function finitePct(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function sharePct(used: number, total: number): number | null {
  return total > 0 ? Math.min(100, Math.round((used / total) * 100)) : null;
}

function gaugeTone(pct: number | null, warnAt: number): GaugeTone {
  if (pct === null) return undefined;
  if (pct >= 95) return "bad";
  return pct >= warnAt ? "warn" : undefined;
}

function diskShortLabel(
  mount: string | undefined,
  label: string | undefined,
  rootLabel: string,
): string {
  if (label && label.trim()) return label.trim();
  if (!mount || mount === "/") return rootLabel;
  const parts = mount.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? mount;
}

function AreaSparkline({ values }: { readonly values: ReadonlyArray<number> }) {
  const gradientId = `fd-spark-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const sample = values.slice(-48);
  const grid = <path data-fd="spark-grid" d={`M0 2H${SPARK_W}M0 12.5H${SPARK_W}`} />;
  const base = <path data-fd="spark-base" d={`M0 23.5H${SPARK_W}`} />;
  if (sample.length < 2) {
    return (
      <div data-fd="gauge-spark" aria-hidden>
        <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none">
          {grid}
          {base}
        </svg>
      </div>
    );
  }
  const max = Math.max(100, ...sample);
  const coords = sample.map((v, idx) => {
    const x = (idx / (sample.length - 1)) * SPARK_W;
    const clamped = Math.max(0, Math.min(max, v));
    const y = 23 - (clamped / max) * 20;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))] as const;
  });
  const linePath = coords.map(([x, y], idx) => `${idx === 0 ? "M" : "L"}${x} ${y}`).join(" ");
  const areaPath = `${linePath} L${SPARK_W} ${SPARK_H} L0 ${SPARK_H} Z`;
  const lastY = coords[coords.length - 1]?.[1] ?? 23;

  return (
    <div data-fd="gauge-spark" aria-hidden>
      <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop data-fd="spark-stop" offset="0" stopOpacity="0.34" />
            <stop data-fd="spark-stop" offset="1" stopOpacity="0" />
          </linearGradient>
        </defs>
        {grid}
        {base}
        <path data-fd="spark-area" d={areaPath} fill={`url(#${gradientId})`} stroke="none" />
        <path data-fd="spark-line" d={linePath} />
      </svg>
      <i data-fd="spark-dot" style={{ top: `${(lastY / SPARK_H) * 100}%` }} />
    </div>
  );
}

function GaugeToneSr({ tone }: { readonly tone: GaugeTone }) {
  const gt = useGT();
  if (tone === "bad") return <span className="sr-only">{gt("Critical: ")}</span>;
  if (tone === "warn") return <span className="sr-only">{gt("Warning: ")}</span>;
  return null;
}

function TelemetryGauge({ spec }: { readonly spec: GaugeSpec }) {
  return (
    <div data-fd="gauge" data-tone={spec.tone} data-testid={spec.testId}>
      <div data-fd="gauge-head">
        <div data-fd="gauge-top">
          <span data-fd="gauge-lbl">{spec.label}</span>
          <span data-fd="gauge-val">
            <GaugeToneSr tone={spec.tone} />
            {spec.pct !== null ? `${spec.pct}%` : "-"}
          </span>
        </div>
        <div data-fd="gauge-sub">{spec.sub}</div>
      </div>
      {spec.history ? (
        <AreaSparkline values={spec.history} />
      ) : (
        <div data-fd="bar" data-tone={spec.tone}>
          <i data-empty={!spec.pct} style={{ width: `${spec.pct ?? 0}%` }} />
        </div>
      )}
    </div>
  );
}

export function FleetTelemetryGauges({
  host,
  hasGpu,
}: {
  readonly host: MergedFleetHost;
  readonly hasGpu: boolean;
}) {
  const gt = useGT();
  const tel = host.telemetry;
  const load = typeof tel?.load1 === "number" && Number.isFinite(tel.load1) ? tel.load1 : null;
  const cpuPct = finitePct(tel?.cpu_pct);
  const memUsed = tel?.mem?.used ?? 0;
  const memTotal = tel?.mem?.total ?? 0;
  const memPct = sharePct(memUsed, memTotal);
  const gpu = tel?.gpu;
  const gpuPct = finitePct(gpu?.busy_pct);
  const vramUsed = gpu?.vram_used ?? 0;
  const vramTotal = gpu?.vram_total ?? 0;
  const vramPct = sharePct(vramUsed, vramTotal);

  const gauges: GaugeSpec[] = [
    {
      key: "cpu",
      label: gt("CPU"),
      pct: cpuPct,
      tone: gaugeTone(cpuPct, 85),
      sub:
        tel?.cpus && load !== null
          ? gt("{cpus}c · load {load}", { cpus: tel.cpus, load: load.toFixed(2) })
          : load !== null
            ? gt("load {load}", { load: load.toFixed(2) })
            : tel?.cpus
              ? gt("{cpus} cores", { cpus: tel.cpus })
              : NBSP,
      history: tel?.cpu_hist ?? [],
    },
    {
      key: "mem",
      label: gt("Mem"),
      pct: memPct,
      tone: gaugeTone(memPct, 80),
      sub: memTotal > 0 ? `${formatBinaryBytes(memUsed)} / ${formatBinaryBytes(memTotal)}` : NBSP,
    },
  ];

  if (hasGpu) {
    gauges.push({
      key: "gpu",
      label: gt("GPU"),
      pct: gpuPct,
      tone: gaugeTone(gpuPct, 85),
      sub: gpuPct !== null ? gt("compute load") : NBSP,
      history: gpu?.busy_hist ?? [],
      testId: "host-gpu-gauge",
    });
    if (vramTotal > 0) {
      gauges.push({
        key: "vram",
        label: gt("VRAM"),
        pct: vramPct,
        tone: gaugeTone(vramPct, 80),
        sub: `${formatBinaryBytes(vramUsed)} / ${formatBinaryBytes(vramTotal)}`,
        testId: "host-vram-gauge",
      });
    }
  }

  for (const disk of (tel?.disks ?? []).slice(0, 4)) {
    const total = disk.total ?? 0;
    const used = disk.used ?? 0;
    const pct = sharePct(used, total);
    gauges.push({
      key: `disk:${disk.mount || disk.label || "/"}`,
      label: diskShortLabel(disk.mount, disk.label, gt("Root")),
      pct,
      tone: gaugeTone(pct, 80),
      sub:
        total > 0
          ? gt("{free} free", { free: formatBinaryBytes(Math.max(0, total - used)) })
          : NBSP,
    });
  }

  return (
    <div data-fd="gauges" data-count={gauges.length}>
      {gauges.map((spec) => (
        <TelemetryGauge key={spec.key} spec={spec} />
      ))}
    </div>
  );
}
