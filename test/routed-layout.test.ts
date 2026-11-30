import { describe, expect, it } from "vitest";

import {
  LamedDB,
  LamedError,
  SINGLE_STORE_ENGINE_ID,
  memoryStoreDescriptor,
  type CollectionInfo,
  type RecordEnvelope,
  type Store,
} from "../src/index.js";
import { startTestServer } from "./helpers.js";
import { openRoutedEngines, partitionOwner, routedStoreFor } from "./routed-store.js";
import { POSTGRES_URL_REQUIRED } from "./test-engine.js";

const SPLIT_IDS = ["memory-a", "memory-b"] as const;

const NAMES = ["orders", "tickets", "events", "notes", "users", "invoices", "payments", "shipments"];

describe("routed engine layout", () => {
  it("registers one memory engine and serves it through the router", async () => {
    const resources: Array<{ close(): Promise<void> }> = [];

    try {
      const opened = await openRoutedEngines({ engine: "memory", layout: "single" });

      resources.push(opened);

      const started = await startTestServer({ service: opened.service });

      resources.push(started.server);
      expect([...opened.stores.keys()]).toEqual([SINGLE_STORE_ENGINE_ID]);

      const created = await started.db.admin.createCollection("orders", { fields: { status: "string" } });
      const written = await started.db.collection("orders").put("a", { status: "open" });

      expect(created).toEqual({ name: "orders", fields: { status: "string" } });
      expect(await opened.stores.get(SINGLE_STORE_ENGINE_ID)?.getRecord("orders", "a")).toEqual(written);
    } finally {
      await closeResources(resources);
    }
  });

  it("serves disjoint collections from two engines and matches a single engine", async () => {
    expect(partitionOwner("orders", SPLIT_IDS)).toBe("memory-b");
    expect(partitionOwner("tickets", SPLIT_IDS)).not.toBe(partitionOwner("orders", SPLIT_IDS));

    const leftName = NAMES.find((name) => partitionOwner(name, SPLIT_IDS) === "memory-a");
    const rightName = NAMES.find((name) => partitionOwner(name, SPLIT_IDS) === "memory-b");

    expect(leftName).toBeDefined();
    expect(rightName).toBeDefined();

    if (leftName === undefined || rightName === undefined) {
      throw new Error("expected the sample names to land on both engines");
    }

    const resources: Array<{ close(): Promise<void> }> = [];

    try {
      const split = await openRoutedEngines({ engine: "memory", layout: "split" });

      resources.push(split);

      const single = await openRoutedEngines({ engine: "memory", layout: "single" });

      resources.push(single);

      const splitServer = await startTestServer({ service: split.service });

      resources.push(splitServer.server);

      const singleServer = await startTestServer({ service: single.service });

      resources.push(singleServer.server);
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
      await closeResources(resources);
    }
  });

  it("refuses to open postgres without a database URL", async () => {
    await expect(openRoutedEngines({ engine: "postgres", layout: "single" })).rejects.toThrow(POSTGRES_URL_REQUIRED);
    await expect(openRoutedEngines({ engine: "postgres", layout: "split", databaseUrl: "   " })).rejects.toThrow(
      /Refusing to use the in-memory engine/,
    );
  });
});

describe("RoutedStore record routes", () => {
  it("rejects a record route that does not advertise getCollection and does not call storage", async () => {
    const calls: string[] = [];
    const tracking = new Proxy({} as Store, {
      get(_target, property) {
        if (property === "then") {
          return undefined;
        }

        return () => {
          calls.push(String(property));

          return Promise.reject(new Error(`storage call ${String(property)}`));
        };
      },
    });
    const descriptor = memoryStoreDescriptor();

    descriptor.operations = ["putRecord", "getRecord", "deleteRecord", "listRecords", "listChanges"];

    const routed = routedStoreFor(tracking, descriptor, "partial");
    const record = {
      collection: "orders",
      id: "a",
      data: { status: "open" },
      createOnly: false,
      collectionRevision: 1,
    };

    expect(() => routed.putRecord(record)).toThrow(expect.objectContaining({ code: "internal" }));
    expect(() => routed.getRecord("orders", "a")).toThrow(expect.objectContaining({ code: "internal" }));
    expect(() => routed.deleteRecord("orders", "a", { ifVersion: 1 })).toThrow(
      expect.objectContaining({ code: "internal" }),
    );
    expect(() =>
      routed.listRecords({
        collection: "orders",
        collectionRevision: 1,
        filters: [],
        sort: { field: "id", direction: "asc" },
        limit: 1,
      }),
    ).toThrow(expect.objectContaining({ code: "internal" }));
    expect(() =>
      routed.listChanges({
        collection: "orders",
        collectionRevision: 1,
        limit: 1,
      }),
    ).toThrow(expect.objectContaining({ code: "internal" }));
    expect(calls).toEqual([]);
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

async function closeResources(resources: Array<{ close(): Promise<void> }>): Promise<void> {
  const errors: unknown[] = [];

  for (const resource of resources.reverse()) {
    try {
      await resource.close();
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length > 0) {
    throw errors[0];
  }
}
