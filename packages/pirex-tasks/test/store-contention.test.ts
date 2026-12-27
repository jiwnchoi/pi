import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Store } from "../lib/store.ts";
import { loadConfig } from "../lib/config.ts";

const roots: string[] = [];
const stores: Store[] = [];
function makeStore(root?: string): Store {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), "pirex-contention-"));
    roots.push(root);
  }
  const store = new Store(root);
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SQLite contention", () => {
  it("opens an initialized registry without competing for the writer lock", () => {
    const writer = makeStore();
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const reader = makeStore(writer.root);
      expect(reader.list("owner")).toEqual([]);
    } finally {
      writer.db.exec("ROLLBACK");
    }
  }, 10000);

  it("admits and completes concurrent submissions from independent connections", async () => {
    const store = makeStore();
    await Promise.all(
      Array.from(
        { length: 6 },
        (_, index) =>
          new Promise<void>((resolve, reject) => {
            const worker = new Worker(
              `
        const { workerData } = require("node:worker_threads");
        (async () => {
          const { Store } = await import(workerData.module);
          const { loadConfig } = await import(workerData.config);
          const store = new Store(workerData.root);
          try {
            const spec = { cwd: store.root, config: loadConfig(store.root, false, store.root), context: "", launchContext: {} };
            for (let iteration = 0; iteration < 10; iteration++) {
              const task = store.submit("owner", "shell", workerData.name, spec, "s");
              store.finish(task.run_id, "succeeded", 0);
            }
          } finally { store.close(); }
        })().catch((error) => { console.error(error); process.exitCode = 1; });
      `,
              {
                eval: true,
                workerData: {
                  root: store.root,
                  name: `Worker ${index}`,
                  module: new URL("../lib/store.ts", import.meta.url).href,
                  config: new URL("../lib/config.ts", import.meta.url).href,
                },
              },
            );
            worker.once("error", reject);
            worker.once("exit", (code) =>
              code === 0 ? resolve() : reject(new Error(`Worker exited with code ${code}`)),
            );
          }),
      ),
    );
    expect(store.list("owner")).toHaveLength(60);
    expect(store.all("SELECT * FROM runs WHERE state='succeeded'")).toHaveLength(60);
    expect(store.all("SELECT * FROM notification_outbox")).toHaveLength(60);
  });

  it("acknowledges observed notifications once in a single transaction and isolates owners", () => {
    const store = makeStore();
    const spec = {
      cwd: store.root,
      config: loadConfig(store.root, false, store.root),
      context: "",
      launchContext: {},
    };
    const first = store.submit("owner", "shell", "First", spec, "s");
    const second = store.submit("owner", "shell", "Second", spec, "s");
    const foreign = store.submit("other", "shell", "Other", spec, "s");
    for (const task of [first, second, foreign]) store.finish(task.run_id, "succeeded", 0);
    const ids = new Set([first, second, foreign].map((task) => `done_${task.run_id}`));
    store.db.exec(`CREATE TABLE acknowledgements(id TEXT);
      CREATE TRIGGER record_ack AFTER UPDATE OF delivered ON notification_outbox
      BEGIN INSERT INTO acknowledgements VALUES(NEW.id); END;`);
    expect(store.acknowledge("owner", ids)).toBe(2);
    expect(store.all("SELECT * FROM acknowledgements")).toHaveLength(2);
    const writer = makeStore(store.root);
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      expect(store.acknowledge("owner", ids)).toBe(0);
      expect(store.acknowledge("owner", new Set())).toBe(0);
    } finally {
      writer.db.exec("ROLLBACK");
    }
    expect(store.all("SELECT * FROM acknowledgements")).toHaveLength(2);
    expect(store.acknowledge("other", ids)).toBe(1);
  });

  it("migrates an older registry atomically and preserves tasks", () => {
    const store = makeStore();
    const task = store.submit(
      "owner",
      "shell",
      "Test",
      {
        cwd: store.root,
        config: loadConfig(store.root, false, store.root),
        context: "",
        launchContext: {},
      },
      "session:test",
    );
    store.db.exec(`DELETE FROM schema_migrations WHERE version > 1;
      ALTER TABLE tasks DROP COLUMN hidden;
      ALTER TABLE runs DROP COLUMN rex_source;
      ALTER TABLE runs DROP COLUMN rex_inspection;`);
    const migrated = makeStore(store.root);
    expect(migrated.task("owner", task.id)).toMatchObject({
      state: "queued",
      hidden: 0,
      rex_source: null,
      rex_inspection: null,
    });
    expect(
      migrated.get<{ version: number }>("SELECT MAX(version) version FROM schema_migrations")
        ?.version,
    ).toBe(2);
  });
});
