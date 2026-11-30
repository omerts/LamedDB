import { startLocalPostgres } from "../src/index.js";

const dir = process.argv[2];

if (dir === undefined || dir === "") {
  throw new Error("data directory is required");
}

await startLocalPostgres(dir);
process.stdout.write("ready\n");
await new Promise(() => {});
