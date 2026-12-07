// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Real strace/ldd/dpkg tests for passive CI dependency capture and automatic fleet apt sync.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { pruneObservedAptPackages } from "./ciDpkgGraph.ts";
import {
  parseExecvePathsFromTrace,
  resolveLocalExecveStrace,
  resolveObservedDepsFromTraceFiles,
  wrapLocalArgvWithExecveTrace,
} from "./ciExecveCapture.ts";
import { buildRemoteObservedDepsScript, parseRemoteObservedDepsOutput } from "./ciExecveRemote.ts";
import { type CiHostsManifest, validateCiHostsManifest } from "./ciHosts.ts";
import {
  classifyObservedPayload,
  expandManifestWithObservedDeps,
  isSafeAptPackageName,
  mergeObservedRepoDeps,
  observedAptToolName,
  readObservedRepoDeps,
} from "./ciObservedDeps.ts";
import { trackedCatalogToolchain } from "./ciPathConfinement.ts";
import { runCiSteps } from "./ciSteps.ts";
import { runHostsSubcommand } from "./cliSubcommands.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { probeCiHost, type HostExecDeps } from "./hostProbe.ts";
import { provisionCiHost } from "./hostProvision.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { collectRepoToolRequirements } from "./repoRequirements.ts";
import { buildRemoteStepScript, runLocalStep } from "./stepRunner.ts";
import { fixtureCleanups, makeFixture } from "./testing/shipStepsFixture.ts";
import { evaluateToolDrift } from "./toolDrift.ts";
import { reconcileToolDrift } from "./toolDriftReconcile.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (fixtureCleanups.length > 0) fixtureCleanups.pop()?.();
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function hasExecutable(bin: string): boolean {
  const res = NodeChildProcess.spawnSync("bash", ["-c", `command -v ${bin} >/dev/null 2>&1`]);
  return res.status === 0;
}

