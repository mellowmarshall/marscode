import { describe, expect, it } from "vite-plus/test";

import { splitShellCommands } from "./mrpShellWords";
import { findMrpTargets, matchRunForHint, workEntriesMrpTargets } from "./mrpTimelineCommand";
import type { MrpRunSummary } from "./mrpTypes";

function run(overrides: Partial<MrpRunSummary>): MrpRunSummary {
  return {
    runId: "run-x",
    name: "x",
    group: null,
    status: "idle",
    updatedAtMs: 1,
    sizeBytes: 1,
    latestStep: null,
    latestMetrics: {},
    totalSteps: null,
    ...overrides,
  };
}

describe("splitShellCommands", () => {
  it("splits chains and pipes while keeping quoted operators intact", () => {
    expect(splitShellCommands(`cd a && echo "x && y" | tee 'l;og' ; ls\nmrp train`)).toEqual([
      ["cd", "a"],
      ["echo", "x && y"],
      ["tee", "l;og"],
      ["ls"],
      ["mrp", "train"],
    ]);
  });

  it("drops redirect targets and skips heredoc bodies", () => {
    expect(splitShellCommands("mrp watch-metrics > out.txt 2>&1")).toEqual([
      ["mrp", "watch-metrics"],
    ]);
    expect(
      splitShellCommands(
        "cat > run.sh <<'EOF'\nuv run mrp train -o runs/a\nEOF\nmrp train -o runs/b",
      ),
    ).toEqual([["cat"], ["mrp", "train", "-o", "runs/b"]]);
    expect(splitShellCommands("cat <<-END\n\tmrp watch-metrics runs/x\n\tEND")).toEqual([["cat"]]);
  });
});

describe("findMrpTargets", () => {
  it("detects mrp train with run and card hints", () => {
    expect(
      findMrpTargets("mrp train --output-dir runs/exp/run-1/ --model-card cards/m.json -R r.json"),
    ).toEqual([{ verb: "train", runHint: "runs/exp/run-1", cardHint: "cards/m.json" }]);
    expect(findMrpTargets("mrp train --run_id=abc")).toEqual([
      { verb: "train", runHint: "abc", cardHint: null },
    ]);
    expect(findMrpTargets("mrp train -o out/run-2/metrics.jsonl")).toEqual([
      { verb: "train", runHint: "out/run-2", cardHint: null },
    ]);
  });

  it("detects python module invocations and wrappers", () => {
    expect(findMrpTargets("python -m mrp.cli train --output-dir runs/a")).toEqual([
      { verb: "train", runHint: "runs/a", cardHint: null },
    ]);
    expect(findMrpTargets("CUDA_VISIBLE_DEVICES=0 nohup python3 -u -m mrp train")).toEqual([
      { verb: "train", runHint: null, cardHint: null },
    ]);
    expect(
      findMrpTargets(
        "cerno watch --monitor --log /tmp/t.log -- timeout 2h uv run --frozen mrp train --run-dir=runs/b",
      ),
    ).toEqual([{ verb: "train", runHint: "runs/b", cardHint: null }]);
    expect(findMrpTargets(`bash -lc "cd x && mrp train --output_dir runs/c"`)).toEqual([
      { verb: "train", runHint: "runs/c", cardHint: null },
    ]);
  });

  it("detects watch-metrics with and without a path", () => {
    expect(
      findMrpTargets("mrp watch-metrics --tail 12 --once runs/exp/run-1/metrics.jsonl"),
    ).toEqual([{ verb: "watch-metrics", runHint: "runs/exp/run-1", cardHint: null }]);
    expect(findMrpTargets("mrp watch-metrics --interval 2 --no-color")).toEqual([
      { verb: "watch-metrics", runHint: null, cardHint: null },
    ]);
    expect(findMrpTargets("mrp-metrics --columns loss,lr runs/d")).toEqual([
      { verb: "watch-metrics", runHint: "runs/d", cardHint: null },
    ]);
    expect(findMrpTargets("python -m mrp watch-metrics --max-columns 8 runs/e/")).toEqual([
      { verb: "watch-metrics", runHint: "runs/e", cardHint: null },
    ]);
  });

  it("detects mrp card with an optional card hint", () => {
    expect(findMrpTargets("mrp card show cards/model.json")).toEqual([
      { verb: "card", runHint: null, cardHint: "cards/model.json" },
    ]);
    expect(findMrpTargets("mrp card list")).toEqual([
      { verb: "card", runHint: null, cardHint: null },
    ]);
    expect(findMrpTargets("python3 -m mrp.cli card validate --format json data-v1")).toEqual([
      { verb: "card", runHint: null, cardHint: "data-v1" },
    ]);
  });

  it("ignores commands that only mention mrp", () => {
    for (const command of [
      "grep mrp train.log",
      `rg "mrp train" src`,
      "echo mrp train",
      "cat src/mrp/cli.py",
      `git commit -m "mrp train"`,
      "python -m pytest tests/mrp",
      "python train.py -m mrp train",
      "cat > run.sh <<'EOF'\nuv run mrp train -o runs/a\nEOF",
      "mrp --help",
      "ls runs/mrp",
    ]) {
      expect(findMrpTargets(command), command).toEqual([]);
    }
  });
});

