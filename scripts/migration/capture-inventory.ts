import { captureRedisDomain } from "./capture-redis-domain";
if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--read-only") {
  console.error("Explicit --read-only required.");
  process.exitCode = 1;
} else {
  captureRedisDomain(
    "inventory-capture",
    "Stock balances, preorder batches/capacities, original allocations and legacy commit evidence",
    ["smelt:inventory:*", "smelt:preorders:*"],
  )
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch(() => {
      console.error("Inventory capture stopped; no private business records logged.");
      process.exitCode = 1;
    });
}
