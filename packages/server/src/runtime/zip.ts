import { Readable } from "node:stream";
import { crc32 as nativeCrc32, createDeflateRaw } from "node:zlib";

export type ZipEntry = { name: string; mtimeMs: number; open?: () => AsyncIterable<Uint8Array> };
type CentralEntry = {
  name: Uint8Array;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  headerOffset: number;
  directory: boolean;
};

const MAX_UINT32 = 0xffffffff;
const encoder = new TextEncoder();
const toBytes = (chunk: Uint8Array | string) =>
  typeof chunk === "string"
    ? encoder.encode(chunk)
    : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);

function pack(
  size: number,
  fields: ReadonlyArray<readonly [number, number, 2 | 4]>,
  tail?: Uint8Array,
) {
  const buf = new Uint8Array(size + (tail?.length ?? 0));
  const v = new DataView(buf.buffer);
  for (const [off, val, width] of fields) {
    if (width === 4) v.setUint32(off, val, true);
    else v.setUint16(off, val, true);
  }
  if (tail) buf.set(tail, size);
  return buf;
}

export async function* zipArchive(
  entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>,
): AsyncGenerator<Uint8Array> {
  const central: CentralEntry[] = [];
  let offset = 0;

  for await (const entry of entries) {
    const directory = !entry.open;
    const name = encoder.encode(directory ? `${entry.name.replace(/\/+$/, "")}/` : entry.name);
    const stamp = new Date(Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : Date.now());
    const date =
      ((Math.max(stamp.getFullYear(), 1980) - 1980) << 9) |
      ((stamp.getMonth() + 1) << 5) |
      stamp.getDate();
    const time = (stamp.getHours() << 11) | (stamp.getMinutes() << 5) | (stamp.getSeconds() >> 1);
    const flags = 0x0800 | (directory ? 0 : 0x0008);
    const method = directory ? 0 : 8;
    const headerOffset = offset;

    const header = pack(
      30,
      [
        [0, 0x04034b50, 4],
        [4, 20, 2],
        [6, flags, 2],
        [8, method, 2],
        [10, time, 2],
        [12, date, 2],
        [26, name.length, 2],
      ],
      name,
    );
    yield header;
    offset += header.length;

    let crc = 0,
      uncompressedSize = 0,
      compressedSize = 0;
    if (entry.open) {
      const counted = async function* () {
        for await (const chunk of entry.open!()) {
          const bytes = toBytes(chunk);
          crc = nativeCrc32(bytes, crc);
          uncompressedSize += bytes.length;
          yield bytes;
        }
      };
      for await (const chunk of Readable.from(counted()).pipe(createDeflateRaw())) {
        const bytes = toBytes(chunk);
        compressedSize += bytes.length;
        yield bytes;
      }
      if (uncompressedSize > MAX_UINT32 || compressedSize > MAX_UINT32 || headerOffset > MAX_UINT32)
        throw new Error(`File is too large to archive: ${entry.name}`);
      const desc = pack(16, [
        [0, 0x08074b50, 4],
        [4, crc, 4],
        [8, compressedSize, 4],
        [12, uncompressedSize, 4],
      ]);
      yield desc;
      offset += compressedSize + desc.length;
    }
    central.push({
      name,
      flags,
      method,
      time,
      date,
      crc,
      compressedSize,
      uncompressedSize,
      headerOffset,
      directory,
    });
  }

  const directoryOffset = offset;
  let directorySize = 0;
  for (const e of central) {
    const rec = pack(
      46,
      [
        [0, 0x02014b50, 4],
        [4, 20, 2],
        [6, 20, 2],
        [8, e.flags, 2],
        [10, e.method, 2],
        [12, e.time, 2],
        [14, e.date, 2],
        [16, e.crc, 4],
        [20, e.compressedSize, 4],
        [24, e.uncompressedSize, 4],
        [28, e.name.length, 2],
        [38, e.directory ? 0x10 : 0, 4],
        [42, e.headerOffset, 4],
      ],
      e.name,
    );
    yield rec;
    directorySize += rec.length;
  }
  yield pack(22, [
    [0, 0x06054b50, 4],
    [8, central.length, 2],
    [10, central.length, 2],
    [12, directorySize, 4],
    [16, directoryOffset, 4],
  ]);
}
