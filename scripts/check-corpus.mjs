import { corpusReport } from "./lib/corpus.mjs";

const strict = process.argv.includes("--strict");
const report = corpusReport();
console.log(JSON.stringify(report, null, 2));
if (strict && report.incomplete) process.exitCode = 2;
