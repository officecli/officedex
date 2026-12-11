import { readFile } from "node:fs/promises";

const reports = process.argv.slice(2);
if (!reports.length) throw new Error("Usage: node e2e/report-live-stage-ttfc.mjs <Playwright report.json> [...]");

const suites = [
  { name: "PPT", title: "generates a presentation", targetMs: 8000 },
  { name: "XLSX", title: "generates a workbook", targetMs: 10000 },
  { name: "DOCX", title: "generates a Word document", targetMs: 6000 },
];
const metrics = ["first_real_content", "first_native_frame"];
const results = suites.map(({ name, targetMs }) => ({ suite: name, targetMs, samples: [], incomplete: 0, failed: 0 }));

async function attachment(run, name) {
  const value = run.attachments?.find(item => item.name === name);
  if (!value) return undefined;
  return JSON.parse(value.body ? Buffer.from(value.body, "base64").toString() : await readFile(value.path, "utf8"));
}

async function collect(scope) {
  for (const spec of scope.specs ?? []) {
    const index = suites.findIndex(suite => spec.title.startsWith(suite.title));
    if (index === -1) continue;
    const result = results[index];
    for (const test of spec.tests) {
      const run = test.results.at(-1);
      if (!run || run.status === "skipped") continue;
      if (run.status !== "passed") {
        result.failed++;
        continue;
      }
      const artifact = await attachment(run, "host-artifact");
      const traces = await attachment(run, "live-stage-trace");
      const trace = traces?.find(item => item.taskId === artifact?.taskId);
      const sample = Object.fromEntries(metrics.map(name => [name, trace?.marks.find(mark => mark.name === name)?.ms ?? null]));
      if (!metrics.every(name => Number.isFinite(sample[name]) && sample[name] >= 0)) result.incomplete++;
      result.samples.push(sample);
    }
  }
  for (const child of scope.suites ?? []) await collect(child);
}

for (const file of reports) await collect(JSON.parse(await readFile(file, "utf8")));

function summarize(samples, metric) {
  const times = samples.map(sample => sample[metric]).filter(value => value !== null).sort((a, b) => a - b);
  if (!times.length) return { count: 0, p50: null, max: null };
  const middle = Math.floor(times.length / 2);
  return { count: times.length, p50: times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2, max: times.at(-1) };
}

console.log(JSON.stringify({
  unit: "ms since task.start",
  suites: results.map(result => ({ ...result,
    summary: Object.fromEntries(metrics.map(metric => [metric, summarize(result.samples, metric)])),
  })),
}, null, 2));
