// oxlint-disable effecttsgo/node-builtin-import -- Listener filtering and naming policy for local dev server discovery.
import * as NodePath from "node:path";

export const PROTECTED_APP_CMD_RE =
  /(?:\bT3 Code(?:\s+\([^)]+\))?(?:\.app|\s+Helper)?\b|\bt3code\b|\bMarsCode(?:\s+\([^)]+\))?(?:\.app|\s+Helper)\b|\bMarsCode(?:-[^/\s]+)?\.AppImage\b|\bt3-resource-monitor\b|\bantigravity\b|\bacp-mcp-bridge\b)/i;

export const IGNORED_DEV_PROCS = new Set([
  "sshd",
  "systemd",
  "systemd-resolved",
  "docker-proxy",
  "dockerd",
  "containerd",
  "rootlesskit",
  "slirp4netns",
  "dbus-daemon",
  "pipewire",
  "pulseaudio",
  "cupsd",
  "avahi-daemon",
  "tailscaled",
  "t3code",
  "t3-resource-monitor",
  "electron",
  "antigravity",
  "postgres",
  "mysqld",
  "redis-server",
  "chrome",
  "chromium",
  "firefox",
  "rapportd",
  "controlcenter",
  "sharingd",
  "airplayxpchelper",
  "mdnsresponder",
  "launchd",
]);

/** Processes that forward Docker-published ports; their listeners are the container's own. */
const DOCKER_FORWARDER_PROCS = new Set([
  "docker-proxy",
  "dockerd",
  "containerd",
  "rootlesskit",
  "rootlessport",
  "slirp4netns",
  "orbstack",
  "orbstack helper",
  "com.docker.backend",
]);

export function isDockerForwarderProc(procLower: string): boolean {
  return DOCKER_FORWARDER_PROCS.has(procLower) || procLower.startsWith("com.docker");
}

export function isProtectedMacListenerProc(procLower: string): boolean {
  return procLower.startsWith("t3 code") || procLower.startsWith("marscode");
}

/** A dev listener started in `/` or the home directory says nothing about its project. */
export function devListenerServiceLabel(
  procName: string,
  cwd: string | undefined,
  homeDir: string,
): string {
  if (!cwd) return procName;
  const resolved = NodePath.resolve(cwd);
  if (resolved === "/" || resolved === NodePath.resolve(homeDir)) return procName;
  return `${NodePath.basename(resolved)} (${procName})`;
}
