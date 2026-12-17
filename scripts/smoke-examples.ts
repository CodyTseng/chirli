import { spawnSync } from "node:child_process";
const examples = [
  "shopping",
  "commands",
  "history",
  "session",
  "ai-handler",
  "protocol-modes",
  "signers",
  "nipcd",
  "interop",
  "storage",
  "allowlist",
  "public",
  "async-reply",
];
for (const name of examples) {
  console.log(`\nRunning example: ${name}`);
  const result = spawnSync(process.execPath, [`dist/examples/${name}.js`], {
    stdio: "inherit",
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `Example ${name} failed (${result.status ?? result.signal})`,
    );
}
console.log(`\nAll ${examples.length} offline examples passed.`);
