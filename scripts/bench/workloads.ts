import type { ChangeEntryView, CommittedChange, CorrectnessFailure } from "./correctness.js";
import {
  checkAggregate,
  checkChangeWalk,
  checkDeleteVisible,
  checkIdempotentReplay,
  checkListDuplicates,
  checkListWalk,
  checkNoExtraChangeForRecord,
  checkPositionContinuity,
  checkPutVisible,
  checkResumeCursor,
  checkStaleIfMatch,
  changeLogWriterShouldWait,
  listWalkRequiredFailure,
  requireChecks,
} from "./correctness.js";
import { BenchClient, BenchRequestError, type HttpResult } from "./http.js";
import { mulberry32, randomInt } from "./rng.js";
import { buildSeed, document, expectedPaidAggregate, paidIds, type BenchDocument } from "./seed.js";
import { benchmarkAborted } from "./signals.js";
import { countsTowardThroughput, httpSample, measurementWindowMs, type Sample } from "./stats.js";

export interface WorkloadContext {
  client: BenchClient;
  collection: string;
  seed: number;
  durationMs: number;
  warmupMs: number;
  concurrency: number;
  changeLogMax: number;
  listRecords: number;
}

export interface WorkloadOutcome {
  samples: Sample[];
  elapsedMs: number;
  failures: CorrectnessFailure[];
}

interface StoredRecord {
  id: string;
  version: number;
  data: unknown;
}

interface ListPage {
  ids: string[];
  nextCursor: string | null;
}

interface ChangePage {
  changes: ChangeEntryView[];
  nextPosition: string;
}

const PAGE_LIMIT = 20;

export async function runWorkload(name: string, ctx: WorkloadContext): Promise<WorkloadOutcome> {
  if (name === "point-put-get") {
    return ensureWork(name, await runPoint(ctx));
  }

  if (name === "replace-if-match") {
    return ensureWork(name, await runReplace(ctx));
  }

  if (name === "list") {
    return ensureWork(name, await runList(ctx));
  }

  if (name === "aggregate") {
    return ensureWork(name, await runAggregate(ctx));
  }

  if (name === "change-log") {
    return ensureWork(name, await runChangeLog(ctx));
  }

  const mixed = /^mixed-(\d+)$/.exec(name);

  if (mixed?.[1] !== undefined) {
    return ensureWork(name, await runMixed(ctx, Number(mixed[1])));
  }

  return { samples: [], elapsedMs: 0, failures: [{ check: "workload", message: "unknown workload" }] };
}

async function runPoint(ctx: WorkloadContext): Promise<WorkloadOutcome> {
  const ids: string[] = [];
  let nextId = 0;

  for (let index = 0; index < ctx.concurrency * 4; index += 1) {
    const id = `p${nextId}`;
    nextId += 1;
    const result = await putRecord(ctx, id, document("paid", 1000 + index, index));

    if (result.status === 201) {
      ids.push(id);
    }
  }

  const rngs = rngPerWorker(ctx.seed, ctx.concurrency);
  const timed = await runFor(ctx, async (index, samples) => {
    const rng = rngs[index] ?? mulberry32(ctx.seed);

    if (rng() < 0.5 && ids.length > 0) {
      const id = ids[randomInt(rng, 0, ids.length - 1)];

      if (id !== undefined) {
        await timedCall(samples, () => ctx.client.request("GET", recordPath(ctx.collection, id)));
      }

      return;
    }

    const id = `p${nextId}`;
    nextId += 1;
    const data = document("paid", 1000 + (nextId % 1000), nextId);
    const result = await timedCall(samples, () => putRecord(ctx, id, data));

    if (result?.status === 201) {
      ids.push(id);
    }
  });

  return { ...timed, failures: [] };
}

async function runReplace(ctx: WorkloadContext): Promise<WorkloadOutcome> {
  const failures: CorrectnessFailure[] = [];
  const states: Array<{ id: string; version: number; cents: number; index: number } | undefined> = [];

  for (let index = 0; index < ctx.concurrency; index += 1) {
    const id = `w${index}`;
    const data = document("paid", 1000, index);
    const result = await putRecord(ctx, id, data);
    const record = parseRecord(result.json);

    if (result.status !== 201 || record === null) {
      failures.push({ check: "replace-if-match", message: `seed put for ${id} returned HTTP ${result.status}` });
      states.push(undefined);

      continue;
    }

    states.push({ id, version: record.version, cents: 1000, index });
  }

  const timed = await runFor(ctx, async (index, samples) => {
    const state = states[index];

    if (state === undefined) {
      await delay(1);

      return;
    }

    const cents = state.cents + 1;
    const data = document("paid", cents, state.index);
    const result = await timedCall(samples, () =>
      putRecord(ctx, state.id, data, { "if-match": `"${state.version}"` }),
    );
    const record = result === null ? null : parseRecord(result.json);

    if (result?.status === 200 && record !== null && record.version === state.version + 1) {
      state.version = record.version;
      state.cents = cents;
    }
  });

  return { ...timed, failures };
}

