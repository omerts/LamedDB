import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface ProcSample {
  cpuTicks: number;
  rssBytes: number;
}

export interface ProcessResources {
  available: boolean;
  cpuMs: number | null;
  rssBytes: number | null;
}

/** Fields 14 and 15 of `/proc/pid/stat` are utime and stime, after the comm field. */
export function parseProcStat(text: string): { utime: number; stime: number } | null {
  const end = text.lastIndexOf(")");

  if (end === -1) {
    return null;
  }

  const rest = text.slice(end + 2).trim().split(/\s+/);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);

  if (!Number.isFinite(utime) || !Number.isFinite(stime)) {
    return null;
  }

  return { utime, stime };
}

export function parseVmRss(text: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);

  if (match?.[1] === undefined) {
    return null;
  }

  const kb = Number(match[1]);

  if (!Number.isFinite(kb)) {
    return null;
  }

  return kb * 1024;
}

/** Space-separated child pids from `/proc/<pid>/task/<pid>/children`. */
export function parseChildPids(text: string): number[] {
  const trimmed = text.trim();

  if (trimmed === "") {
    return [];
  }

  const pids: number[] = [];

  for (const part of trimmed.split(/\s+/)) {
    const pid = Number(part);

    if (Number.isInteger(pid) && pid > 0) {
      pids.push(pid);
    }
  }

  return pids;
}

/**
 * Pid whose CPU and RSS should be reported.
 * `tsx` runs the server in a child process; a direct `node` run is its own server.
 */
export function serverProcessPid(spawnedPid: number): number {
  try {
    const children = parseChildPids(readFileSync(`/proc/${spawnedPid}/task/${spawnedPid}/children`, "utf8"));
    const leaf = children.find((pid) => {
      try {
        return parseChildPids(readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")).length === 0;
      } catch {
        return true;
      }
    });

    return leaf ?? children[0] ?? spawnedPid;
  } catch {
    return spawnedPid;
  }
}

export function readProcSample(pid: number): ProcSample | null {
  try {
    const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    const rssBytes = parseVmRss(readFileSync(`/proc/${pid}/status`, "utf8"));

    if (stat === null || rssBytes === null) {
      return null;
    }

    return { cpuTicks: stat.utime + stat.stime, rssBytes };
  } catch {
    return null;
  }
}

export function clockTicksPerSecond(): number {
  try {
    const text = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim();
    const parsed = Number(text);

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  } catch {
    // A missing getconf still leaves the usual Linux tick rate.
  }

  return 100;
}

export function cpuMsFromTicks(deltaTicks: number, ticksPerSecond: number): number | null {
  if (!Number.isFinite(deltaTicks) || !Number.isFinite(ticksPerSecond) || ticksPerSecond <= 0) {
    return null;
  }

  return Math.round((deltaTicks / ticksPerSecond) * 1000 * 10) / 10;
}

export function resourcesBetween(
  before: ProcSample | null,
  after: ProcSample | null,
  ticksPerSecond: number,
): ProcessResources {
  if (before === null || after === null) {
    return { available: false, cpuMs: null, rssBytes: null };
  }

  const cpuMs = cpuMsFromTicks(after.cpuTicks - before.cpuTicks, ticksPerSecond);

  if (cpuMs === null) {
    return { available: false, cpuMs: null, rssBytes: null };
  }

  return { available: true, cpuMs, rssBytes: after.rssBytes };
}
