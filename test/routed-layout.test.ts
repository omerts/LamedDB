import { describe, expect, it } from "vitest";

import {
  LamedDB,
  LamedError,
  SINGLE_STORE_ENGINE_ID,
  type CollectionInfo,
  type RecordEnvelope,
} from "../src/index.js";
import { startTestServer } from "./helpers.js";
import { openRoutedEngines, partitionOwner } from "./routed-store.js";
import { POSTGRES_URL_REQUIRED } from "./test-engine.js";

const SPLIT_IDS = ["memory-a", "memory-b"] as const;

const NAMES = ["orders", "tickets", "events", "notes", "users", "invoices", "payments", "shipments"];

describe("routed engine layout", () => {
  it("registers one memory engine and serves it through the router", async () => {
    const opened = await openRoutedEngines({ engine: "memory", layout: "single" });
    const started = await startTestServer({ service: opened.service });

    try {
      expect([...opened.stores.keys()]).toEqual([SINGLE_STORE_ENGINE_ID]);

      const created = await started.db.admin.createCollection("orders", { fields: { status: "string" } });
      const written = await started.db.collection("orders").put("a", { status: "open" });

      expect(created).toEqual({ name: "orders", fields: { status: "string" } });
      expect(await opened.stores.get(SINGLE_STORE_ENGINE_ID)?.getRecord("orders", "a")).toEqual(written);
    } finally {
      await started.server.close();
      await opened.close();
    }
  });

  it("serves disjoint collections from two engines and matches a single engine", async () => {
    const leftName = NAMES.find((name) => partitionOwner(name, SPLIT_IDS) === "memory-a");
    const rightName = NAMES.find((name) => partitionOwner(name, SPLIT_IDS) === "memory-b");

    expect(leftName).toBeDefined();
    expect(rightName).toBeDefined();

    if (leftName === undefined || rightName === undefined) {
      throw new Error("expected the sample names to land on both engines");
    }

    const split = await openRoutedEngines({ engine: "memory", layout: "split" });
    const single = await openRoutedEngines({ engine: "memory", layout: "single" });
    const splitServer = await startTestServer({ service: split.service });
    const singleServer = await startTestServer({ service: single.service });

    try {
      expect([...split.stores.keys()]).toEqual([...SPLIT_IDS]);

      const splitLeft = await roundTrip(splitServer.db, leftName, async () => {
        expect(await split.stores.get("memory-a")?.getRecord(leftName, "a")).toMatchObject({
          id: "a",
          version: 1,
        });
        expect(await split.stores.get("memory-b")?.getCollection(leftName)).toBeNull();
      });
      const splitRight = await roundTrip(splitServer.db, rightName, async () => {
        expect(await split.stores.get("memory-b")?.getRecord(rightName, "a")).toMatchObject({
          id: "a",
          version: 1,
        });
        expect(await split.stores.get("memory-a")?.getCollection(rightName)).toBeNull();
      });
      const singleLeft = await roundTrip(singleServer.db, leftName);
      const singleRight = await roundTrip(singleServer.db, rightName);

      expect(splitLeft).toEqual(singleLeft);
      expect(splitRight).toEqual(singleRight);
      expect(await split.stores.get("memory-a")?.getCollection(leftName)).toBeNull();
      expect(await split.stores.get("memory-b")?.getCollection(rightName)).toBeNull();
    } finally {
      await splitServer.server.close();
      await singleServer.server.close();
      await split.close();
      await single.close();
    }
  });

  it("refuses to open postgres without a database URL", async () => {
    await expect(openRoutedEngines({ engine: "postgres", layout: "single" })).rejects.toThrow(POSTGRES_URL_REQUIRED);
    await expect(openRoutedEngines({ engine: "postgres", layout: "split", databaseUrl: "   " })).rejects.toThrow(
      /Refusing to use the in-memory engine/,
    );
  });
});

interface RoundTrip {
  created: CollectionInfo;
  written: RecordEnvelope;
  read: RecordEnvelope;
  listed: string[];
  afterDelete: string;
}

async function roundTrip(db: LamedDB, name: string, whileStored?: () => Promise<void>): Promise<RoundTrip> {
  const created = await db.admin.createCollection(name, { fields: { status: "string" } });
  const collection = db.collection(name);
  const written = await collection.put("a", { status: "open" });
  const read = await collection.get("a");
  const page = await collection.list();

  if (whileStored !== undefined) {
    await whileStored();
  }

  await collection.delete("a", { ifVersion: written.version });

  let afterDelete = "present";

  try {
    await collection.get("a");
  } catch (error) {
    if (!(error instanceof LamedError)) {
      throw error;
    }

    afterDelete = error.code;
  }

  if (afterDelete !== "not_found") {
    throw new Error("expected the deleted record to be missing");
  }

  await db.admin.deleteCollection(name);

  return {
    created,
    written,
    read,
    listed: page.records.map((record) => record.id),
    afterDelete,
  };
}
