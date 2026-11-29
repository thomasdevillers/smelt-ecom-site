import { captureRedisDomain } from "./capture-redis-domain";
if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--read-only") {
  console.error("Explicit --read-only required.");
  process.exitCode = 1;
} else {
  captureRedisDomain(
    "cart-voucher-capture",
    "Cart campaigns, receipts, opt-out/recovery links and voucher bodies/reservation evidence",
    ["smelt:cart-email:*", "smelt:vouchers:*"],
  )
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch(() => {
      console.error("Cart/voucher capture stopped; no private business data logged.");
      process.exitCode = 1;
    });
}
