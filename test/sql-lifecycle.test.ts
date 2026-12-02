import test from "node:test";
import assert from "node:assert/strict";
import sql from "mssql";
import { Connection as TediousConnection } from "tedious";
import { withSqlSession } from "../src/node/sql-lifecycle";
import { SqlServerValidationSession, queryWithCancellation } from "../src/node/sql-server-validator";
import { runSuite } from "../src/core/suite";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSqlWorker } from "../src/node/sql-worker-client";

test("native worker returns only after process exit and force-cancels an unresponsive process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sql-worker-lifecycle-"));
  const worker = join(directory, "worker.cjs");
  await writeFile(worker, `const fs = require('node:fs');
    process.on('message', message => {
      if (message.kind === 'cancel') return;
      fs.writeFileSync(__filename + '.pid', String(process.pid));
      if (message.target.table === 'hang') { setInterval(() => {}, 1000); return; }
      process.send({kind:'progress',progress:{phase:'reading',rowsRead:7}});
      process.send({ok:true,result:{valid:true,rowCount:process.pid}}, () => setTimeout(() => process.exit(0), 100));
    });`);
  const target = { connection: "mock", schema: "dbo", table: "complete" };
  try {
    const progress: number[] = [];
    const result = await runSqlWorker<import("../src/core/model").ValidationResult>({ kind: "schema", target }, undefined, worker,
      5000, update => { if (update.rowsRead !== undefined) progress.push(update.rowsRead); });
    assert.deepEqual(progress, [7]);
    assert.throws(() => process.kill(result.rowCount, 0), /ESRCH|no such process/i);
    await rm(worker + ".pid");
    const controller = new AbortController();
    const canceled = runSqlWorker({ kind: "schema", target: { ...target, table: "hang" } }, controller.signal, worker, 100);
    const rejected = assert.rejects(canceled, /canceled; worker exited/);
    let pid: number | undefined;
    for (let i = 0; i < 200 && !pid; i++) {
      try { pid = Number(await readFile(worker + ".pid", "utf8")); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    controller.abort();
    await rejected;
    assert(pid, "Synthetic child must have started.");
    assert.throws(() => process.kill(pid, 0), /ESRCH|no such process/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("pre-canceled workers reject without spawning and progress callback failures terminate the worker", async () => {
  const preCanceled = new AbortController();
  preCanceled.abort(new Error("synthetic pre-cancel"));
  await assert.rejects(runSqlWorker({ kind: "schema", target: { connection: "mock", schema: "dbo", table: "never" } },
    preCanceled.signal, join(tmpdir(), "worker-that-must-not-spawn.cjs")), /synthetic pre-cancel/);

  const directory = await mkdtemp(join(tmpdir(), "sql-worker-progress-"));
  const worker = join(directory, "worker.cjs");
  await writeFile(worker, `const fs = require('node:fs');
    process.on('message', () => {
      fs.writeFileSync(__filename + '.pid', String(process.pid));
      process.send({kind:'progress',progress:{phase:'reading',rowsRead:1}});
      setInterval(() => {}, 1000);
    });`);
  try {
    await assert.rejects(runSqlWorker({ kind: "schema", target: { connection: "mock", schema: "dbo", table: "T" } },
      undefined, worker, 100, () => { throw new Error("synthetic progress failure"); }), /synthetic progress failure/);
    const pid = Number(await readFile(worker + ".pid", "utf8"));
    assert.throws(() => process.kill(pid, 0), /ESRCH|no such process/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("packaged SQL worker exits with an error before attempting a profile connection", async () => {
  await assert.rejects(runSqlWorker({ kind: "schema", target: { connection: "never-connect", schema: "dbo", table: "T" } },
    undefined, join(process.cwd(), "dist/node/sql-worker.cjs")), /integrated connections only/);
});

test("suite targets finish cleanup before the next target starts or a report is returned", async () => {
  let open = 0;
  const events: string[] = [];
  const report = await runSuite({ id: "synthetic", source: "synthetic", isSuite: true, members: [{ id: "member", source: "synthetic", contract: {
    version: 1, schema: { columns: { Id: { presence: "required" } } },
    sqlServer: { targets: ["A", "B"].map(table => ({ connection: "mock", schema: "dbo", table })) }
  } }] }, async (_contract, target) => withSqlSession(() => {
    assert.equal(open, 0); open++;
    return { async dispose() { await Promise.resolve(); open--; events.push(`closed ${target.table}`); } };
  }, async () => {
    events.push(`ran ${target.table}`);
    return { valid: true, rowCount: 1, columnCount: 1, testCount: 1, issueCount: 0, errorCount: 0, warningCount: 0, truncated: false, issues: [] };
  }));
  assert.equal(report.valid, true); assert.equal(open, 0);
  assert.deepEqual(events, ["ran A", "closed A", "ran B", "closed B"]);
});

test("a failed connection attempt is closed without contacting a database", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let closes = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: async () => { throw new Error("synthetic login failure"); } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => { closes++; } });
  try {
    await assert.rejects(withSqlSession(() => new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;"),
      session => session.captureSchema({ connection: "mock", schema: "dbo", table: "T" })), /synthetic login failure/);
    assert.equal(closes, 1);
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("a pre-canceled profile acquisition creates no pool", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let connects = 0, closes = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: async () => { connects++; } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => { closes++; } });
  try {
    const controller = new AbortController();
    controller.abort(new Error("synthetic pre-connect cancellation"));
    const session = new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;");
    await assert.rejects(session.captureSchema({ connection: "mock", schema: "dbo", table: "T" }, controller.signal), /synthetic pre-connect cancellation/);
    assert.equal(connects, 0);
    assert.equal(closes, 0);
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 0);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    await session.dispose();
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("cancellation before connect stops pending profile resolution without creating a pool", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let resolutionStarted!: () => void;
  const started = new Promise<void>(resolve => { resolutionStarted = resolve; });
  let connects = 0, closes = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: async () => { connects++; } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => { closes++; } });
  try {
    const controller = new AbortController();
    const session = new SqlServerValidationSession(() => {
      resolutionStarted();
      return new Promise<string>(() => {});
    });
    const acquisition = session.captureSchema({ connection: "mock", schema: "dbo", table: "T" }, controller.signal);
    await started;
    controller.abort(new Error("synthetic pre-connect resolution cancellation"));
    await assert.rejects(acquisition, /synthetic pre-connect resolution cancellation/);
    assert.equal(connects, 0);
    assert.equal(closes, 0);
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 0);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    await session.dispose();
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("canceling an in-flight profile acquisition closes and removes the pending pool", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let started!: () => void;
  const connectStarted = new Promise<void>(resolve => { started = resolve; });
  let closes = 0, probeCloses = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: function (this: sql.ConnectionPool) {
    started();
    const config = (this as unknown as { config: { beforeConnect?: (connection: unknown) => void } }).config;
    return new Promise((_resolve, reject) => {
      config.beforeConnect?.({ close() { probeCloses++; reject(new Error("synthetic probe closed")); }, once() {} });
    });
  } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => { closes++; } });
  try {
    const controller = new AbortController();
    const session = new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;");
    const acquisition = session.captureSchema({ connection: "mock", schema: "dbo", table: "T" }, controller.signal);
    await connectStarted;
    controller.abort(new Error("synthetic acquisition cancellation"));
    await assert.rejects(acquisition, /synthetic acquisition cancellation/);
    assert.equal(probeCloses, 1);
    assert.equal(closes, 1);
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 0);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    await session.dispose();
    assert.equal(closes, 1);
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("real node-mssql state leaves connecting before canceled profile cleanup", async () => {
  const prototype = TediousConnection.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let started!: () => void;
  const connectStarted = new Promise<void>(resolve => { started = resolve; });
  let probeCloses = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: function () { started(); } });
  Object.defineProperty(prototype, "close", { configurable: true, value: function (this: TediousConnection) {
    probeCloses++;
    setImmediate(() => { this.emit("end"); });
  } });
  try {
    const controller = new AbortController();
    const session = new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;");
    const acquisition = session.captureSchema({ connection: "mock", schema: "dbo", table: "T" }, controller.signal);
    await connectStarted;
    controller.abort(new Error("synthetic real-driver acquisition cancellation"));
    await assert.rejects(acquisition, /synthetic real-driver acquisition cancellation/);
    assert.equal(probeCloses, 1);
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 0);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    assert.equal((session as unknown as { cleanupPools: Set<unknown> }).cleanupPools.size, 0);
    await session.dispose();
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("canceling one shared acquisition waiter does not cancel another caller", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  let started!: () => void, finishConnect!: () => void;
  const connectStarted = new Promise<void>(resolve => { started = resolve; });
  const connectFinished = new Promise<void>(resolve => { finishConnect = resolve; });
  let closes = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: async function () {
    started();
    await connectFinished;
    return this;
  } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => { closes++; } });
  try {
    const session = new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;");
    const getPool = (session as unknown as { getPool(profile: string, integrated: undefined, signal: AbortSignal): Promise<unknown> }).getPool.bind(session);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = getPool("mock", undefined, firstController.signal);
    await connectStarted;
    const second = getPool("mock", undefined, secondController.signal);
    secondController.abort(new Error("second caller canceled"));
    await assert.rejects(second, /second caller canceled/);
    assert.equal((session as unknown as { pendingPools: Map<string, { waiters: number }> }).pendingPools.values().next().value?.waiters, 1);
    finishConnect();
    await first;
    assert.equal(closes, 0);
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 1);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    assert.equal((session as unknown as { cleanupPools: Set<unknown> }).cleanupPools.size, 0);
    await session.dispose();
    assert.equal(closes, 1);
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("cancellation after profile connect and cleanup failure cannot cache or publish a result", async () => {
  const prototype = sql.ConnectionPool.prototype;
  const connect = Object.getOwnPropertyDescriptor(prototype, "connect");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  const controller = new AbortController();
  let closes = 0;
  Object.defineProperty(prototype, "connect", { configurable: true, value: async function () {
    controller.abort(new Error("synthetic post-connect cancellation"));
    return this;
  } });
  Object.defineProperty(prototype, "close", { configurable: true, value: async () => {
    if (++closes === 1) throw new Error("synthetic acquisition cleanup failure");
  } });
  try {
    const session = new SqlServerValidationSession(() => "Server=synthetic;Database=synthetic;");
    await assert.rejects(session.captureSchema({ connection: "mock", schema: "dbo", table: "T" }, controller.signal), error => {
      assert(error instanceof AggregateError);
      assert.deepEqual(error.errors.map(item => item.message), ["synthetic post-connect cancellation", "synthetic acquisition cleanup failure"]);
      return true;
    });
    assert.equal((session as unknown as { pools: Map<string, unknown> }).pools.size, 0);
    assert.equal((session as unknown as { pendingPools: Map<string, unknown> }).pendingPools.size, 0);
    assert.equal((session as unknown as { cleanupPools: Set<unknown> }).cleanupPools.size, 1);
    await session.dispose();
    assert.equal(closes, 2);
    assert.equal((session as unknown as { cleanupPools: Set<unknown> }).cleanupPools.size, 0);
  } finally {
    if (connect) Object.defineProperty(prototype, "connect", connect); else Reflect.deleteProperty(prototype, "connect");
    if (close) Object.defineProperty(prototype, "close", close); else Reflect.deleteProperty(prototype, "close");
  }
});

test("SQL operations await closure on success, assertion failure, execution error and cancellation", async () => {
  for (const outcome of ["success", "assertion", "error", "canceled"]) {
    let release!: () => void;
    let closing = false, completed = false;
    const closed = new Promise<void>(resolve => { release = resolve; });
    const operation = withSqlSession(() => ({ async dispose() { closing = true; await closed; } }), async () => {
      if (outcome === "error" || outcome === "canceled") throw new Error(outcome);
      return { valid: outcome === "success" };
    });
    const settled = operation.then(value => { completed = true; return value; }, error => { completed = true; return error; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(closing, true); assert.equal(completed, false);
    release();
    const result = await settled;
    assert.equal(completed, true);
    if (outcome === "success" || outcome === "assertion") assert.equal(result.valid, outcome === "success");
    else assert.equal(result.message, outcome);
  }
});

test("a cancellation that wins after operation completion is cleaned up and cannot publish a result", async () => {
  const controller = new AbortController();
  let disposed = false;
  await assert.rejects(withSqlSession(
    () => ({ async dispose() { disposed = true; } }),
    async () => {
      controller.abort(new Error("synthetic completion race"));
      return "must not escape";
    },
    controller.signal
  ), /synthetic completion race/);
  assert.equal(disposed, true);
});

test("cleanup failures prevent success and preserve the original execution error", async () => {
  const create = () => ({ async dispose() { throw new Error("close failed"); } });
  await assert.rejects(withSqlSession(create, async () => true), /closure could not be confirmed/);
  await assert.rejects(withSqlSession(create, async () => { throw new Error("query failed"); }), error => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(e => e.message), ["query failed", "close failed"]);
    return true;
  });
});

test("session cleanup waits for every pool even if one close fails", async () => {
  const session = new SqlServerValidationSession(() => "unused");
  let release!: () => void;
  let firstCloseAttempts = 0, secondClosed = false, completed = false;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(session, "pools", { value: new Map([
    ["a", { pool: { async close() { if (++firstCloseAttempts === 1) throw new Error("first close failed"); } } }],
    ["b", { pool: { async close() { await waiting; secondClosed = true; } } }]
  ]) });
  const disposing = session.dispose().catch(error => { completed = true; return error; });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(completed, false);
  release();
  assert(await disposing instanceof AggregateError);
  assert.equal(secondClosed, true);
  await session.dispose();
  assert.equal(firstCloseAttempts, 2);
  await assert.rejects(session.captureSchema({ connection: "unused", schema: "dbo", table: "Synthetic" }), /session is closed/);
});

test("driver destroy failures cannot be hidden by a successful pool close promise", async () => {
  const session = new SqlServerValidationSession(() => "unused");
  Object.defineProperty(session, "pools", { value: new Map([["mock", {
    closeFailures: [new Error("synthetic driver destroy timeout")], pool: { async close() {} }
  }]]) });
  await assert.rejects(session.dispose(), /pools failed to close/);
});

test("SQL batches explicitly disable implicit transactions", async () => {
  let executed = "";
  const request = { cancel() {}, async query(text: string) { executed = text; return { recordset: [] }; } };
  await queryWithCancellation(request as unknown as Parameters<typeof queryWithCancellation>[0], "SELECT 1;");
  assert.equal(executed, "SET IMPLICIT_TRANSACTIONS OFF;\nSELECT 1;");
});
