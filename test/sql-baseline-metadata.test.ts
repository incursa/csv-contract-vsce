import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptBaselineChanges, compareBaseline, parseBaseline, type BaselineSqlMetadata, type SchemaBaseline } from "../src/core/baseline";
import { SqlServerValidationSession, sqlSchemaSnapshot } from "../src/node/sql-server-validator";

const target = { connection: "mock", schema: "stage", table: "Child" };
const columns = [{ name: "TenantId", ordinal: 1 }, { name: "ParentId", ordinal: 2 }, { name: "Status", ordinal: 3 }];

const metadata = (): BaselineSqlMetadata => ({
  foreignKeys: { availability: "available", items: [{
    name: "FK_Child_Parent", schema: "stage", table: "Child", referencedSchema: "core", referencedTable: "Parent",
    columns: [
      { ordinal: 2, column: "ParentId", referencedColumn: "Id" },
      { ordinal: 1, column: "TenantId", referencedColumn: "TenantId" }
    ], updateAction: "NO_ACTION", deleteAction: "CASCADE"
  }] },
  indexes: { availability: "available", items: [{
    name: "IX_Child_Active", unique: true, disabled: false, filterPredicate: "([Status]=(1))",
    keyColumns: [
      { name: "ParentId", ordinal: 2, direction: "desc" },
      { name: "TenantId", ordinal: 1, direction: "asc" }
    ], includedColumns: [{ name: "Status", ordinal: 3 }]
  }] }
});

function baseline(sqlMetadata?: BaselineSqlMetadata): SchemaBaseline {
  return { baselineVersion: 1, revision: 1, capturedAt: "2026-10-12T00:00:00.000Z", sourceKind: "sql",
    captureMethod: "sql-metadata", object: { schema: target.schema, name: target.table }, columns, ...(sqlMetadata ? { sqlMetadata } : {}) };
}

test("SQL baseline canonicalizes ordered FK pairs and filtered index members", () => {
  const snapshot = sqlSchemaSnapshot(target, columns, metadata());
  assert.deepEqual(snapshot.sqlMetadata?.foreignKeys?.availability === "available" && snapshot.sqlMetadata.foreignKeys.items[0].columns.map(c => c.column), ["TenantId", "ParentId"]);
  assert.deepEqual(snapshot.sqlMetadata?.indexes?.availability === "available" && snapshot.sqlMetadata.indexes.items[0].keyColumns.map(c => `${c.ordinal}:${c.name}:${c.direction}`), ["1:TenantId:asc", "2:ParentId:desc"]);
  assert.equal(compareBaseline(baseline(metadata()), snapshot).length, 0);
});

test("legacy baselines do not interpret absent SQL metadata as deleted", () => {
  const current = sqlSchemaSnapshot(target, columns, metadata());
  assert.deepEqual(compareBaseline(baseline(), current), []);
});

test("requested but unavailable SQL metadata reports unknown rather than an empty collection", () => {
  const unavailable: BaselineSqlMetadata = { foreignKeys: { availability: "unavailable" }, indexes: { availability: "unavailable" } };
  assert.deepEqual(compareBaseline(baseline(metadata()), baseline(unavailable)).map(change => change.kind), ["unknown:foreignKeys", "unknown:indexes"]);
});

test("FK actions and filtered index definitions produce deterministic collection drift", () => {
  const changed = metadata();
  if (changed.foreignKeys?.availability === "available") changed.foreignKeys.items[0].deleteAction = "NO_ACTION";
  if (changed.indexes?.availability === "available") {
    changed.indexes.items[0].filterPredicate = "([Status]=(2))";
    changed.indexes.items[0].disabled = true;
  }
  assert.deepEqual(compareBaseline(baseline(metadata()), baseline(changed)).map(change => change.kind), ["foreignKeys", "indexes"]);
});

