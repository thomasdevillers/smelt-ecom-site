import { captureRedisDomain } from "./capture-redis-domain";
async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const result = await captureRedisDomain(
    "email-audit-capture",
    "Email audit snapshots and handled markers only",
    ["smelt:email-audit:*"],
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.unstable) process.exitCode = 1;
}
main().catch(() => {
  console.error("Read-only email audit capture stopped; no private data logged.");
  process.exitCode = 1;
});
