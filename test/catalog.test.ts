import { expect, it } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareToolFreeCatalog } from "../src/catalog.js";

it("refuses unsupported Codex versions and unusable catalogs without falling back to native tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-catalog-"));
  try {
    const binary = join(root, "codex");
    await writeFile(binary, '#!/bin/sh\necho "codex-cli 0.179.0"\n', { mode: 0o700 });
    await expect(prepareToolFreeCatalog(binary, root, root)).rejects.toThrow("has not been verified");
    await writeFile(binary, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.180.0"; else echo '{"models":[]}'; fi
`);
    await expect(prepareToolFreeCatalog(binary, root, root)).rejects.toThrow("Could not prepare");
    expect(await readdir(root)).toEqual(["codex"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
