/** Read-only exact reference registry, never email-based ownership inference. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { databaseConfig } from "../../lib/db/config";
import { encryptArchive, privateDirectory, sha256 } from "./baseline";
async function main() {
  if (process.argv.slice(2).join(" ") !== "--read-only")
    throw new Error("Read-only option required.");
  const key = await readFile(".local/migration/backup.key");
  const pool = new Pool({
    connectionString: databaseConfig(process.env, "migration").connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    options: "-c default_transaction_read_only=on",
  });
  try {
    const records = await pool.query<{ environment: "live" | "test"; reference: string }>(
      "select environment, reference from orders where environment in ('live','test') order by environment, reference",
    );
    const directory = resolve(".local/migration", `notification-reference-capture-${Date.now()}`);
    await privateDirectory(directory);
    const archive = resolve(directory, "references.jsonl.gz.aes"),
      capturedAt = new Date().toISOString();
    await encryptArchive(
      archive,
      key,
      (async function* () {
        yield {
          version: 1,
          source: "Neon exact order reference registry",
          capturedAt,
          records: records.rows,
        };
      })(),
    );
    const summary = {
      capturedAt,
      references: records.rows.length,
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
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error(
    "Read-only notification reference capture stopped; no references or credentials logged.",
  );
  process.exitCode = 1;
});