async function runList(ctx: WorkloadContext): Promise<WorkloadOutcome> {
  const failures: CorrectnessFailure[] = [];
  const records = buildSeed(ctx.listRecords);
  const expected = paidIds(records);
  const seeded = await seedRecords(ctx, records, failures);

  if (!seeded) {
    return { samples: [], elapsedMs: 0, failures };
  }

  const rngs = rngPerWorker(ctx.seed, ctx.concurrency);
  const timed = await runFor(ctx, async (index, samples) => {
    const rng = rngs[index] ?? mulberry32(ctx.seed);
    const walk = ctx.concurrency === 1 ? rng() < 0.5 : index % 2 === 1;

    if (walk) {
      await walkList(ctx, samples, expected, failures, false);

      return;
    }

    await oneFilteredPage(ctx, samples);
  });
  await walkList(ctx, null, expected, failures, true);

  return { ...timed, failures: dedupe(failures) };
}

async function runAggregate(ctx: WorkloadContext): Promise<WorkloadOutcome> {
  const failures: CorrectnessFailure[] = [];
  const records = buildSeed(ctx.listRecords);
  const expected = expectedPaidAggregate(records);
  const seeded = await seedRecords(ctx, records, failures);

  if (!seeded) {
    return { samples: [], elapsedMs: 0, failures };
  }

  let matched = false;
  let reported = false;
  const body = {
    where: { status: "paid" },
    aggregates: {
      orders: { op: "count" },
      revenueCents: { op: "sum", field: "totalCents" },
      smallest: { op: "min", field: "totalCents" },
      largest: { op: "max", field: "totalCents" },
    },
  };

  const timed = await runFor(ctx, async (_index, samples) => {
    const result = await timedCall(samples, () =>
      ctx.client.request("POST", `/v1/collections/${ctx.collection}/query`, { body }),
    );

    if (result === null || result.status !== 200) {
      return;
    }

    const actual = parseAggregate(result.json);
    const mismatches = actual === null
      ? [{ check: "aggregate-mismatch", message: "aggregate response was not a single group" }]
      : checkAggregate(actual, expected);

    if (mismatches.length === 0) {
      matched = true;

      return;
    }

    if (!reported) {
      reported = true;
      failures.push(...mismatches);
    }
  });

  if (!matched) {
    failures.push({ check: "aggregate-mismatch", message: "aggregate check did not observe the seeded totals" });
  }

  return { ...timed, failures: dedupe(failures) };
}

