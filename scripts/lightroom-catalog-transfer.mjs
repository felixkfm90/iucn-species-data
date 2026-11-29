import { parseArgs } from "node:util";
import { createLightroomCatalogTransfer } from "../species-explorer/lightroom-catalog-transfer.mjs";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    catalog: { type: "string" }, "package-root": { type: "string" }, "catalog-id": { type: "string" },
    "base-revision": { type: "string" }, "expected-revision": { type: "string" }, destination: { type: "string" },
    "allow-missing-companion": { type: "boolean" },
  } });
  const [operation] = positionals;
  const options = {
    inspect: ["catalog"],
    prepare: ["catalog", "package-root", "catalog-id", "base-revision", "allow-missing-companion"],
    verify: ["package-root"],
    restore: ["package-root", "destination", "expected-revision"],
  };
  if (positionals.length !== 1 || !Object.hasOwn(options, operation)
    || Object.keys(values).some(key => !options[operation].includes(key))
    || options[operation].some(key => !["catalog-id", "base-revision", "allow-missing-companion"].includes(key) && !values[key])) {
    throw new Error("Aufruf: node scripts/lightroom-catalog-transfer.mjs inspect|prepare|verify|restore mit den jeweiligen Pfaden und Kennungen.");
  }
  const transfer = createLightroomCatalogTransfer(), catalogPath = values.catalog, packageRoot = values["package-root"];
  let result;
  if (operation === "inspect") result = await transfer.inspectSource({ catalogPath });
  if (operation === "prepare") result = await transfer.prepare({ catalogPath, packageRoot, catalogId: values["catalog-id"],
    baseRevision: values["base-revision"], allowMissingCompanion: values["allow-missing-companion"] });
  if (operation === "verify") result = await transfer.verify({ packageRoot });
  if (operation === "restore") result = await transfer.restore({ packageRoot, destination: values.destination, expectedRevision: values["expected-revision"] });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`Katalogübergabe abgebrochen. ${error.message}\n`);
  process.exitCode = 1;
}