test("renamed and removed FK relationships retain review evidence and can be selectively accepted", () => {
  const expected = baseline(metadata());
  expected.policy = { changes: { foreignKeys: "warning" } };

  const renamedMetadata = metadata();
  assert.equal(renamedMetadata.foreignKeys?.availability, "available");
  if (renamedMetadata.foreignKeys?.availability === "available") renamedMetadata.foreignKeys.items[0].name = "FK_Child_Parent_v2";
  const renamed = baseline(renamedMetadata);
  const renamedChanges = compareBaseline(expected, renamed);
  assert.equal(renamedChanges.length, 1);
  assert.equal(renamedChanges[0].kind, "foreignKeys");
  assert.equal(renamedChanges[0].severity, "warning");
  assert.equal(renamedChanges[0].before && (renamedChanges[0].before as { items: Array<{ name: string }> }).items[0].name, "FK_Child_Parent");
  assert.equal(renamedChanges[0].after && (renamedChanges[0].after as { items: Array<{ name: string }> }).items[0].name, "FK_Child_Parent_v2");

  const acceptedRename = acceptBaselineChanges(expected, renamed, [renamedChanges[0].id]);
  assert.equal(acceptedRename.revision, 2);
  assert.deepEqual(compareBaseline(acceptedRename, renamed), []);
  assert.equal(expected.sqlMetadata?.foreignKeys?.availability === "available" && expected.sqlMetadata.foreignKeys.items[0].name, "FK_Child_Parent");

  const removed = baseline({ foreignKeys: { availability: "available", items: [] }, indexes: metadata().indexes });
  const removedChanges = compareBaseline(expected, removed);
  assert.equal(removedChanges.length, 1);
  assert.equal(removedChanges[0].kind, "foreignKeys");
  assert.equal(removedChanges[0].before && (removedChanges[0].before as { items: unknown[] }).items.length, 1);
  assert.equal(removedChanges[0].after && (removedChanges[0].after as { items: unknown[] }).items.length, 0);

  const acceptedRemoval = acceptBaselineChanges(expected, removed, [removedChanges[0].id]);
  assert.deepEqual(compareBaseline(acceptedRemoval, removed), []);
});

test("baseline parser retains canonical SQL metadata and unavailable metadata cannot be accepted", () => {
  const parsed = parseBaseline(JSON.stringify(baseline(metadata())));
  assert.equal(parsed.sqlMetadata?.foreignKeys?.availability, "available");
  assert.equal(parsed.sqlMetadata?.indexes?.availability, "available");
  const unavailable = baseline({ foreignKeys: { availability: "unavailable" }, indexes: { availability: "unavailable" } });
  const unknown = compareBaseline(parsed, unavailable)[0];
  assert.throws(() => acceptBaselineChanges(parsed, unavailable, [unknown.id]), /Unavailable metadata cannot be accepted/);
});

