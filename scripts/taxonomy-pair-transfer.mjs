import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { explorerStoragePaths } from "../species-explorer/storage-paths.mjs";
import { defaultLightroomSearchRoot } from "../species-explorer/lightroom-search-storage.mjs";
import { defaultTaxonomyRoot } from "../species-explorer/taxonomy-storage.mjs";
import { exportTaxonomyPair, importTaxonomyPair, inspectTaxonomyPair, planTaxonomyPairExport, refreshTaxonomyPair } from "../species-explorer/taxonomy-pair-transfer.mjs";

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    "package-root": { type: "string" }, "confirm-fresh-device": { type: "boolean" }, "review": { type: "string" },
  } });
  const [operation] = positionals, packageRoot = values["package-root"], confirmed = values["confirm-fresh-device"] === true, review = values.review;
  if (positionals.length !== 1 || !["plan-export", "export", "compare", "import", "refresh"].includes(operation) || !packageRoot || !path.isAbsolute(packageRoot)) {
    throw new Error("Aufruf: node scripts/taxonomy-pair-transfer.mjs plan-export|export|compare|import|refresh --package-root=<absoluter Ordner>");
  }
  if (operation === "import" && !confirmed) throw new Error("Import nur mit --confirm-fresh-device für ein neu eingerichtetes Gerät.");
  if (operation !== "import" && confirmed) throw new Error("--confirm-fresh-device gehört zum Import.");
  if (operation === "refresh" && !review) throw new Error("Folgeimport nur mit --review=<Prüfwert aus compare>.");
  if (operation !== "refresh" && review !== undefined) throw new Error("--review gehört zum Folgeimport.");
  const { dataRoot, taxonomyRoot, searchRoot } = explorerStoragePaths();
  if (path.relative(taxonomyRoot, defaultTaxonomyRoot()) || path.relative(searchRoot, defaultLightroomSearchRoot())) {
    throw new Error("Die wirksamen Taxonomie- oder Lightroom-Ordner weichen vom Explorer-Datenpfad ab.");
  }
  const input = { dataRoot, packageRoot };
  const correctionsPath = fileURLToPath(new URL("../taxonomy-reference-corrections.json", import.meta.url));
  if (operation === "plan-export") {
    const plan = await planTaxonomyPairExport(input);
    process.stdout.write(`${JSON.stringify(plan)}\n`);
  } else if (operation === "export") {
    const { pair } = await exportTaxonomyPair(input);
    process.stdout.write(`${JSON.stringify({ status: "exported", publicationId: pair.id, masterVersion: pair.masterVersion, packageId: pair.packageId })}\n`);
  } else if (operation === "compare") {
    const report = await inspectTaxonomyPair({ ...input, correctionsPath });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else if (operation === "refresh") {
    const identity = await refreshTaxonomyPair({ ...input, correctionsPath, review });
    process.stdout.write(`${JSON.stringify({ status: "refreshed", ...identity })}\n`);
  } else {
    const identity = await importTaxonomyPair({ ...input, confirmed });
    process.stdout.write(`${JSON.stringify({ status: "imported", ...identity })}\n`);
  }
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const message = error.path || error.dest ? `Dateioperation fehlgeschlagen (${error.code || "EIO"}).` : error.message;
    process.stderr.write(`Taxonomieübertragung fehlgeschlagen. ${message}\n`);
    process.exitCode = 1;
  });
}