async function runChangeLog(ctx: WorkloadContext): Promise<WorkloadOutcome> {
  const failures: CorrectnessFailure[] = [];
  const samples: Sample[] = [];
  const commits: CommittedChange[] = [];
  const seen: ChangeEntryView[] = [];
  let committed = 0;
  let observed = 0;
  let nextWrite = 0;
  let expired = false;

  const opened = await ctx.client.request("GET", changesPath(ctx.collection, undefined, 100));
  const openedPage = opened.status === 200 ? parseChanges(opened.json) : null;

  if (openedPage === null || openedPage.changes.length !== 0) {
    return {
      samples,
      elapsedMs: 0,
      failures: [{ check: "change-log-not-full", message: "a new collection did not start with an empty change log" }],
    };
  }

  const origin = openedPage.nextPosition;
  let after = origin;

  async function waitForReader(): Promise<void> {
    let spins = 0;

    while (changeLogWriterShouldWait(committed, observed, ctx.changeLogMax) && !expired && !benchmarkAborted()) {
      spins += 1;

      if (spins > 10_000) {
        expired = true;
        failures.push({
          check: "change-log-skip",
          message: "change-log reader stayed behind the writer longer than the retention window allows",
        });

        return;
      }

      await delay(1);
    }
  }

  async function writeOne(into: Sample[] | null): Promise<void> {
    await waitForReader();

    if (expired) {
      return;
    }

    const id = `c${nextWrite}`;
    nextWrite += 1;
    const data = document("paid", 1000 + (nextWrite % 1000), nextWrite);
    const result = await timedCall(into, () => putRecord(ctx, id, data));
    const record = result === null ? null : parseRecord(result.json);

    if (result?.status !== 201 || record === null) {
      return;
    }

    commits.push({ type: "put", id, version: record.version });
    committed += 1;
  }

  async function pollOnce(into: Sample[] | null): Promise<void> {
    const result = await timedCall(
      into,
      () => ctx.client.request("GET", changesPath(ctx.collection, after, 100)),
      (response) => parseChanges(response.json) !== null,
    );

    if (result === null) {
      return;
    }

    if (result.status === 410) {
      expired = true;
      failures.push({
        check: "change-log-skip",
        message: "follow cursor expired while the reader kept the latest nextPosition",
      });

      return;
    }

    if (result.status !== 200) {
      return;
    }

    const page = parseChanges(result.json);

    if (page === null) {
      failures.push({ check: "change-log-skip", message: "change page was not readable" });

      return;
    }

    failures.push(...checkResumeCursor(page.changes, page.nextPosition));

    if (page.changes.length > 0) {
      seen.push(...page.changes);
      observed += page.changes.length;
    } else if (into === null) {
      await delay(1);
    }

    after = page.nextPosition;
  }

  if (ctx.warmupMs > 0) {
    await racePair(
      () => loopUntil(ctx.warmupMs, () => writeOne(null)),
      () => loopUntil(ctx.warmupMs, () => pollOnce(null)),
    );
  }

  const timedStart = performance.now();
  await racePair(
    () => loopUntil(ctx.durationMs, () => writeOne(samples)),
    () => loopUntil(ctx.durationMs, () => pollOnce(samples)),
  );
  const elapsedMs = performance.now() - timedStart;

  let filling = true;
  let fillFailed = false;
  const fillPoller = (async () => {
    while (filling && !expired && !benchmarkAborted()) {
      await pollOnce(null);
    }
  })().catch(() => {
    fillFailed = true;
  });
  let attempts = 0;
  const attemptCap = (ctx.changeLogMax + 1) * 3;

  try {
    while (committed <= ctx.changeLogMax && !expired && !benchmarkAborted() && attempts < attemptCap) {
      attempts += 1;
      await writeOne(null);
    }
  } finally {
    filling = false;
  }

  await fillPoller;

  if (fillFailed) {
    failures.push({ check: "change-log-skip", message: "change-log reader failed" });
  }

  let drain = 0;

  while (!expired && observed < committed && drain < attemptCap) {
    drain += 1;
    const before = observed;
    await pollOnce(null);

    if (observed === before) {
      await delay(1);
    }
  }

  failures.push(...checkChangeWalk({ entries: seen, committed: commits, exact: true }));
  failures.push(...checkPositionContinuity(seen));

  if (committed <= ctx.changeLogMax) {
    failures.push({
      check: "change-log-not-full",
      message: "the change log writer did not commit more entries than the retention cap",
    });
  } else {
    const probe = await ctx.client.request("GET", changesPath(ctx.collection, origin, 10));

    if (probe.status !== 410 || probe.errorCode !== "position_expired") {
      failures.push({
        check: "change-log-not-full",
        message: "the original change cursor was still readable after the retained log should have been full",
      });
    }
  }

  return { samples, elapsedMs, failures: dedupe(failures) };
}