test("captureSchema uses parameter-bound catalog queries and groups synthetic metadata rows", async () => {
  const queries: string[] = [];
  const inputs: Array<[string, unknown]> = [];
  const session = new SqlServerValidationSession(() => { throw new Error("Synthetic capture must not resolve a connection."); });
  Object.defineProperty(session, "getPool", { value: async () => ({ api: { NVarChar: () => "nvarchar" }, pool: { request: () => {
    const request = { input(name: string, _type: unknown, value: unknown) { inputs.push([name, value]); return request; }, cancel() {}, async query(text: string) {
      queries.push(text);
      if (text.includes("FROM sys.columns AS c")) return { recordset: columns };
      assert.match(text, /sys\.foreign_key_columns/);
      assert.match(text, /sys\.index_columns/);
      return { recordset: [{ metadataAvailable: true }], recordsets: [
        [{ metadataAvailable: true }],
        [
          { name: "FK_Child_Parent", schema: "stage", table: "Child", referencedSchema: "core", referencedTable: "Parent", ordinal: 2, column: "ParentId", referencedColumn: "Id", updateAction: "NO_ACTION", deleteAction: "CASCADE" },
          { name: "FK_Child_Parent", schema: "stage", table: "Child", referencedSchema: "core", referencedTable: "Parent", ordinal: 1, column: "TenantId", referencedColumn: "TenantId", updateAction: "NO_ACTION", deleteAction: "CASCADE" }
        ],
        [
          { name: "IX_Child_All", unique: 0, disabled: 0, filterPredicate: null, column: "TenantId", keyOrdinal: 0, indexColumnOrdinal: 3, descending: 0, included: 1 },
          { name: "IX_Child_All", unique: 0, disabled: 0, filterPredicate: null, column: "Status", keyOrdinal: 0, indexColumnOrdinal: 2, descending: 0, included: 1 },
          { name: "IX_Child_All", unique: 0, disabled: 0, filterPredicate: null, column: "ParentId", keyOrdinal: 1, indexColumnOrdinal: 1, descending: 0, included: 0 },
          { name: "IX_Child_Active", unique: 1, disabled: 0, filterPredicate: "([Status]=(1))", column: "Status", keyOrdinal: 0, indexColumnOrdinal: 3, descending: 0, included: 1 },
          { name: "IX_Child_Active", unique: 1, disabled: 0, filterPredicate: "([Status]=(1))", column: "ParentId", keyOrdinal: 2, indexColumnOrdinal: 2, descending: 1, included: 0 },
          { name: "IX_Child_Active", unique: 1, disabled: 0, filterPredicate: "([Status]=(1))", column: "TenantId", keyOrdinal: 1, indexColumnOrdinal: 1, descending: 0, included: 0 }
        ]
      ] };
    } };
    return request;
  } } }) });
  const captured = await session.captureSchema(target);
  assert.deepEqual(inputs, [["schema", "stage"], ["table", "Child"], ["schema", "stage"], ["table", "Child"]]);
  assert.equal(queries.length, 2);
  assert.equal(captured.sqlMetadata?.foreignKeys?.availability, "available");
  assert.equal(captured.sqlMetadata?.indexes?.availability, "available");
  if (captured.sqlMetadata?.indexes?.availability !== "available") assert.fail("Expected available index metadata.");
  assert.deepEqual(captured.sqlMetadata.indexes.items.map(index => index.name), ["IX_Child_Active", "IX_Child_All"]);
  assert.deepEqual(captured.sqlMetadata.indexes.items.map(index => index.unique), [true, false]);
  assert.deepEqual(captured.sqlMetadata.indexes.items[0].keyColumns.map(column => `${column.ordinal}:${column.name}:${column.direction}`), ["1:TenantId:asc", "2:ParentId:desc"]);
  assert.deepEqual(captured.sqlMetadata.indexes.items[0].includedColumns, [{ name: "Status", ordinal: 3 }]);
  assert.deepEqual(captured.sqlMetadata.indexes.items[1].includedColumns, [{ name: "Status", ordinal: 2 }, { name: "TenantId", ordinal: 3 }]);
  assert.equal(captured.sqlMetadata.indexes.items[0].filterPredicate, "([Status]=(1))");
  assert.equal(captured.sqlMetadata.indexes.items[1].filterPredicate, null);
});

test("referenced-side FK metadata hidden by asymmetric permissions is unavailable, not empty", async () => {
  const session = new SqlServerValidationSession(() => { throw new Error("Synthetic capture must not resolve a connection."); });
  Object.defineProperty(session, "getPool", { value: async () => ({ api: { NVarChar: () => "nvarchar" }, pool: { request: () => {
    const request = { input() { return request; }, cancel() {}, async query(text: string) {
      if (text.includes("FROM sys.columns AS c")) return { recordset: columns };
      return { recordset: [{ metadataAvailable: true }], recordsets: [
        [{ metadataAvailable: true }],
        [{ name: "FK_Child_Hidden", schema: "stage", table: "Child", referencedSchema: null, referencedTable: null,
          ordinal: 1, column: "ParentId", referencedColumn: null, updateAction: "NO_ACTION", deleteAction: "NO_ACTION" }],
        []
      ] };
    } };
    return request;
  } } }) });
  const captured = await session.captureSchema(target);
  assert.deepEqual(captured.sqlMetadata?.foreignKeys, { availability: "unavailable" });
  assert.deepEqual(captured.sqlMetadata?.indexes, { availability: "available", items: [] });
});

test("catalog query rejection records unavailable metadata without hiding cancellation or session failure", async () => {
  const sessionFor = (catalogFailure: () => never) => {
    const session = new SqlServerValidationSession(() => { throw new Error("Synthetic capture must not resolve a connection."); });
    Object.defineProperty(session, "getPool", { value: async () => ({ api: { NVarChar: () => "nvarchar" }, pool: { request: () => {
      const request = { input() { return request; }, cancel() {}, async query(text: string) {
        if (text.includes("FROM sys.columns AS c")) return { recordset: columns };
        return catalogFailure();
      } };
      return request;
    } } }) });
    return session;
  };

  const unavailable = await sessionFor(() => { throw Object.assign(new Error("Synthetic catalog access denied"), { code: "EREQUEST" }); }).captureSchema(target);
  assert.deepEqual(unavailable.sqlMetadata, {
    foreignKeys: { availability: "unavailable" },
    indexes: { availability: "unavailable" }
  });

  await assert.rejects(
    sessionFor(() => { throw Object.assign(new Error("Synthetic connection failure"), { code: "ESOCKET" }); }).captureSchema(target),
    /Synthetic connection failure/
  );

  const controller = new AbortController();
  const cancellation = new Error("Synthetic metadata cancellation");
  await assert.rejects(
    sessionFor(() => { controller.abort(cancellation); throw Object.assign(new Error("Driver canceled"), { code: "ECANCEL" }); }).captureSchema(target, controller.signal),
    error => error === cancellation
  );
});

