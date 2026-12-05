import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("quiet cloud setup reports the provisioning process's failure", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "loupist-cloud-setup-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Only the child setup shell is stubbed. Exercise the actual quiet wrapper.
  writeFileSync(join(directory, "sh"), "#!/bin/sh\necho 'setup failed' >&2\nexit 37\n", { mode: 0o700 });
  const script = fileURLToPath(new URL("./cloud-setup.sh", import.meta.url));
  const result = spawnSync("/bin/sh", [script, "--quiet"], {
    env: { ...process.env, PATH: directory + ":" + process.env.PATH, TMPDIR: directory },
    encoding: "utf8",
  });
  assert.equal(result.status, 37);
  assert.equal(result.stderr.trim(), "setup failed");
  assert.equal(result.stdout, "");
});