async function runMixed(ctx: WorkloadContext, concurrency: number): Promise<WorkloadOutcome> {
  const failures: CorrectnessFailure[] = [];
  const ran: string[] = [];
  const stableCount = Math.min(40, Math.max(20, Math.floor(ctx.listRecords / 2)));
  const stableIds: string[] = [];

  for (let index = 0; index < stableCount; index += 1) {
    const id = `stable${index}`;
    const result = await putRecord(ctx, id, document("stable", 5000 + index, index));

    if (result.status !== 201) {
      failures.push({ check: "put-visible", message: `stable seed put returned HTTP ${result.status}` });

      continue;
    }

    stableIds.push(id);
  }

  const owned: { id: string; version: number; cents: number; alive: boolean }[] = [];

  for (let index = 0; index < concurrency; index += 1) {
    const id = `hot${index}`;
    const result = await putRecord(ctx, id, document("hot", 1000, index));
    const record = parseRecord(result.json);

    if (result.status === 201 && record !== null) {
      owned.push({ id, version: record.version, cents: 1000, alive: true });
    } else {
      owned.push({ id, version: 0, cents: 1000, alive: false });
    }
  }

  const rngs = rngPerWorker(ctx.seed + concurrency * 17, concurrency);
  const samples: Sample[] = [];
  let measureStart = 0;
  let probeDone = false;
  const stopAt = { t: Number.POSITIVE_INFINITY };
  let probeSerial = 0;
  const workers = Promise.allSettled(
    Array.from({ length: concurrency }, (_, index) =>
      (async () => {
        while (!benchmarkAborted()) {
          const now = performance.now();

          if (now >= stopAt.t && probeDone) {
            break;
          }

          const count = countsTowardThroughput(now, measureStart, stopAt.t);
          await mixedOp(ctx, index, count ? samples : null, rngs[index] ?? mulberry32(ctx.seed), owned, stableIds);
        }
      })(),
    ),
  );

  try {
    if (ctx.warmupMs > 0) {
      const warmupEnd = performance.now() + ctx.warmupMs;

      while (performance.now() < warmupEnd && !benchmarkAborted()) {
        await delay(5);
      }
    }

    measureStart = performance.now();
    stopAt.t = measureStart + ctx.durationMs;
    const half = measureStart + ctx.durationMs / 2;

    do {
      if (benchmarkAborted()) {
        break;
      }

      await probePut(ctx, failures, ran, () => {
        probeSerial += 1;

        return probeSerial;
      });
      await probeDelete(ctx, failures, ran, () => {
        probeSerial += 1;

        return probeSerial;
      });
      await probeStale(ctx, failures, ran, () => {
        probeSerial += 1;

        return probeSerial;
      });
      await probeReplay(ctx, failures, ran, () => {
        probeSerial += 1;

        return probeSerial;
      });
    } while (performance.now() < half);

    if (!benchmarkAborted()) {
      await probeList(ctx, stableIds, failures, ran);
      await probeChanges(ctx, failures, ran);
    }

    failures.push(
      ...requireChecks(ran, [
        "put-visible",
        "delete-visible",
        "stale-if-match",
        "idempotency-replay",
        "list-walk",
        "change-log",
      ]),
    );
  } finally {
    probeDone = true;

    if (!Number.isFinite(stopAt.t)) {
      stopAt.t = performance.now();
    }

    failures.push(...workerFailures(await workers));
  }

  const elapsedMs = measureStart === 0 ? 0 : measurementWindowMs(measureStart, stopAt.t);

  return { samples, elapsedMs, failures: dedupe(failures) };
}

export function workerFailures(results: readonly PromiseSettledResult<unknown>[]): CorrectnessFailure[] {
  const failures: CorrectnessFailure[] = [];

  for (const result of results) {
    if (result.status === "rejected") {
      failures.push({ check: "workload", message: "request failed" });
    }
  }

  return failures;
}

async function mixedOp(
  ctx: WorkloadContext,
  index: number,
  samples: Sample[] | null,
  rng: () => number,
  owned: { id: string; version: number; cents: number; alive: boolean }[],
  stableIds: readonly string[],
): Promise<void> {
  const state = owned[index];

  if (state === undefined) {
    return;
  }

  const roll = rng();

  if (roll < 0.45) {
    const stableId = stableIds.length === 0 ? undefined : stableIds[randomInt(rng, 0, stableIds.length - 1)];
    const id = state.alive && rng() < 0.5 ? state.id : stableId;

    if (id === undefined) {
      await delay(1);

      return;
    }

    await timedCall(samples, () => ctx.client.request("GET", recordPath(ctx.collection, id)));

    return;
  }

  if (roll < 0.75) {
    const id = `hot${index}x${Math.floor(rng() * 1_000_000_000)}`;
    await timedCall(samples, () => putRecord(ctx, id, document("hot", 1000 + index, index)));

    return;
  }

  if (!state.alive) {
    const data = document("hot", state.cents, index);
    const result = await timedCall(samples, () => putRecord(ctx, state.id, data));
    const record = result === null ? null : parseRecord(result.json);

    if ((result?.status === 201 || result?.status === 200) && record !== null) {
      state.alive = true;
      state.version = record.version;
    }

    return;
  }

  if (roll < 0.9) {
    const cents = state.cents + 1;
    const data = document("hot", cents, index);
    const result = await timedCall(samples, () =>
      putRecord(ctx, state.id, data, { "if-match": `"${state.version}"` }),
    );
    const record = result === null ? null : parseRecord(result.json);

    if (result?.status === 200 && record !== null) {
      state.version = record.version;
      state.cents = cents;
    }

    return;
  }

  const removed = await timedCall(samples, () => ctx.client.request("DELETE", recordPath(ctx.collection, state.id)));

  if (removed?.status === 204) {
    state.alive = false;
  }
}

async function probePut(
  ctx: WorkloadContext,
  failures: CorrectnessFailure[],
  ran: string[],
  nextSerial: () => number,
): Promise<void> {
  ran.push("put-visible");
  const serial = nextSerial();
  const id = `vis${serial}`;
  const data = document("probe", 42, serial);
  const put = await putRecord(ctx, id, data);
  const wrote = parseRecord(put.json);

  if (put.status !== 201 || wrote === null) {
    failures.push({ check: "put-visible", message: `committed put returned HTTP ${put.status}` });

    return;
  }

  const read = await ctx.client.request("GET", recordPath(ctx.collection, id));
  const record = parseRecord(read.json);
  failures.push(
    ...checkPutVisible({
      wrote: { id, version: wrote.version, data },
      readStatus: read.status,
      ...(record !== null ? { read: record } : {}),
    }),
  );
}

