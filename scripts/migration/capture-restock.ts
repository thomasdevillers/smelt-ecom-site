import { captureRedisDomain } from "./capture-redis-domain";
async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const result = await captureRedisDomain(
    "restock-capture",
    "Restock business lists and scoped rate counters",
    ["smelt:restock:v1:*", "smelt:restock-email:v1:*"],
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.unstable) process.exitCode = 1;
}
main().catch(() => {
  console.error("Read-only restock capture stopped; no contact data logged.");
  process.exitCode = 1;
});
