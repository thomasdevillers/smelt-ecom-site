import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Source, encryptArchive, privateDirectory, sha256, snapshotMany } from "./baseline";

/** Fixed caller-owned patterns only. Source commands remain allowlisted reads. */
export async function captureRedisDomain(name: string, scope: string, patterns: string[]) {
  const url = process.env.UPSTASH_REDIS_REST_URL,
    token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Existing source credentials required.");
  const key = await readFile(".local/migration/backup.key");
  if (key.length !== 32) throw new Error("Existing backup key required.");
  const directory = resolve(".local/migration", `${name}-${Date.now()}`);
  await privateDirectory(directory);
  const source = new Source(url, token),
    startedAt = new Date().toISOString();
  let keys = 0,
    unstable = 0;
  async function* records() {
    yield {
      kind: "header",
      version: 1,
      startedAt,
      sourceFingerprint: sha256(url!),
      scope: patterns,
      consistency: "online incremental domain scan; not point-in-time",
    };
    const seen = new Set<string>();
    for (const pattern of patterns) {
      let cursor = "0";
      do {
        const result = (await source.command(["SCAN", cursor, "MATCH", pattern, "COUNT", 100])) as [
          string,
          string[],
        ];
        cursor = String(result[0]);
        const names = result[1].filter((name) => {
          if (seen.has(name)) return false;
          seen.add(name);
          return true;
        });
        for (let offset = 0; offset < names.length; offset += 25)
          for (const row of await snapshotMany(source, names.slice(offset, offset + 25))) {
            if (!row) throw new Error("A domain source vanished during capture.");
            keys++;
            unstable += Number(row.unstable);
            yield row;
          }
      } while (cursor !== "0");
    }
    yield { kind: "footer", keys, localFiles: 0, completedAt: new Date().toISOString() };
  }
  const archive = resolve(directory, "baseline.jsonl.gz.aes");
  await encryptArchive(archive, key, records());
  const summary = {
    startedAt,
    completedAt: new Date().toISOString(),
    scope,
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
  return summary;
}