async function probeDelete(
  ctx: WorkloadContext,
  failures: CorrectnessFailure[],
  ran: string[],
  nextSerial: () => number,
): Promise<void> {
  ran.push("delete-visible");
  const serial = nextSerial();
  const id = `del${serial}`;
  const put = await putRecord(ctx, id, document("probe", 3, serial));

  if (put.status !== 201) {
    failures.push({ check: "delete-visible", message: `delete setup put returned HTTP ${put.status}` });

    return;
  }

  const removed = await ctx.client.request("DELETE", recordPath(ctx.collection, id));
  const read = await ctx.client.request("GET", recordPath(ctx.collection, id));
  failures.push(...checkDeleteVisible({ deleteStatus: removed.status, getStatus: read.status }));
}

async function probeStale(
  ctx: WorkloadContext,
  failures: CorrectnessFailure[],
  ran: string[],
  nextSerial: () => number,
): Promise<void> {
  ran.push("stale-if-match");
  const serial = nextSerial();
  const id = `stale${serial}`;
  const first = document("probe", 1, serial);
  const second = document("probe", 2, serial);
  const created = await putRecord(ctx, id, first);
  const createdRecord = parseRecord(created.json);

  if (created.status !== 201 || createdRecord === null) {
    failures.push({ check: "stale-if-match", message: `stale If-Match setup returned HTTP ${created.status}` });

    return;
  }

  const replaced = await putRecord(ctx, id, second, { "if-match": `"${createdRecord.version}"` });
  const replacedRecord = parseRecord(replaced.json);

  if (replaced.status !== 200 || replacedRecord === null) {
    failures.push({ check: "stale-if-match", message: `matching If-Match replace returned HTTP ${replaced.status}` });

    return;
  }

  const tail = await liveChangeTail(ctx);
  const stale = await putRecord(ctx, id, document("probe", 3, serial), { "if-match": `"${createdRecord.version}"` });
  const after = await ctx.client.request("GET", recordPath(ctx.collection, id));
  const afterRecord = parseRecord(after.json);
  failures.push(
    ...checkStaleIfMatch({
      status: stale.status,
      ...(stale.errorCode !== undefined ? { code: stale.errorCode } : {}),
      before: { version: replacedRecord.version, data: second },
      afterStatus: after.status,
      ...(afterRecord !== null ? { after: afterRecord } : {}),
    }),
  );
  await assertNoFurtherChange(
    ctx,
    tail,
    id,
    failures,
    "stale-if-match",
    "stale If-Match appended a change-log entry",
  );
}

async function probeReplay(
  ctx: WorkloadContext,
  failures: CorrectnessFailure[],
  ran: string[],
  nextSerial: () => number,
): Promise<void> {
  ran.push("idempotency-replay");
  const serial = nextSerial();
  const id = `idem${serial}`;
  const data = document("probe", 7, serial);
  const key = `bench${ctx.seed}${id}`;
  const first = await putRecord(ctx, id, data, { "idempotency-key": key });
  const firstRecord = parseRecord(first.json);

  if ((first.status !== 201 && first.status !== 200) || firstRecord === null) {
    failures.push({ check: "idempotency-replay", message: `idempotent put returned HTTP ${first.status}` });

    return;
  }

  const tail = await liveChangeTail(ctx);
  const replay = await putRecord(ctx, id, data, { "idempotency-key": key });
  const replayRecord = parseRecord(replay.json);
  const read = await ctx.client.request("GET", recordPath(ctx.collection, id));
  const readRecord = parseRecord(read.json);

  if (replayRecord === null) {
    failures.push({ check: "idempotency-replay", message: "idempotent replay did not return a record" });
  } else {
    failures.push(
      ...checkIdempotentReplay({
        first: { status: first.status, version: firstRecord.version, data },
        replay: { status: replay.status, version: replayRecord.version, data: replayRecord.data },
        getStatus: read.status,
        ...(readRecord !== null ? { get: { version: readRecord.version, data: readRecord.data } } : {}),
      }),
    );
  }

  await assertNoFurtherChange(
    ctx,
    tail,
    id,
    failures,
    "idempotency-replay",
    "idempotent replay appended a change-log entry",
  );
}

