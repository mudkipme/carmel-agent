import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join, parse } from "node:path";
import type { ApiEvent } from "../shared/api-protocol.ts";

/** Saves the response to a request with this `id`. */
export class Download {
  readonly id = `download:${randomUUID()}`;
  /** Resolves with the file's path. */
  readonly finished: Promise<string>;
  private readonly dir: string;
  private readonly partial: string;
  private descriptor?: number;
  private name = "download";
  private resolve!: (file: string) => void;
  private reject!: (error: Error) => void;

  constructor(dir: string) {
    this.dir = dir;
    this.partial = join(dir, `${this.id.replace(":", "-")}.part`);
    this.finished = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  receive(event: ApiEvent) {
    try {
      if (event.type === "response") {
        if (event.status !== 200) throw new Error(`HTTP ${event.status}`);
        this.name = fileName(event.headers["content-disposition"]) ?? this.name;
        mkdirSync(this.dir, { recursive: true });
        this.descriptor = openSync(this.partial, "wx");
      } else if (event.type === "chunk" && this.descriptor !== undefined)
        writeSync(this.descriptor, Buffer.from(event.data, "base64"));
      else if (event.type === "end" && this.descriptor !== undefined) {
        this.close();
        const file = unusedPath(this.dir, this.name);
        renameSync(this.partial, file);
        this.resolve(file);
      } else if (event.type === "error") throw new Error(event.message);
    } catch (error) {
      this.close();
      rmSync(this.partial, { force: true });
      this.reject(error as Error);
    }
  }

  private close() {
    if (this.descriptor !== undefined) closeSync(this.descriptor);
    this.descriptor = undefined;
  }
}

function fileName(disposition = "") {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  return (
    encoded &&
    decodeURIComponent(encoded)
      // eslint-disable-next-line no-control-regex
      .replaceAll(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .replace(/[. ]+$/, "")
  );
}

function unusedPath(dir: string, fullName: string) {
  const { name, ext } = parse(fullName);
  let file = join(dir, fullName);
  for (let count = 1; existsSync(file); count++) file = join(dir, `${name} (${count})${ext}`);
  return file;
}
