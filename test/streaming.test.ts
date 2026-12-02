import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CsvContract } from "../src/core/model";
import { resultHealth } from "../src/core/result-health";
import { readCsvRecords } from "../src/node/csv-stream";
import { PartitionedGroupStore } from "../src/node/group-store";
import { validateCsvFile } from "../src/node/streaming-validator";
import { PartitionedUniquenessStore } from "../src/node/uniqueness-store";

async function withTempFile(content: string, action: (path: string, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "csv-contract-test-"));
  const path = join(directory, "input.csv");
  try {
    await writeFile(path, content, "utf8");
    await action(path, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function contract(): CsvContract {
  return {
    version: 1,
    schema: {
      allowAdditionalColumns: false,
      columns: {
        Id: { presence: "required", constraints: { notNull: true, unique: true, matches: "^\\d{3}$" } },
        Name: { presence: "required", constraints: { notNull: true, maxLength: 30 } },
        Status: { presence: "required", constraints: { allowedValues: ["Active", "Inactive"] } }
      }
    },
    rowTests: [{
      id: "expected-row",
      select: { Id: "001" },
      expect: { count: { exact: 1 }, cells: { Status: { equals: "Active" } } }
    }]
  };
}

test("stream parser handles BOM, escaped quotes, commas, CRLF, and multiline fields", async () => {
  await withTempFile("\uFEFFId,Name,Note\r\n001,\"Ada, Jr.\",\"Line 1\r\nLine 2\"\r\n002,\"Say \"\"Hi\"\"\",ok\r\n", async (path) => {
    const rows: string[][] = [];
    for await (const record of readCsvRecords(path, { delimiter: ",", quote: "\"", allowBlankRows: false })) rows.push(record.fields);
    assert.deepEqual(rows, [
      ["Id", "Name", "Note"],
      ["001", "Ada, Jr.", "Line 1\r\nLine 2"],
      ["002", "Say \"Hi\"", "ok"]
    ]);
  });
});

test("stream cancellation interrupts a large read and removes temporary stores", async () => {
  const rows = Array.from({ length: 50000 }, (_, index) => `${index},Name ${index},Active`).join("\n");
  await withTempFile(`Id,Name,Status\n${rows}\n`, async (path, directory) => {
    const controller = new AbortController();
    let progressCalls = 0;
    await assert.rejects(validateCsvFile(path, [{ spec: "general", contract: contract() }], {
      signal: controller.signal,
      progressInterval: 100,
      tempDirectory: directory,
      uniquePartitions: 8,
      onProgress: () => {
        progressCalls++;
        controller.abort(new Error("synthetic stream cancellation"));
      }
    }), /synthetic stream cancellation/);
    assert.equal(progressCalls, 1);
    assert.deepEqual(await readdir(directory), ["input.csv"]);
  });
});

test("cancellation before materialized uniqueness scanning cannot publish a result", async () => {
  const rows = Array.from({ length: 1000 }, (_, index) => `${String(index).padStart(3, "0")},Name ${index},Active`).join("\n");
  await withTempFile(`Id,Name,Status\n${rows}\n`, async (path, directory) => {
    const controller = new AbortController();
    let enteredMaterializedPhase = false;
    await assert.rejects(validateCsvFile(path, [{ spec: "general", contract: contract() }], {
      signal: controller.signal,
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8,
      onRunProgress: progress => {
        if (progress.phase === "validating" && progress.totalRows === 1000) {
          enteredMaterializedPhase = true;
          controller.abort(new Error("synthetic materialized cancellation"));
        }
      }
    }), /synthetic materialized cancellation/);
    assert.equal(enteredMaterializedPhase, true);
    assert.deepEqual(await readdir(directory), ["input.csv"]);
  });
});

test("disk-backed uniqueness finalization observes cancellation and cleans its store", async () => {
  const directory = await mkdtemp(join(tmpdir(), "csv-contract-unique-cancel-"));
  const store = new PartitionedUniquenessStore(directory, 8, 64);
  const controller = new AbortController();
  try {
    for (let row = 1; row <= 1000; row++) store.add(0, "duplicate", row);
    let duplicates = 0;
    await assert.rejects(store.findDuplicates(() => {
      duplicates++;
      controller.abort(new Error("synthetic uniqueness finalization cancellation"));
    }, controller.signal), /synthetic uniqueness finalization cancellation/);
    assert.equal(duplicates, 1);
  } finally {
    store.dispose();
  }
  assert.deepEqual(await readdir(directory), []);
  await rm(directory, { recursive: true, force: true });
});

test("disk-backed group finalization observes cancellation and cleans its store", async () => {
  const directory = await mkdtemp(join(tmpdir(), "csv-contract-group-cancel-"));
  const store = new PartitionedGroupStore(directory, 8, 64);
  const controller = new AbortController();
  try {
    for (let row = 1; row <= 1000; row++) store.add(0, `group-${row}`, `Group ${row}`, "value", row);
    let groups = 0;
    await assert.rejects(store.readGroups(() => {
      groups++;
      controller.abort(new Error("synthetic group finalization cancellation"));
    }, controller.signal), /synthetic group finalization cancellation/);
    assert.equal(groups, 1);
  } finally {
    store.dispose();
  }
  assert.deepEqual(await readdir(directory), []);
  await rm(directory, { recursive: true, force: true });
});

test("streaming validator applies multiple contracts in one pass", async () => {
  await withTempFile("Id,Name,Status\n001,Ada,Active\n002,Grace,Inactive\n", async (path, directory) => {
    const output = await validateCsvFile(path, [
      { spec: "general", contract: contract() },
      {
        spec: "spot",
        contract: {
          version: 1,
          schema: { columns: { Id: { presence: "required" }, Name: { presence: "required" }, Status: { presence: "required" } } },
          rowTests: [{ id: "grace", select: { Id: "002" }, expect: { cells: { Name: { equals: "Grace" } } } }]
        }
      }
    ], { progressInterval: 0, tempDirectory: directory, uniquePartitions: 8 });
    assert.equal(output.valid, true);
    assert.equal(output.performance.passes, 1);
    assert.deepEqual(output.runs.map((run) => run.result.rowCount), [2, 2]);
  });
});

test("disk-partitioned uniqueness catches duplicates without retaining all rows", async () => {
  await withTempFile("Id,Name,Status\n001,Ada,Active\n002,Grace,Inactive\n001,Ada Again,Active\n", async (path, directory) => {
    const output = await validateCsvFile(path, [{ spec: "general", contract: contract() }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    assert.equal(output.valid, false);
    assert.ok(output.runs[0].result.issues.some((issue) => issue.code === "NOT_UNIQUE"));
  });
});

test("uniqueness scan handles records larger than its read chunk", async () => {
  const largeValue = "x".repeat(1024 * 1024 + 100);
  await withTempFile(`Id\n${largeValue}\n${largeValue}\n`, async (path, directory) => {
    const output = await validateCsvFile(path, [{
      spec: "large-key",
      contract: {
        version: 1,
        schema: {
          columns: {
            Id: { presence: "required", constraints: { unique: true } }
          }
        }
      }
    }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    assert.equal(output.valid, false);
    assert.ok(output.runs[0].result.issues.some((issue) => issue.code === "NOT_UNIQUE"));
  });
});

test("issue output is bounded while the total issue count remains accurate", async () => {
  await withTempFile("Id,Name,Status\nBAD,,Pending\nBAD,,Pending\nBAD,,Pending\n", async (path, directory) => {
    const output = await validateCsvFile(path, [{ spec: "general", contract: contract() }], {
      maxIssues: 2,
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    const result = output.runs[0].result;
    assert.equal(result.valid, false);
    assert.equal(result.issues.length, 2);
    assert.equal(result.truncated, true);
    assert.ok(result.issueCount > result.issues.length);
  });
});

test("empty and ragged CSVs produce explicit diagnostics", async () => {
  await withTempFile("", async (path) => {
    const output = await validateCsvFile(path, [{ spec: "general", contract: contract() }], { progressInterval: 0 });
    assert.ok(output.runs[0].result.issues.some((issue) => issue.code === "CSV_EMPTY"));
  });
  await withTempFile("Id,Name,Status\n001,Ada\n", async (path, directory) => {
    const output = await validateCsvFile(path, [{ spec: "general", contract: contract() }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    assert.ok(output.runs[0].result.issues.some((issue) => issue.code === "RAGGED_ROW"));
  });
});

test("streaming group rules defer completeness checks until every row has been read", async () => {
  await withTempFile("Person,Balance\n1,City Gross\n2,City Gross\n1,City Subject\n2,City Subject\n1,City Withheld\n2,City Withheld\n", async (path, directory) => {
    const grouped: CsvContract = {
      version: 1,
      schema: { columns: { Person: { presence: "required" }, Balance: { presence: "required" } } },
      groupRules: [{
        id: "city-family",
        when: { column: "Balance", operator: "contains", value: "City" },
        groupBy: ["Person"],
        require: { column: "Balance", contains: ["Gross", "Subject", "Withheld"] }
      }]
    };
    const output = await validateCsvFile(path, [{ spec: "grouped", contract: grouped }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    assert.equal(output.valid, true);
    assert.equal(output.runs[0].result.issueCount, 0);
  });
});

test("streaming rules report missing group members and preserve warning-only success", async () => {
  await withTempFile("Person,Balance,Value\n1,County Gross,-25\n1,County Subject,10\n", async (path, directory) => {
    const grouped: CsvContract = {
      version: 1,
      schema: {
        columnOrder: "exact",
        columns: {
          Person: { presence: "required" },
          Balance: { presence: "required" },
          Value: { presence: "required" }
        }
      },
      rules: [{
        id: "negative-county-gross",
        severity: "warning",
        when: { column: "Balance", operator: "equals", value: "County Gross" },
        expect: { column: "Value", operator: "greaterThanOrEqual", value: 0 }
      }],
      groupRules: [{
        id: "county-family",
        when: { column: "Balance", operator: "contains", value: "County" },
        groupBy: ["Person"],
        require: { column: "Balance", contains: ["Gross", "Subject", "Withheld"] }
      }]
    };
    const output = await validateCsvFile(path, [{ spec: "grouped", contract: grouped }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    const result = output.runs[0].result;
    assert.equal(result.valid, false);
    assert.equal(result.warningCount, 1);
    assert.equal(result.errorCount, 1);
    assert.ok(result.issues.some((issue) => issue.code === "GROUP_REQUIRED_VALUE_MISSING"));
    assert.ok(result.issues.some((issue) => issue.severity === "warning"));
  });
});

test("streaming validation preserves test importance in graded health", async () => {
  await withTempFile("Email,Required\nAlice@Example.com,\n", async (path, directory) => {
    const weighted: CsvContract = {
      version: 1,
      schema: { columns: { Email: { presence: "required" }, Required: { presence: "required" } } },
      rules: [
        {
          id: "email-lowercase",
          importance: 0.25,
          expect: { column: "Email", operator: "matches", value: "^[a-z0-9._%+-]+@[a-z0-9.-]+$" }
        },
        {
          id: "required-data",
          importance: 1,
          expect: { column: "Required", operator: "notBlank" }
        }
      ]
    };
    const output = await validateCsvFile(path, [{ spec: "weighted", contract: weighted }], {
      progressInterval: 0,
      tempDirectory: directory,
      uniquePartitions: 8
    });
    const result = output.runs[0].result;
    assert.equal(result.valid, false);
    assert.equal(result.issues.find((issue) => issue.testId === "email-lowercase")?.importance, 0.25);
    assert.equal(result.issues.find((issue) => issue.testId === "required-data")?.importance, 1);
    assert.equal(result.ruleOutcomes?.find((outcome) => outcome.id === "email-lowercase")?.importance, 0.25);
    assert.equal(result.ruleOutcomes?.find((outcome) => outcome.id === "required-data")?.importance, 1);
    assert.ok(resultHealth(result, "FAIL", "graded").score < 85);
  });
});