describe("ciObservedDeps classification, validation, and dpkg graph pruning", () => {
  it("validates Debian package names and excludes unsafe or host-arch-internal packages", () => {
    expect(isSafeAptPackageName("graphviz")).toBe(true);
    expect(isSafeAptPackageName("poppler-utils")).toBe(true);
    expect(isSafeAptPackageName("libwebkit2gtk-4.1-dev")).toBe(true);
    expect(isSafeAptPackageName("g++")).toBe(true);

    expect(isSafeAptPackageName("-y")).toBe(false);
    expect(isSafeAptPackageName("foo;rm")).toBe(false);
    expect(isSafeAptPackageName("strace")).toBe(false);
    expect(isSafeAptPackageName("cerno")).toBe(false);
    expect(isSafeAptPackageName("tailscale")).toBe(false);
    expect(isSafeAptPackageName("tailscale-archive-keyring")).toBe(false);
    expect(isSafeAptPackageName("gcc-15-aarch64-linux-gnu")).toBe(false);
    expect(isSafeAptPackageName("linux-image-generic")).toBe(false);
    expect(isSafeAptPackageName("python3.12")).toBe(false);
    expect(isSafeAptPackageName("postgresql-16")).toBe(false);
    expect(isSafeAptPackageName("gcc-13")).toBe(false);
    expect(isSafeAptPackageName("libicu76")).toBe(false);
    expect(isSafeAptPackageName("libpq5")).toBe(false);
    expect(isSafeAptPackageName("libssl3t64")).toBe(false);
    expect(isSafeAptPackageName("imagemagick-7.q16")).toBe(false);
    expect(isSafeAptPackageName("perl-modules-5.38")).toBe(false);
    expect(isSafeAptPackageName("ruby3.3")).toBe(false);
    expect(isSafeAptPackageName("php8.3-cli")).toBe(false);
    expect(isSafeAptPackageName("lua5.4")).toBe(false);
    expect(isSafeAptPackageName("tcl8.6")).toBe(false);

    expect(
      validateCiHostsManifest({
        schema: 1,
        hosts: [{ name: "local-hub", ssh: null, role: "ci", data_root: "/data", sudo: true }],
        toolchain: { git: { version: "*", probe: "git --version", install: null } },
      }).errors,
    ).toEqual([]);
    expect(
      validateCiHostsManifest({
        schema: 1,
        hosts: [
          {
            name: "wsl-ci",
            ssh: "wsl-ci",
            role: "ci",
            data_root: "/data",
            wsl: "Ubuntu-24.04",
            sudo: true,
          },
        ],
        toolchain: { git: { version: "*", probe: "git --version", install: null } },
      }).errors.join("\n"),
    ).toContain("never combined with wsl");
  });

  it("drops Essential+required transitive closure and prunes transitive Depends", () => {
    const dpkgSearchStdout = [
      "coreutils-from-uutils: /usr/bin/env",
      "rust-coreutils: /usr/lib/cargo/bin/coreutils/env",
      "bash: /usr/bin/bash",
      "tesseract-ocr: /usr/bin/tesseract",
      "libtesseract5:amd64: /usr/lib/x86_64-linux-gnu/libtesseract.so.5",
      "libleptonica6:amd64: /usr/lib/x86_64-linux-gnu/libleptonica.so.6",
      "graphviz: /usr/bin/dot",
      "libgvc6:amd64: /usr/lib/x86_64-linux-gnu/libgvc.so.6",
    ].join("\n");
    const dpkgMetaStdout = [
      "coreutils\tyes\trequired\tcoreutils-from-uutils",
      "coreutils-from-uutils\t\toptional\trust-coreutils",
      "rust-coreutils\t\toptional\tlibc6",
      "bash\tyes\trequired\tlibc6",
      "libc6\t\trequired\t",
      "tesseract-ocr\t\toptional\tlibtesseract5 (>= 5.0)",
      "libtesseract5\t\toptional\tlibleptonica6, libc6",
      "libleptonica6\t\toptional\tlibc6",
      "graphviz\t\toptional\tlibgvc6",
      "libgvc6\t\toptional\tlibc6",
    ].join("\n");

    const pruned = pruneObservedAptPackages({ dpkgSearchStdout, dpkgMetaStdout });
    expect(pruned).toEqual(["graphviz", "tesseract-ocr"]);
  });

  it("maps arch-triplet/versioned compilers and catalog apt packages to catalog tools without duplicates", () => {
    const tc = trackedCatalogToolchain();
    const res = classifyObservedPayload({
      toolchain: tc,
      payload: {
        execBins: [
          "git",
          "python3",
          "go",
          "aarch64-linux-gnu-gcc",
          "gcc-15",
          "vp",
          "marscode-host-guard",
        ],
        aptPackages: [
          "poppler-utils",
          "tesseract-ocr",
          "golang-go",
          "graphviz",
          "tailscale",
          "tailscale-archive-keyring",
        ],
      },
    });
    expect(res.tools).toEqual(["cc", "go", "pdftoppm", "tesseract", "vp"]);
    expect(res.aptPackages).toEqual(["graphviz"]);
  });

  it("parses both execve and execveat paths and performs append-only merges", () => {
    const trace = [
      '100 execve("/usr/bin/go", ["go", "test"], 0x0) = 0',
      '101 execveat(AT_FDCWD, "/usr/bin/dot", ["dot", "-V"], 0x0, 0) = 0',
      '102 execve("relative/bin", ["bin"], 0x0) = 0',
    ].join("\n");
    expect(parseExecvePathsFromTrace(trace)).toEqual(["/usr/bin/dot", "/usr/bin/go"]);

    const root = makeTmp("sq-obs-merge-");
    const first = mergeObservedRepoDeps({
      queueRoot: root,
      repo: "acme/demo",
      tools: ["go"],
      aptPackages: ["graphviz"],
      nowIso: () => "2026-12-04T00:00:00.000Z",
    });
    expect(first.tools).toEqual(["go"]);
    expect(first.aptPackages).toEqual(["graphviz"]);

    const second = mergeObservedRepoDeps({
      queueRoot: root,
      repo: "acme/demo",
      tools: ["node"],
      aptPackages: ["sqlite3"],
      nowIso: () => "2026-12-04T00:05:00.000Z",
    });
    expect(second.tools).toEqual(["go", "node"]);
    expect(second.aptPackages).toEqual(["graphviz", "sqlite3"]);
    expect(readObservedRepoDeps(root, "acme/demo")).toEqual(second);
  });
});

