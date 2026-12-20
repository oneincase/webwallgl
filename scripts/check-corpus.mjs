import { corpusReport } from "./lib/corpus.mjs";
const report = corpusReport();
console.log(JSON.stringify(report, null, 2));
if (report.incomplete) process.exitCode = 2;
