import { runEngraverAndFingeringTests } from './engraver-and-fingering.test.mjs';
import { runMissedMeasureTests } from './missed-measure.test.mjs';
import { runParsersAndA4Tests } from './parsers-and-a4.test.mjs';
import { runScoreFollowerTests } from './score-follower.test.mjs';
import { runTuningTests } from './tuning-and-pins.test.mjs';

await runParsersAndA4Tests();
await runEngraverAndFingeringTests();
await runTuningTests();
await runMissedMeasureTests();
const res = await runScoreFollowerTests();
console.table(res.summaryRows);
if (!res.allPass) {
  console.error('\nFAIL: One or more acoustic score-follower benchmarks fell below threshold!');
  process.exit(1);
}
console.log('\nALL TESTS PASSED!');