async function probeList(
  ctx: WorkloadContext,
  expected: readonly string[],
  failures: CorrectnessFailure[],
  ran: string[],
): Promise<void> {
  ran.push("list-walk");
  const ids: string[] = [];
  let cursor: string | undefined;
  const maxPages = expected.length + 2;

  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT), "filter[status]": "stable" });

    if (cursor !== undefined) {
      params.set("cursor", cursor);
    }

    let result: HttpResult;

    try {
      result = await ctx.client.request("GET", `/v1/collections/${ctx.collection}/records?${params.toString()}`);
    } catch (error) {
      if (error instanceof BenchRequestError) {
        failures.push(...listWalkRequiredFailure(true));

        return;
      }

      throw error;
    }

    const parsed = result.status === 200 ? parseList(result.json) : null;

    if (parsed === null) {
      failures.push(...listWalkRequiredFailure(true));

      return;
    }

    ids.push(...parsed.ids);

    if (parsed.nextCursor === null) {
      failures.push(...checkListWalk(ids, expected));

      return;
    }

    cursor = parsed.nextCursor;
  }

  failures.push({ check: "list-walk-repeat", message: "stable list walk did not end" });
}

async function probeChanges(ctx: WorkloadContext, failures: CorrectnessFailure[], ran: string[]): Promise<void> {
  ran.push("change-log");
  const attempts = 3;
  let last = "change-log reader did not see the probe writes";

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tail = await readChangeTail(ctx);

    if (tail === null) {
      last = "could not read a live change-log tail during mixed load";

      continue;
    }

    const commits: CommittedChange[] = [];
    let setupFailed = false;

    for (let index = 0; index < 3; index += 1) {
      const id = `probech${attempt}${index}`;
      const data = document("probe", 9 + index, attempt * 10 + index);
      const put = await putRecord(ctx, id, data);
      const record = parseRecord(put.json);

      if (put.status !== 201 || record === null) {
        last = `probe change put returned HTTP ${put.status}`;
        setupFailed = true;

        break;
      }

      commits.push({ type: "put", id, version: record.version });
    }

    if (setupFailed) {
      continue;
    }

    const followed = await followChanges(ctx, tail, commits);

    if (followed === "expired") {
      last = "live change cursor expired while following probe writes";

      continue;
    }

    if (followed === "unreadable") {
      last = "change page was not readable";

      continue;
    }

    const walk = checkChangeWalk({ entries: followed.entries, committed: commits, exact: false });
    const gaps = checkPositionContinuity(followed.entries);

    if (walk.length === 0 && gaps.length === 0) {
      return;
    }

    failures.push(...walk, ...gaps);

    return;
  }

  failures.push({ check: "change-log-skip", message: last });
}

/** Page until a short page shows the tail. The cursor is the tail at the moment it is returned. */
async function readChangeTail(ctx: WorkloadContext): Promise<string | null> {
  let after: string | undefined;
  const maxPages = Math.ceil(ctx.changeLogMax / 100) + 5;

  for (let page = 0; page < maxPages; page += 1) {
    const result = await ctx.client.request("GET", changesPath(ctx.collection, after, 100));

    if (result.status !== 200) {
      return null;
    }

    const parsed = parseChanges(result.json);

    if (parsed === null) {
      return null;
    }

    if (parsed.changes.length < 100) {
      return parsed.nextPosition;
    }

    after = parsed.nextPosition;
  }

  return null;
}

async function followChanges(
  ctx: WorkloadContext,
  tail: string,
  commits: readonly CommittedChange[],
): Promise<{ entries: ChangeEntryView[] } | "expired" | "unreadable"> {
  const entries: ChangeEntryView[] = [];
  let after = tail;

  for (let page = 0; page < 20 && checkChangeWalk({ entries, committed: commits, exact: false }).length > 0; page += 1) {
    const result = await ctx.client.request("GET", changesPath(ctx.collection, after, 100));

    if (result.status === 410) {
      return "expired";
    }

    if (result.status !== 200) {
      return "unreadable";
    }

    const parsed = parseChanges(result.json);

    if (parsed === null) {
      return "unreadable";
    }

    if (checkResumeCursor(parsed.changes, parsed.nextPosition).length > 0) {
      return "unreadable";
    }

    if (parsed.changes.length === 0) {
      await delay(2);
    } else {
      entries.push(...parsed.changes);
    }

    after = parsed.nextPosition;
  }

  return { entries };
}

async function liveChangeTail(ctx: WorkloadContext): Promise<string | null> {
  try {
    return await readChangeTail(ctx);
  } catch (error) {
    if (error instanceof BenchRequestError) {
      return null;
    }

    throw error;
  }
}

