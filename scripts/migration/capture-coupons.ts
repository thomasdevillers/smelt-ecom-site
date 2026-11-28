import { captureRedisDomain } from "./capture-redis-domain";
async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const result = await captureRedisDomain(
    "coupon-capture",
    "Coupon codes, counters, reservations and customer sets",
    ["smelt:coupons:*"],
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.unstable) process.exitCode = 1;
}
main().catch(() => {
  console.error("Read-only coupon capture stopped; no codes or customer values logged.");
  process.exitCode = 1;
});