describe("real strace --seccomp-bpf execve capture (local and remote parity)", () => {
  const canTrace = Boolean(resolveLocalExecveStrace()) && hasExecutable("dpkg-query");
  const hasPdftoppm = hasExecutable("pdftoppm");

  it.skipIf(!canTrace || !hasPdftoppm)(
    "captures real catalog tools and uncataloged apt packages locally and remotely with identical results, redacts argv, and never hangs on detached daemons",
    async () => {
      const root = makeTmp("sq-real-trace-");
      const wt = NodePath.join(root, "wt");
      NodeFS.mkdirSync(wt, { recursive: true });
      const gitSync = (args: string[]) => {
        const res = NodeChildProcess.spawnSync("git", args, { cwd: wt, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
      };
      gitSync(["init", "-b", "main"]);
      gitSync(["config", "user.email", "ci@example.test"]);
      gitSync(["config", "user.name", "CI"]);
      NodeFS.writeFileSync(NodePath.join(wt, "README"), "ok\n");
      gitSync(["add", "."]);
      gitSync(["commit", "-m", "init"]);

      // 1. Local real strace capture invoking pdftoppm + a detached background daemon + secret arg.
      const localTrace = NodePath.join(root, "local.trace");
      const wrapped = wrapLocalArgvWithExecveTrace(
        [
          "bash",
          "-c",
          "setsid sleep 5 >/dev/null 2>&1 </dev/null & pdftoppm -v --token=TOPSECRET_VALUE >/dev/null 2>&1 || true; exit 3",
        ],
        localTrace,
      );
      expect(wrapped.traced).toBe(true);
      const [cmd, ...args] = wrapped.argv;
      const runRes = NodeChildProcess.spawnSync(cmd!, args, {
        cwd: wt,
        encoding: "utf8",
        timeout: 2500,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      });
      // Must return exact rc=3 well before the 5s detached sleep expires (timeout=2500ms enforces non-hang).
      expect(runRes.signal).toBeNull();
      expect(runRes.status).toBe(3);
      expect(NodeFS.existsSync(localTrace)).toBe(true);
      expect(NodeFS.statSync(localTrace).mode & 0o777).toBe(0o600);
      expect(NodeFS.readFileSync(localTrace, "utf8")).not.toContain("TOPSECRET_VALUE");

      const fullCatalog = trackedCatalogToolchain();
      const localWithCatalog = await resolveObservedDepsFromTraceFiles({
        traceFiles: [localTrace],
        worktree: wt,
        toolchain: fullCatalog,
      });
      expect(localWithCatalog.tools).toContain("pdftoppm");
      expect(localWithCatalog.aptPackages).not.toContain("poppler-utils");
      expect(localWithCatalog.aptPackages).not.toContain("coreutils-from-uutils");
      expect(localWithCatalog.aptPackages).not.toContain("rust-coreutils");

      // Against a minimal catalog lacking pdftoppm, dpkg-query + Depends pruning resolves poppler-utils.
      const minimalCatalog = {
        git: fullCatalog.git!,
        python3: fullCatalog.python3!,
      };
      const localUncataloged = await resolveObservedDepsFromTraceFiles({
        traceFiles: [localTrace],
        worktree: wt,
        toolchain: minimalCatalog,
      });
      expect(localUncataloged.aptPackages).toEqual(["poppler-utils"]);

      // 2. Automatic single untraced retry when real /usr/bin/sudo fails under strace --seccomp-bpf (NoNewPrivs=1).
      if (hasExecutable("sudo") && process.getuid?.() !== 0) {
        const stepTree = NodePath.join(root, "step-tree");
        NodeFS.mkdirSync(stepTree, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(stepTree, "setuid-check.sh"),
          [
            "#!/usr/bin/env bash",
            'out="$(/usr/bin/sudo -n /usr/bin/true 2>&1)"',
            "rc=$?",
            'if [ "$rc" -eq 0 ]; then',
            '  echo "untraced-retry-ok"',
            "  exit 0",
            "fi",
            'if printf "%s" "$out" | grep -qiE "no new privileges|must be owned by uid 0|effective uid is not 0"; then',
            '  printf "%s\\n" "$out" >&2',
            '  exit "$rc"',
            "fi",
            'echo "untraced-retry-ok"',
            "exit 0",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const retryTrace = NodePath.join(root, "retry.trace");
        const retryRes = await runLocalStep({
          mode: "ci",
          ctx: {
            jobId: "job-ptrace-retry",
            repo: "demo",
            primary: wt,
            worktree: wt,
            branch: "feat/retry",
            baseRef: "origin/main",
            baseSha: "1".repeat(40),
            queueRoot: root,
            stepTree,
            dataRoot: root,
          },
          cmdline: "setuid-check.sh",
          baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
          homeDir: root,
          traceFile: retryTrace,
          run: nodeProcessRunner,
        });
        expect(retryRes.exitCode, retryRes.stderr).toBe(0);
        expect(retryRes.stdout.trim()).toBe("untraced-retry-ok");
        expect(NodeFS.existsSync(retryTrace)).toBe(false);
      }

      // 2b. Supervisor pins its sentinel pipe to fd 9 even when parent fds 3..12 or 3..8 are occupied.
      for (const fdSetup of [
        "exec 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null",
        "exec 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null",
      ]) {
        const fdTrace = NodePath.join(root, `fd-${fdSetup.length}.trace`);
        const fdWrapped = wrapLocalArgvWithExecveTrace(["/bin/sh", "-c", "exit 7"], fdTrace);
        const fdRun = NodeChildProcess.spawnSync(
          "bash",
          ["-c", `${fdSetup}; exec "$@"`, "--", ...fdWrapped.argv],
          {
            cwd: wt,
            encoding: "utf8",
            timeout: 2500,
            env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
          },
        );
        expect(fdRun.signal).toBeNull();
        expect(fdRun.status, fdRun.stderr).toBe(7);
      }

      // 3. Remote step script + remote Python extractor parity on the same real git worktree.
      const gitDir = NodeChildProcess.spawnSync(
        "git",
        ["-C", wt, "rev-parse", "--absolute-git-dir"],
        {
          encoding: "utf8",
        },
      ).stdout.trim();
      const baseTree = NodePath.join(gitDir, "ship-queue-base");
      NodeFS.mkdirSync(baseTree, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(baseTree, "ci.sh"),
        "#!/usr/bin/env bash\nset -euo pipefail\npdftoppm -v >/dev/null 2>&1\n",
        { mode: 0o755 },
      );

      const stepScript = buildRemoteStepScript({
        remoteWorktree: wt,
        remoteDataRootDeclared: root,
        ctx: {
          jobId: "job-remote-trace",
          repo: "demo",
          primary: wt,
          worktree: wt,
          branch: "feat/trace",
          baseRef: "origin/main",
          baseSha: "1".repeat(40),
          queueRoot: root,
          stepTree: baseTree,
          dataRoot: root,
        },
        cmdline: "ci.sh",
        traceFileName: "ship-queue-execve-0.trace",
      });
      const remoteStep = NodeChildProcess.spawnSync("bash", ["-c", stepScript], {
        cwd: wt,
        encoding: "utf8",
        input: "",
      });
      expect(remoteStep.status, remoteStep.stderr).toBe(0);

      const extractScript = buildRemoteObservedDepsScript({
        worktree: wt,
        toolchain: minimalCatalog,
      });
      const extracted = NodeChildProcess.spawnSync("bash", ["-c", extractScript], {
        cwd: wt,
        encoding: "utf8",
      });
      expect(extracted.status, extracted.stderr).toBe(0);
      const parsed = parseRemoteObservedDepsOutput(extracted.stdout);
      expect(parsed).not.toBeNull();
      expect(parsed?.aptPackages).toEqual(["poppler-utils"]);
      // Remote trace file is cleaned up after extraction.
      expect(NodeFS.existsSync(NodePath.join(gitDir, "ship-queue-execve-0.trace"))).toBe(false);
    },
  );
});

describe("live runCiSteps passive capture and observed-deps host sync", () => {
  const canTrace = Boolean(resolveLocalExecveStrace()) && hasExecutable("dpkg-query");
  const hasPdftoppm = hasExecutable("pdftoppm");

  it.skipIf(!canTrace || !hasPdftoppm)(
    "records observed deps on passing local CI runs, skips failed runs, and cleans trace files",
    async () => {
      const fx = makeFixture();
      const wt = fx.worktree("feat/obs-pass", {
        "pass.sh": "#!/usr/bin/env bash\nset -euo pipefail\npdftoppm -v >/dev/null 2>&1\n",
        "fail.sh": "#!/usr/bin/env bash\nset -euo pipefail\npdftoppm -v >/dev/null 2>&1\nexit 1\n",
      });
      const id = await fx.submit(wt, "feat/obs-pass");
      const baseSha = NodeChildProcess.spawnSync("git", ["-C", wt, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).stdout.trim();
      const decl = parseShipDeclaration("ship_repo=demo\nship_gh_repo=o/demo\nship_ci=pass.sh\n");
      const baseCtx = {
        queueRoot: fx.root,
        dataRoot: "",
        jobId: id,
        repo: "demo",
        ghRepo: "o/demo",
        worktree: wt,
        primary: fx.primary,
        baseRef: "origin/main",
        baseSha,
        ontoSha: baseSha,
        tipSha: baseSha,
        branch: "feat/obs-pass",
        bodyFile: NodePath.join(fx.root, "jobs", id, "body.md"),
        stepTree: wt,
      };
      const job = {
        id,
        repo: "o/demo",
        primary: fx.primary,
        worktree: wt,
        branch: "feat/obs-pass",
        base_branch: "main",
        remote: "origin",
        title: "t",
        head_sha: baseSha,
        state: "running" as const,
        submitted_at: fx.deps.clock.now(),
        key: `1-j${id}`,
      };

      // Failing run must NOT write observed-deps.json and must remove its trace file.
      const failRes = await runCiSteps({
        deps: {
          ...fx.deps,
          ciPlacer: async () => ({ kind: "local", host: "local", dataRoot: "", note: "" }),
        },
        job,
        decl,
        ctx: baseCtx,
        steps: [{ name: "ship_ci", cmdline: "fail.sh", withholdSecrets: false, timeoutMs: 30_000 }],
        remoteAllowed: false,
        timings: [],
      });
      expect(failRes.kind).toBe("fail");
      expect(readObservedRepoDeps(fx.root, "o/demo")).toBeNull();
      expect(NodeFS.existsSync(NodePath.join(fx.root, "jobs", id, "work", "execve-0.trace"))).toBe(
        false,
      );

      // Passing run records observed pdftoppm and cleans up its trace file.
      const passRes = await runCiSteps({
        deps: {
          ...fx.deps,
          ciPlacer: async () => ({ kind: "local", host: "local", dataRoot: "", note: "" }),
        },
        job,
        decl,
        ctx: baseCtx,
        steps: [{ name: "ship_ci", cmdline: "pass.sh", withholdSecrets: false, timeoutMs: 30_000 }],
        remoteAllowed: false,
        timings: [],
      });
      expect(passRes.kind).toBe("pass");
      const observed = readObservedRepoDeps(fx.root, "o/demo");
      expect(observed?.tools).toContain("pdftoppm");
      expect(NodeFS.existsSync(NodePath.join(fx.root, "jobs", id, "work", "execve-0.trace"))).toBe(
        false,
      );
    },
  );

  it("propagates observed uncataloged apt packages through repoRequirements, probe cache invalidation, drift detection, root approval, and host sync", async () => {
    const root = makeTmp("sq-obs-sync-");
    const queueRoot = NodePath.join(root, "queue");
    const repoDir = NodePath.join(root, "repo-demo");
    NodeFS.mkdirSync(NodePath.join(queueRoot, "repos", "acme_demo"), { recursive: true });
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(queueRoot, "repos", "acme_demo", "registration.json"),
      JSON.stringify({ primary: repoDir }),
    );
    // Repo only declares node with an explicit range; tesseract and graphviz come ONLY from observed-deps.json.
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=demo\nship_gh_repo=acme/demo\nship_ci_tool=node@>=24.15 <25\n",
    );
    mergeObservedRepoDeps({
      queueRoot,
      repo: "acme/demo",
      tools: ["node", "tesseract"],
      aptPackages: ["graphviz"],
      nowIso: () => "2026-12-04T12:00:00.000Z",
    });

    // repoRequirements keeps declared requiredTools separate from observedTools (preserves macOS eligibility).
    const reqs = collectRepoToolRequirements({ queueRoot });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.requiredTools).toEqual(["node@>=24.15 <25"]);
    expect(reqs[0]?.observedTools).toEqual(["tesseract", observedAptToolName("graphviz")]);

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        {
          name: "arm-guest",
          ssh: "arm-guest",
          role: "ci",
          priority: 2,
          data_root: "/srv/ci",
          sudo: true,
        },
        {
          name: "mac-ci",
          ssh: "mac-ci",
          role: "ci",
          priority: 3,
          data_root: "~/ci-data",
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        node: { version: ">=24.22.3", probe: "node --version", install: null },
        tesseract: {
          version: "*",
          probe: "tesseract --version",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y tesseract-ocr" },
          os: ["linux"],
        },
      },
    };
    const manifestPath = NodePath.join(root, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    // Stale cached probe lacking apt:graphviz must be invalidated and re-probed even inside TTL.
    const hostsDir = NodePath.join(queueRoot, "hosts");
    NodeFS.mkdirSync(hostsDir, { recursive: true });
    const staleProbePath = NodePath.join(hostsDir, "arm-guest.probe");
    NodeFS.writeFileSync(
      staleProbePath,
      "__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nnode\t24.22.3\ntesseract\tmissing\n",
    );
    const fixedNowMs = Math.ceil(NodeFS.statSync(staleProbePath).mtimeMs) + 1_000;
    const expanded = expandManifestWithObservedDeps(manifest, queueRoot);
    expect(expanded.toolchain["apt:graphviz"]?.root?.linux).toBe(
      "/usr/bin/apt-get install -y graphviz",
    );

    const installedOnGuest = new Set<string>(["git", "node"]);
    const guestCommands: string[] = [];
    let probeCalls = 0;
    const deps: HostExecDeps = {
      nowMs: () => fixedNowMs,
      nowIso: () => "2026-12-04T12:05:00.000Z",
      runLocal: async () => ({
        exitCode: 0,
        stdout: [
          "__os\tlinux",
          "__arch\tx86_64",
          "__home\t/home/ci",
          "git\t2.53.0",
          "node\t24.22.3",
          "tesseract\t5.5.0",
          "apt:graphviz\t2.42.2",
        ].join("\n"),
        stderr: "",
      }),
      runRemote: async (ssh, script) => {
        if (ssh === "mac-ci") {
          return {
            exitCode: 0,
            stdout: [
              "__os\tdarwin",
              "__arch\tarm64",
              "__home\t/Users/ci",
              "git\t2.53.0",
              "node\t24.22.3",
              "tesseract\tmissing",
              "apt:graphviz\tmissing",
            ].join("\n"),
            stderr: "",
          };
        }
        guestCommands.push(script);
        if (script.includes('printf "__os\\t%s\\n"')) {
          probeCalls += 1;
          return {
            exitCode: 0,
            stdout: [
              "__os\tlinux",
              "__arch\taarch64",
              "__home\t/home/ci",
              "git\t2.53.0",
              "node\t24.22.3",
              `tesseract\t${installedOnGuest.has("tesseract") ? "5.5.0" : "missing"}`,
              `apt:graphviz\t${installedOnGuest.has("graphviz") ? "2.42.2" : "missing"}`,
            ].join("\n"),
            stderr: "",
          };
        }
        if (script.includes("apt-get install -y") && script.includes("graphviz")) {
          installedOnGuest.add("graphviz");
        }
        if (script.includes("apt-get install -y") && script.includes("tesseract-ocr")) {
          installedOnGuest.add("tesseract");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const refreshedProbe = await probeCiHost({
      queueRoot,
      manifest: expanded,
      manifestPath,
      host: manifest.hosts[1]!,
      fresh: false,
      deps,
    });
    expect(probeCalls).toBe(1);
    expect(refreshedProbe?.["apt:graphviz"]).toBe("missing");

    // evaluateToolDrift keeps mac-ci eligible (not excluded by Linux-only apt:graphviz/tesseract) and flags arm-guest.
    const drift = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: {
        hub: {
          __os: "linux",
          __arch: "x86_64",
          __home: "/home/ci",
          git: "2.53.0",
          node: "24.22.3",
          tesseract: "5.5.0",
          "apt:graphviz": "2.42.2",
        },
        "arm-guest": refreshedProbe,
        "mac-ci": {
          __os: "darwin",
          __arch: "arm64",
          __home: "/Users/ci",
          git: "2.53.0",
          node: "24.22.3",
          tesseract: "missing",
          "apt:graphviz": "missing",
        },
      },
      repos: reqs,
    });
    expect(drift.repos[0]?.eligibleHosts).toEqual(["arm-guest", "hub", "mac-ci"]);
    expect(drift.repos[0]?.satisfyingHosts).toEqual(["hub", "mac-ci"]);
    expect(drift.hasDrift).toBe(true);
    expect(drift.hosts.map((h) => h.host)).toEqual(["arm-guest"]);
    expect(drift.hosts[0]?.rootRequiredTools).toEqual(["apt:graphviz", "tesseract"]);

    // Direct provisionCiHost without allowedRootTools must NOT run apt-get install for synthetic apt:graphviz.
    const directProv = await provisionCiHost({
      queueRoot,
      hostName: "arm-guest",
      manifestPath,
      onlyTools: ["apt:graphviz@*"],
      allowRoot: true,
      deps,
    });
    expect(directProv.ok).toBe(true);
    expect(directProv.skippedRootTools).toContain("apt:graphviz");
    expect(installedOnGuest.has("graphviz")).toBe(false);

    // reconcileToolDrift requests owner approval with one merged apt-get command and syncs arm-guest.
    const approvalLines: string[] = [];
    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps,
      requestRootApproval: async (req) => {
        approvalLines.push(...req.grantLines);
        return { approved: true, approvedBy: "owner" };
      },
    });
    expect(rec.ok).toBe(true);
    expect(approvalLines[0]).toContain("/usr/bin/apt-get install -y");
    expect(approvalLines[0]).toContain("graphviz");
    expect(approvalLines[0]).toContain("tesseract-ocr");
    expect(rec.provisioned).toEqual([{ host: "arm-guest", tools: ["apt:graphviz", "tesseract"] }]);
    expect(rec.after?.hasDrift).toBe(false);
    expect(guestCommands.some((c) => c.includes("sudo -n /usr/bin/apt-get update"))).toBe(true);

    // CLI `hosts observed --json`, `--remove`, and `--clear` manage captured entries cleanly.
    let cliOut = "";
    const rc = await runHostsSubcommand(
      queueRoot,
      ["observed", "--json"],
      { stdout: (s) => (cliOut += s), stderr: () => {}, env: {}, cwd: root },
      deps,
    );
    expect(rc).toBe(0);
    const parsedCli = JSON.parse(cliOut) as {
      repos: Array<{ repo: string; aptPackages: string[] }>;
    };
    expect(parsedCli.repos[0]?.repo).toBe("acme_demo");
    expect(parsedCli.repos[0]?.aptPackages).toEqual(["graphviz"]);

    const rcRemove = await runHostsSubcommand(
      queueRoot,
      ["observed", "--repo", "demo", "--remove", "graphviz"],
      { stdout: () => {}, stderr: () => {}, env: {}, cwd: root },
      deps,
    );
    expect(rcRemove).toBe(0);
    expect(readObservedRepoDeps(queueRoot, "acme/demo")?.aptPackages).toEqual([]);

    let clearRefuseErr = "";
    const rcRefuseClear = await runHostsSubcommand(
      queueRoot,
      ["observed", "--clear"],
      { stdout: () => {}, stderr: (s) => (clearRefuseErr += s), env: {}, cwd: root },
      deps,
    );
    expect(rcRefuseClear).toBe(64);
    expect(clearRefuseErr).toContain("--all");
    expect(readObservedRepoDeps(queueRoot, "acme/demo")).not.toBeNull();

    const rcClearRepo = await runHostsSubcommand(
      queueRoot,
      ["observed", "--repo", "demo", "--clear"],
      { stdout: () => {}, stderr: () => {}, env: {}, cwd: root },
      deps,
    );
    expect(rcClearRepo).toBe(0);
    expect(readObservedRepoDeps(queueRoot, "acme/demo")).toBeNull();

    mergeObservedRepoDeps({ queueRoot, repo: "acme/demo", tools: [], aptPackages: ["graphviz"] });
    const rcClearAll = await runHostsSubcommand(
      queueRoot,
      ["observed", "--clear", "--all"],
      { stdout: () => {}, stderr: () => {}, env: {}, cwd: root },
      deps,
    );
    expect(rcClearAll).toBe(0);
    expect(readObservedRepoDeps(queueRoot, "acme/demo")).toBeNull();
  });
});