describe("findMrpTargets generic run commands", () => {
  it("emits matched-only targets for training, sync, and tail commands", () => {
    const watch = (runHint: string) => ({
      verb: "watch-metrics",
      runHint,
      cardHint: null,
      onlyWhenMatched: true,
    });
    expect(
      findMrpTargets(
        "uv run python -m trainer.pipeline --out-dir /storage/ml-repo/proj/runs/exp_v2",
      ),
    ).toEqual([
      {
        verb: "train",
        runHint: "/storage/ml-repo/proj/runs/exp_v2",
        cardHint: null,
        onlyWhenMatched: true,
      },
    ]);
    expect(findMrpTargets("torchrun --nproc_per_node 2 main.py --run_dir=runs/variant_a")).toEqual([
      { verb: "train", runHint: "runs/variant_a", cardHint: null, onlyWhenMatched: true },
    ]);
    expect(findMrpTargets("python hb.py --local-dir /storage/ml-repo/proj/runs/exp_v2/")).toEqual([
      watch("/storage/ml-repo/proj/runs/exp_v2"),
    ]);
    expect(
      findMrpTargets("tail -f /storage/ml-repo/proj/runs/exp_v2/variant_a/metrics.jsonl"),
    ).toEqual([watch("/storage/ml-repo/proj/runs/exp_v2/variant_a")]);
    expect(findMrpTargets(`bash -lc "cd x && python sync.py --log_dir runs/b"`)).toEqual([
      watch("runs/b"),
    ]);
  });

  it("keeps explicit mrp targets unflagged and ignores unrelated or heredoc commands", () => {
    expect(findMrpTargets("mrp train --output-dir runs/a")).toEqual([
      { verb: "train", runHint: "runs/a", cardHint: null },
    ]);
    for (const command of [
      "python train.py --epochs 3",
      "python -m pytest tests --out-dir",
      "ls runs/exp_v2",
      "echo $OUT --output-dir $RUN_DIR",
      "cat > run.sh <<'EOF'\npython train.py --out-dir runs/a\ntail -f runs/a/metrics.jsonl\nEOF",
    ]) {
      expect(findMrpTargets(command), command).toEqual([]);
    }
  });
});

describe("workEntriesMrpTargets", () => {
  it("dedupes by verb and hints, keeps order, and caps at three", () => {
    const entries = [
      { command: "mrp train --output-dir runs/a" },
      { command: "ls", rawCommand: "ls" },
      { command: "mrp train --output-dir runs/a/" },
      { command: "mrp watch-metrics runs/a && mrp card show m" },
      { command: "mrp watch-metrics runs/b" },
    ];
    expect(workEntriesMrpTargets(entries)).toEqual([
      { verb: "train", runHint: "runs/a", cardHint: null },
      { verb: "watch-metrics", runHint: "runs/a", cardHint: null },
      { verb: "card", runHint: null, cardHint: "m" },
    ]);
  });
});

