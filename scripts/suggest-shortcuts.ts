import { clusterAdhocRuns, formatShortcutReport, loadAdhocRuns } from '../src/suggestShortcuts.js';

function readFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const args = process.argv.slice(2);
const days = parsePositiveInt(readFlag(args, '--days'), 30);
const minCount = parsePositiveInt(readFlag(args, '--min-count'), 3);
const minTotalSeconds = parsePositiveInt(readFlag(args, '--min-seconds'), 120);
const project = readFlag(args, '--project')?.trim() || undefined;
const asJson = args.includes('--json');

const runs = loadAdhocRuns({ days, project });
const candidates = clusterAdhocRuns(runs, { minCount, minTotalSeconds });

if (asJson) {
  console.log(JSON.stringify({ meta: { scanned: runs.length, days, project: project ?? null, minCount, minTotalSeconds }, candidates }, null, 2));
} else {
  console.log(formatShortcutReport(candidates, { scanned: runs.length, days, project }));
}
