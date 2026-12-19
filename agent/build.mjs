import path from "node:path";
import { build } from "esbuild";

const root = process.cwd();

await build({
  entryPoints: {
    agent: path.join(root, "agent", "src", "main.ts"),
    "agent-cli": path.join(root, "agent", "src", "cli.ts"),
  },
  outdir: path.join(root, "agent", "dist"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: false,
  minify: false,
  alias: {
    "@": path.join(root, "src"),
  },
  logLevel: "info",
});

console.log("Build agent selesai: agent/dist/agent.js & agent/dist/agent-cli.js");
