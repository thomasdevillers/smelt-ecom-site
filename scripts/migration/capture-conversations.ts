/** Bounded read-only capture of all saved-conversation namespaces, not rate limits. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Source, encryptArchive, privateDirectory, sha256, snapshotMany } from "./baseline";

async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const url = process.env.UPSTASH_REDIS_REST_URL,
    token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Existing source credentials required.");
  const key = await readFile(".local/migration/backup.key");
  if (key.length !== 32) throw new Error("Existing backup key required.");
  const directory = resolve(".local/migration", `conversation-capture-${Date.now()}`);
  await privateDirectory(directory);
  const source = new Source(url, token);
  const startedAt = new Date().toISOString();
  let keys = 0,
    unstable = 0;
  async function* records() {
    yield {
      kind: "header",
      version: 1,
      startedAt,
      sourceFingerprint: sha256(url!),
      scope: "smelt:ask-hat:conversations:*",
      consistency: "online incremental domain scan; not point-in-time",
    };
    const seen = new Set<string>();
    let cursor = "0";
    do {
      const result = (await source.command([
        "SCAN",
        cursor,
        "MATCH",
        "smelt:ask-hat:conversations:*",
        "COUNT",
        100,
      ])) as [string, string[]];
      cursor = String(result[0]);
      const names = result[1].filter((name) => {
        if (seen.has(name)) return false;
        seen.add(name);
        return true;
      });
      for (let offset = 0; offset < names.length; offset += 25) {
        const snapshots = await snapshotMany(source, names.slice(offset, offset + 25));
        for (const row of snapshots) {
          if (!row) throw new Error("A conversation source vanished during capture.");
          keys++;
          unstable += Number(row.unstable);
          yield row;
        }
      }
    } while (cursor !== "0");
    yield { kind: "footer", keys, localFiles: 0, completedAt: new Date().toISOString() };
  }
  const archive = resolve(directory, "baseline.jsonl.gz.aes");
  await encryptArchive(archive, key, records());
  const summary = {
    startedAt,
    completedAt: new Date().toISOString(),
    scope: "saved conversations only",
    sourceFingerprint: sha256(url),
    keys,
    unstable,
    archiveSha256: sha256(await readFile(archive)),
    directory,
    sourceWrites: false,
    providerActions: false,
  };
  await writeFile(resolve(directory, "summary.json"), JSON.stringify(summary, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify(summary, null, 2));
  if (unstable) process.exitCode = 1;
}
main().catch(() => {
  console.error(
    "Read-only conversation capture stopped. No credentials or customer payloads logged.",
  );
  process.exitCode = 1;
});
