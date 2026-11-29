import { captureRedisDomain } from "./capture-redis-domain";
if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--read-only") {
  console.error("Explicit --read-only required.");
  process.exitCode = 1;
} else {
  captureRedisDomain(
    "customer-campaign-capture",
    "Thank-you recipient receipts and permanent daily attempt counters",
    ["smelt:customer-thank-you:*"],
  )
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch(() => {
      console.error("Customer campaign capture stopped; no recipient data logged.");
      process.exitCode = 1;
    });
}
