/** Operator-supplied public judged candidates only; no network or user
 * account data. JSON array, <=32 MiB. Run: bun scripts/evaluate-discovery-relevance.ts <fixture.json> */
import {openSync,fstatSync,readSync,closeSync} from 'node:fs';
import {validateJudgedQueries,calibrateRelevance} from '../src/lib/semantic/relevance-evaluation';
const file=process.argv[2],limit=32*1024*1024;
if(!file||process.argv.length!==3)throw Error('provide one local public judged fixture JSON file');
// Check and consume the same open descriptor, not a subsequently reopened
// path. Bound allocation and actual read even if another process grows it.
const fd=openSync(file,'r');
let source:string;
try{
 const stat=fstatSync(fd);
 if(!stat.isFile()||stat.size>limit)throw Error('fixture exceeds 32 MiB or is not a file');
 const buffer=Buffer.alloc(stat.size+1);
 let count=0;
 while(count<buffer.length){
   const n=readSync(fd,buffer,count,buffer.length-count,null);
   if(!n)break;count+=n;
 }
 if(count!==stat.size||fstatSync(fd).size!==stat.size)throw Error('fixture changed during read');
 source=buffer.subarray(0,count).toString('utf8');
}finally{closeSync(fd);}
const input=validateJudgedQueries(JSON.parse(source));
if(!input.some(q=>q.split==='holdout'))throw Error('holdout split required');
console.log(JSON.stringify(calibrateRelevance(input),null,2));
