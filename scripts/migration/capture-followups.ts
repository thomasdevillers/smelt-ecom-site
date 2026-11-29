import { captureRedisDomain } from "./capture-redis-domain";
if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--read-only") {
  console.error("Explicit --read-only required.");
  process.exitCode = 1;
} else {
  captureRedisDomain("followup-capture", "Checkout leads, consent, owner notices and due queues", [
    "smelt:followup:*",
  ])
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch(() => {
      console.error("Followup capture stopped; no customer data logged.");
      process.exitCode = 1;
    });
}