test("added, removed, and changed indexes retain evidence and support selective acceptance", () => {
  const expected = baseline(metadata());
  expected.policy = { changes: { indexes: "warning" } };

  const addedMetadata = metadata();
  assert.equal(addedMetadata.indexes?.availability, "available");
  if (addedMetadata.indexes?.availability === "available") addedMetadata.indexes.items.push({
    name: "IX_Child_All", unique: false, disabled: false, filterPredicate: null,
    keyColumns: [{ name: "ParentId", ordinal: 1, direction: "asc" }],
    includedColumns: [{ name: "Status", ordinal: 2 }]
  });
  const added = baseline(addedMetadata);
  const addedChange = compareBaseline(expected, added)[0];
  assert.equal(addedChange.kind, "indexes");
  assert.equal(addedChange.severity, "warning");
  assert.equal(addedChange.before && (addedChange.before as { items: unknown[] }).items.length, 1);
  assert.equal(addedChange.after && (addedChange.after as { items: unknown[] }).items.length, 2);
  assert.deepEqual(compareBaseline(acceptBaselineChanges(expected, added, [addedChange.id]), added), []);

  const removed = baseline({ foreignKeys: metadata().foreignKeys, indexes: { availability: "available", items: [] } });
  const removedChange = compareBaseline(expected, removed)[0];
  assert.equal(removedChange.kind, "indexes");
  assert.equal(removedChange.severity, "warning");
  assert.equal(removedChange.before && (removedChange.before as { items: unknown[] }).items.length, 1);
  assert.equal(removedChange.after && (removedChange.after as { items: unknown[] }).items.length, 0);
  assert.deepEqual(compareBaseline(acceptBaselineChanges(expected, removed, [removedChange.id]), removed), []);

  const changedMetadata = metadata();
  assert.equal(changedMetadata.indexes?.availability, "available");
  if (changedMetadata.indexes?.availability === "available") changedMetadata.indexes.items[0].filterPredicate = "([Status]=(2))";
  const changed = baseline(changedMetadata);
  const changedChange = compareBaseline(expected, changed)[0];
  assert.equal(changedChange.kind, "indexes");
  assert.equal(changedChange.severity, "warning");
  assert.equal(changedChange.after && (changedChange.after as { items: Array<{ filterPredicate: string }> }).items[0].filterPredicate, "([Status]=(2))");
  const accepted = acceptBaselineChanges(expected, changed, [changedChange.id]);
  assert.deepEqual(compareBaseline(accepted, changed), []);
  assert.equal(expected.sqlMetadata?.indexes?.availability === "available" && expected.sqlMetadata.indexes.items[0].filterPredicate, "([Status]=(1))");

  const parsed = parseBaseline(JSON.stringify(added));
  assert.deepEqual(compareBaseline(parsed, added), []);
  assert.deepEqual(parseBaseline(JSON.stringify(parsed)).sqlMetadata?.indexes, parsed.sqlMetadata?.indexes);
});

test("legacy unique-key and primary-key metadata remain compatible with richer index capture", () => {
  const legacy = baseline();
  legacy.columns = legacy.columns.map((column, index) => index === 0
    ? { ...column, primaryKeyOrdinal: 1, uniqueKeys: '[{"name":"UQ_Child_Tenant","ordinal":1}]' }
    : { ...column });
  const current = structuredClone(legacy);
  current.sqlMetadata = metadata();
  assert.deepEqual(compareBaseline(legacy, current), []);

  const changed = structuredClone(current);
  changed.columns[0].primaryKeyOrdinal = 2;
  changed.columns[0].uniqueKeys = '[{"name":"UQ_Child_Tenant_v2","ordinal":1}]';
  assert.deepEqual(compareBaseline(legacy, changed).map(change => change.kind), ["primaryKeyOrdinal", "uniqueKeys"]);
});
