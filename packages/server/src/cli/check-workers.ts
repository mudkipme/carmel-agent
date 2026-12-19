// Checks a built server: its worker threads must start from the bundle. Image
// processing falls back to the main thread when its worker is missing, so the
// threads are observed directly.
import assert from "node:assert/strict";
import type { Worker } from "node:worker_threads";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { imageProcessor } from "../effectors/pi-durable/tools.ts";

let started = 0;
process.on("worker", (worker: Worker) => {
  worker.once("online", () => (started += 1));
  worker.once("error", (error) => {
    throw error;
  });
});

const sandbox = new CodemodeSandbox();
const result = await sandbox.execute("return 6 * 7");
await sandbox.close();
assert.deepEqual(result.ok && result.value, 42);

const bmp = Buffer.alloc(58);
bmp.write("BM");
bmp.writeUInt32LE(bmp.length, 2);
bmp.writeUInt32LE(54, 10);
bmp.writeUInt32LE(40, 14);
bmp.writeInt32LE(1, 18);
bmp.writeInt32LE(1, 22);
bmp.writeUInt16LE(1, 26);
bmp.writeUInt16LE(24, 28);
const image = await imageProcessor.prepare(bmp, "image/bmp", {
  maxWidth: 100,
  maxHeight: 100,
  maxBytes: 100_000,
});
assert.equal(image?.mimeType, "image/png");

assert.equal(started, 2, "expected the Codemode and image workers to start");
console.log("Workers started from the bundle.");
