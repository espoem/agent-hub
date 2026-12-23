/** Usage: tsx scripts/execution-metrics.ts results.json. Exit code 0 only if every metric was measured and holds. */
import { readFileSync } from 'node:fs';
import { judge, loadMetrics } from '../src/core/execution/metrics';

const verdicts = judge(loadMetrics(), JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')));
for (const v of verdicts)
	console.log(
		`${v.pass ? 'PASS' : 'FAIL'}  ${v.id.padEnd(34)} ${v.value === null ? 'not measured' : Number(v.value.toFixed(2))}  (${v.limit})`,
	);
process.exitCode = verdicts.every((v) => v.pass) ? 0 : 1;
