/** All saved-conversation namespaces, never question rate limits. */
import { captureRedisDomain } from "./capture-redis-domain";
async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const summary = await captureRedisDomain("conversation-capture", "saved conversations only", [
    "smelt:ask-hat:conversations:*",
  ]);
  console.log(JSON.stringify(summary, null, 2));
  if (summary.unstable) process.exitCode = 1;
}
main().catch(() => {
  console.error(
    "Read-only conversation capture stopped. No credentials or customer payloads logged.",
  );
  process.exitCode = 1;
});
