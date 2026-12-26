import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareNestedMountpoints } from "./mountpoints.ts";

for (const byDescriptor of [true, false]) {
  const strategy = byDescriptor ? "by descriptor" : "by path";

  test(`nested workspace and file mountpoints are created with server ownership (${strategy})`, () => {
    const directory = mkdtempSync(join(tmpdir(), "mountpoints-"));
    try {
      const tmp = join(directory, "tmp"),
        workspace = join(directory, "workspace"),
        file = join(directory, "source.txt");
      mkdirSync(tmp);
      mkdirSync(workspace);
      writeFileSync(file, "source");
      const mounts = [
        { source: tmp, target: "/tmp" },
        { source: workspace, target: "/tmp/project" },
        { source: file, target: "/tmp/project/config/file.txt" },
      ];
      prepareNestedMountpoints(mounts, byDescriptor);
      assert.equal(statSync(join(tmp, "project")).uid, process.getuid!());
      assert.equal(statSync(join(workspace, "config/file.txt")).uid, process.getuid!());
      writeFileSync(join(workspace, "config/file.txt"), "keep existing data");
      prepareNestedMountpoints(mounts, byDescriptor);
      assert.equal(readFileSync(join(workspace, "config/file.txt"), "utf8"), "keep existing data");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`mountpoint preparation refuses symlink traversal (${strategy})`, () => {
    const directory = mkdtempSync(join(tmpdir(), "mountpoints-"));
    try {
      const parent = join(directory, "parent"),
        outside = join(directory, "outside");
      mkdirSync(parent);
      mkdirSync(outside);
      symlinkSync(outside, join(parent, "escape"));
      assert.throws(
        () =>
          prepareNestedMountpoints(
            [
              { source: parent, target: "/tmp" },
              { source: outside, target: "/tmp/escape/new" },
            ],
            byDescriptor,
          ),
        /Cannot prepare nested/,
      );
      assert.equal(existsSync(join(outside, "new")), false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`read-only parent mounts require existing targets and are never modified (${strategy})`, () => {
    const directory = mkdtempSync(join(tmpdir(), "mountpoints-"));
    try {
      const parent = join(directory, "parent"),
        source = join(directory, "source");
      mkdirSync(parent);
      mkdirSync(source);
      const mounts = [
        { source: parent, target: "/refs", readOnly: true },
        { source, target: "/refs/child" },
      ];
      assert.throws(() => prepareNestedMountpoints(mounts, byDescriptor), /Cannot prepare nested/);
      assert.equal(existsSync(join(parent, "child")), false);
      mkdirSync(join(parent, "child"));
      prepareNestedMountpoints(mounts, byDescriptor);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