async function assertNoFurtherChange(
  ctx: WorkloadContext,
  tail: string | null,
  id: string,
  failures: CorrectnessFailure[],
  check: string,
  message: string,
): Promise<void> {
  if (tail === null) {
    failures.push({ check, message: "change log was not readable, so an extra entry could not be ruled out" });

    return;
  }

  const entries = await changeEntriesForId(ctx, tail, id);

  if (entries === null) {
    failures.push({ check, message: "change log was not readable, so an extra entry could not be ruled out" });

    return;
  }

  failures.push(...checkNoExtraChangeForRecord(entries, id, check, message));
}

async function changeEntriesForId(ctx: WorkloadContext, after: string, id: string): Promise<ChangeEntryView[] | null> {
  const matched: ChangeEntryView[] = [];
  let cursor = after;

  for (let page = 0; page < 30; page += 1) {
    let result: HttpResult;

    try {
      result = await ctx.client.request("GET", changesPath(ctx.collection, cursor, 100));
    } catch (error) {
      if (error instanceof BenchRequestError) {
        return null;
      }

      throw error;
    }

    if (result.status !== 200) {
      return null;
    }

    const parsed = parseChanges(result.json);

    if (parsed === null) {
      return null;
    }

    for (const entry of parsed.changes) {
      if (entry.id === id) {
        matched.push(entry);
      }
    }

    if (parsed.changes.length < 100) {
      return matched;
    }

    cursor = parsed.nextPosition;
  }

  return matched;
}

async function walkList(
  ctx: WorkloadContext,
  samples: Sample[] | null,
  expected: readonly string[],
  failures: CorrectnessFailure[],
  complete: boolean,
): Promise<void> {
  const ids: string[] = [];
  let cursor: string | undefined;
  const maxPages = Math.ceil(expected.length / PAGE_LIMIT) + 2;

  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT), "filter[status]": "paid" });

    if (cursor !== undefined) {
      params.set("cursor", cursor);
    }

    const result = await timedCall(
      samples,
      () => ctx.client.request("GET", `/v1/collections/${ctx.collection}/records?${params.toString()}`),
      (response) => parseList(response.json) !== null,
    );
    const parsed = result !== null && result.status === 200 ? parseList(result.json) : null;

    if (parsed === null) {
      failures.push(...listWalkRequiredFailure(complete));

      return;
    }

    ids.push(...parsed.ids);
    const duplicates = checkListDuplicates(ids);

    if (duplicates.length > 0) {
      failures.push(...duplicates);

      return;
    }

    if (parsed.nextCursor === null) {
      if (complete) {
        failures.push(...checkListWalk(ids, expected));
      }

      return;
    }

    cursor = parsed.nextCursor;
  }

  failures.push({ check: "list-walk-repeat", message: "paged list walk did not end" });
}

async function oneFilteredPage(ctx: WorkloadContext, samples: Sample[] | null): Promise<void> {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT), "filter[status]": "paid" });
  await timedCall(
    samples,
    () => ctx.client.request("GET", `/v1/collections/${ctx.collection}/records?${params.toString()}`),
    (response) => parseList(response.json) !== null,
  );
}

async function seedRecords(
  ctx: WorkloadContext,
  records: readonly { id: string; data: BenchDocument }[],
  failures: CorrectnessFailure[],
): Promise<boolean> {
  for (const record of records) {
    const result = await putRecord(ctx, record.id, record.data);

    if (result.status !== 201) {
      failures.push({ check: "seed", message: `seed put returned HTTP ${result.status}` });

      return false;
    }
  }

  return true;
}

async function runFor(
  ctx: WorkloadContext,
  worker: (index: number, samples: Sample[] | null) => Promise<void>,
): Promise<{ samples: Sample[]; elapsedMs: number }> {
  if (ctx.warmupMs > 0) {
    const warmupEnd = performance.now() + ctx.warmupMs;
    await Promise.all(
      Array.from({ length: ctx.concurrency }, (_, index) =>
        (async () => {
          while (performance.now() < warmupEnd && !benchmarkAborted()) {
            await worker(index, null);
          }
        })(),
      ),
    );
  }

  const samples: Sample[] = [];
  const started = performance.now();
  const end = started + ctx.durationMs;
  await Promise.all(
    Array.from({ length: ctx.concurrency }, (_, index) =>
      (async () => {
        while (performance.now() < end && !benchmarkAborted()) {
          await worker(index, samples);
        }
      })(),
    ),
  );

  return { samples, elapsedMs: performance.now() - started };
}

async function putRecord(
  ctx: WorkloadContext,
  id: string,
  data: BenchDocument,
  headers?: Record<string, string>,
): Promise<HttpResult> {
  return ctx.client.request("PUT", recordPath(ctx.collection, id), {
    body: data,
    ...(headers !== undefined ? { headers } : {}),
  });
}