describe("matchRunForHint", () => {
  const runs = [
    run({ runId: "exp.run-1-aaa", name: "run-1", group: "exp", updatedAtMs: 5 }),
    run({ runId: "other.run-1-bbb", name: "run-1", group: "other", updatedAtMs: 9 }),
    run({ runId: "solo-ccc", name: "solo", status: "live", updatedAtMs: 2 }),
    run({ runId: "ws-ddd", name: "ws", inWorkspace: true, updatedAtMs: 3 }),
  ];

  it("matches explicit hints by id, name, group suffix, then basename", () => {
    expect(matchRunForHint(runs, "solo-ccc")?.runId).toBe("solo-ccc");
    expect(matchRunForHint(runs, "solo")?.runId).toBe("solo-ccc");
    expect(matchRunForHint(runs, "runs/other/run-1/metrics.jsonl")?.runId).toBe("other.run-1-bbb");
    expect(matchRunForHint(runs, "/abs/somewhere/solo/")?.runId).toBe("solo-ccc");
    // Ambiguous name/basename picks the newest/live candidate rather than arbitrary list order (m6).
    expect(matchRunForHint(runs, "run-1")?.runId).toBe("other.run-1-bbb");
    expect(matchRunForHint(runs, "runs/missing")).toBeNull();
  });

  it("matches an experiment parent dir to its live or newest variant group", () => {
    const variants = [
      run({ runId: "a", name: "variant_a", group: "proj/exp_v2", updatedAtMs: 4 }),
      run({ runId: "b", name: "variant_b", group: "proj/exp_v2", status: "live", updatedAtMs: 2 }),
      run({ runId: "c", name: "variant_a", group: "proj/exp_v3", updatedAtMs: 9 }),
    ];
    expect(matchRunForHint(variants, "/storage/ml-repo/proj/runs/exp_v2")?.runId).toBe("b");
    expect(matchRunForHint(variants, "proj/exp_v2")?.runId).toBe("b");
    expect(matchRunForHint(variants, "/storage/ml-repo/proj/runs/exp_v3/")?.runId).toBe("c");
    expect(matchRunForHint(variants, "/storage/ml-repo/proj/runs/exp_v2/variant_a")?.runId).toBe(
      "a",
    );
    expect(matchRunForHint(variants, "/storage/ml-repo/proj/runs/exp_v9")).toBeNull();
  });

  it("prefers workspace live, any live, workspace latest, then latest without a hint", () => {
    expect(matchRunForHint(runs, null)?.runId).toBe("solo-ccc");
    const liveWs = [...runs, run({ runId: "ws-live", inWorkspace: true, status: "live" })];
    expect(matchRunForHint(liveWs, null)?.runId).toBe("ws-live");
    const noLive = runs.filter((r) => r.status !== "live");
    expect(matchRunForHint(noLive, null)?.runId).toBe("ws-ddd");
    const noWsNoLive = noLive.filter((r) => r.inWorkspace !== true);
    expect(matchRunForHint(noWsNoLive, null)?.runId).toBe("other.run-1-bbb");
    expect(matchRunForHint([], null)).toBeNull();
  });

  it("prioritizes explicit mrp targets ahead of generic matched-only targets within MAX_TARGETS", () => {
    const entries = [
      { id: "e1", command: "python prep.py --out-dir dist/a" },
      { id: "e2", command: "python prep.py --out-dir dist/b" },
      { id: "e3", command: "python prep.py --out-dir dist/c" },
      { id: "e4", command: "mrp train --output-dir runs/exp1" },
    ];
    const targets = workEntriesMrpTargets(entries);
    expect(targets[0]).toEqual({ verb: "train", runHint: "runs/exp1", cardHint: null });
    expect(targets.length).toBe(3);
  });
});
