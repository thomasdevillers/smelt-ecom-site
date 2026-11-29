import { captureRedisDomain } from "./capture-redis-domain";
if (process.argv.slice(2).length !== 1 || process.argv[2] !== "--read-only") {
  console.error("Explicit --read-only required.");
  process.exitCode = 1;
} else {
  captureRedisDomain(
    "review-outreach-capture",
    "Review outreach receipts and original refund-campaign delivery history",
    ["smelt:review-outreach:*", "smelt:review-refund-campaign:*"],
  )
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch(() => {
      console.error("Review outreach capture stopped; no customer/message data logged.");
      process.exitCode = 1;
    });
}
