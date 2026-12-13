/** Operator-supplied public judged candidates only; no network or user
 * account data. JSON array, <=32 MiB. Run: bun scripts/evaluate-discovery-relevance.ts <fixture.json> */
import {readFileSync,statSync} from 'node:fs';
import {validateJudgedQueries,calibrateRelevance} from '../src/lib/semantic/relevance-evaluation';
const file=process.argv[2];
if(!file||process.argv.length!==3)throw Error('provide one local public judged fixture JSON file');
const stat=statSync(file);
if(!stat.isFile()||stat.size>32*1024*1024)throw Error('fixture exceeds 32 MiB or is not a file');
const input=validateJudgedQueries(JSON.parse(readFileSync(file,'utf8')));
if(!input.some(q=>q.split==='holdout'))throw Error('holdout split required');
console.log(JSON.stringify(calibrateRelevance(input),null,2));
