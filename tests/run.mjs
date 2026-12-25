import { build } from "esbuild";
import { spawnSync } from "node:child_process";
await build({ entryPoints: ["tests/unit.test.ts"], bundle: true, platform: "node", format: "esm", outfile: ".test/unit.mjs", logLevel: "error" });
process.exit(spawnSync(process.execPath, ["--test", ".test/unit.mjs"], { stdio: "inherit" }).status ?? 1);