async function timedCall(
  samples: Sample[] | null,
  fn: () => Promise<HttpResult>,
  parseable?: (result: HttpResult) => boolean,
): Promise<HttpResult | null> {
  const start = performance.now();

  try {
    const result = await fn();
    const parsed = parseable === undefined || result.status < 200 || result.status >= 300 || parseable(result);
    pushSample(samples, performance.now() - start, result, parsed);

    return result;
  } catch (error) {
    if (error instanceof BenchRequestError) {
      pushSample(samples, performance.now() - start, error.code);

      return null;
    }

    throw error;
  }
}

function pushSample(samples: Sample[] | null, latencyMs: number, result: HttpResult | string, parsed = true): void {
  if (samples === null) {
    return;
  }

  if (typeof result === "string") {
    samples.push({ ok: false, latencyMs, status: 0, code: result });

    return;
  }

  const outcome = httpSample(result.status, parsed, result.errorCode);

  if (outcome.ok) {
    samples.push({ ok: true, latencyMs, status: result.status });

    return;
  }

  samples.push({
    ok: false,
    latencyMs,
    status: result.status,
    ...(outcome.code !== undefined ? { code: outcome.code } : {}),
  });
}

function ensureWork(name: string, outcome: WorkloadOutcome): WorkloadOutcome {
  if (!outcome.samples.some((sample) => sample.ok)) {
    outcome.failures.push({
      check: "no-successful-ops",
      message: `${name} recorded no successful operations in the timed window`,
    });
  }

  return outcome;
}

function rngPerWorker(seed: number, concurrency: number): Array<() => number> {
  return Array.from({ length: concurrency }, (_, index) => mulberry32((seed + index * 10007) >>> 0));
}

async function loopUntil(durationMs: number, step: () => Promise<void>): Promise<void> {
  const end = performance.now() + durationMs;

  while (performance.now() < end && !benchmarkAborted()) {
    await step();
  }
}

async function racePair(left: () => Promise<void>, right: () => Promise<void>): Promise<void> {
  await Promise.all([left(), right()]);
}

function recordPath(collection: string, id: string): string {
  return `/v1/collections/${collection}/records/${encodeURIComponent(id)}`;
}

function changesPath(collection: string, after: string | undefined, limit: number): string {
  const params = new URLSearchParams({ limit: String(limit) });

  if (after !== undefined) {
    params.set("after", after);
  }

  return `/v1/collections/${collection}/changes?${params.toString()}`;
}

function parseRecord(json: unknown): StoredRecord | null {
  if (!isRecord(json) || typeof json.id !== "string" || typeof json.version !== "number" || !Number.isSafeInteger(json.version)) {
    return null;
  }

  return { id: json.id, version: json.version, data: json.data };
}

function parseList(json: unknown): ListPage | null {
  if (!isRecord(json) || !Array.isArray(json.records)) {
    return null;
  }

  if (json.nextCursor !== null && typeof json.nextCursor !== "string") {
    return null;
  }

  const ids: string[] = [];

  for (const record of json.records) {
    if (!isRecord(record) || typeof record.id !== "string") {
      return null;
    }

    ids.push(record.id);
  }

  return { ids, nextCursor: json.nextCursor === null ? null : json.nextCursor };
}

function parseChanges(json: unknown): ChangePage | null {
  if (!isRecord(json) || !Array.isArray(json.changes) || typeof json.nextPosition !== "string" || json.nextPosition.length === 0) {
    return null;
  }

  const changes: ChangeEntryView[] = [];

  for (const entry of json.changes) {
    if (!isRecord(entry) || typeof entry.position !== "string" || typeof entry.type !== "string" || typeof entry.id !== "string") {
      return null;
    }

    if (typeof entry.version !== "number" || !Number.isSafeInteger(entry.version)) {
      return null;
    }

    changes.push({ position: entry.position, type: entry.type, id: entry.id, version: entry.version });
  }

  return { changes, nextPosition: json.nextPosition };
}

function parseAggregate(json: unknown): { count: unknown; sum: unknown; min: unknown; max: unknown } | null {
  if (!isRecord(json) || !Array.isArray(json.groups) || json.groups.length !== 1) {
    return null;
  }

  const group = json.groups[0];

  if (!isRecord(group)) {
    return null;
  }

  return {
    count: group.orders,
    sum: group.revenueCents,
    min: group.smallest,
    max: group.largest,
  };
}

function dedupe(failures: CorrectnessFailure[]): CorrectnessFailure[] {
  const seen = new Set<string>();
  const unique: CorrectnessFailure[] = [];

  for (const failure of failures) {
    const key = `${failure.check}\u0000${failure.message}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(failure);
  }

  return unique;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
