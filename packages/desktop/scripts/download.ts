import { createHash } from "node:crypto";

export async function download(url: string, sha256: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned ${response.status}.`);
  const content = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(content).digest("hex") !== sha256)
    throw new Error(`${url} does not match its checksum.`);
  return content;
}
