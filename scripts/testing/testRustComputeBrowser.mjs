import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'vite';
const root = fileURLToPath(new URL('../../', import.meta.url)),
  require = createRequire(import.meta.url);
const scratch = path.join(root, 'scratch'),
  output = fs.mkdtempSync(path.join(scratch, 'rust-browser-'));
const csp = fs
  .readFileSync(path.join(root, 'index.html'), 'utf8')
  .match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
if (!csp) throw Error('Missing production CSP');
const fixture = `
import {rankSearchTracks,searchQueryVariants} from './src/shared/utils/searchRanking.ts';
import {initializeRustCompute,probe} from './src/shared/compute/rustCore.ts';
import {createWaveSongMatrix} from './src/shared/compute/waveSongMatrix.ts';
import {buildWaveSongIdentity} from './src/shared/utils/waveIdentity.ts';
import {sequenceWaveTracks,resequenceWaveQueue} from './src/shared/utils/waveQueue.ts';
import {resequenceWaveQueueInWorker,disposeWaveWorker} from './src/shared/compute/waveWorkerClient.ts';
import * as reference from './tests/fixtures/waveBeforeFullRust.mjs';
import {rankingCase,moods} from './tests/helpers/waveRankingCases.mjs';
window.computeResult=(async()=>{
 const bytes=await (await fetch(new URL('compute/soso-core.wasm',document.baseURI))).arrayBuffer();
 if(!await initializeRustCompute(bytes))throw Error('Required Rust module failed under production CSP');
 const studio={id:'studio',title:'Группа крови',artist:{name:'Кино'},source:'youtube',searchTopRank:1};
 const live={...studio,id:'live',title:'Группа крови (концерт)',searchTopRank:undefined};
 if(rankSearchTracks([live,studio],'Кино')[0]!==studio||rankSearchTracks([studio,live],'Кино Группа крови live')[0]!==live||!searchQueryVariants('rbyj').includes('кино'))throw Error('Rust browser search ranking failed');
 if(!await reference.initializeRustCompute(await (await fetch(new URL('compute/reference.wasm',document.baseURI))).arrayBuffer()))throw Error('Reference module failed');
 const c=rankingCase(120,40,80,3),songs=c.tracks.map(t=>buildWaveSongIdentity(t));
 const matrix=createWaveSongMatrix(songs,[],[]);if(!matrix)throw Error('Missing native matrix');
 for(let i=0;i<songs.length;i++)for(let j=0;j<songs.length;j++)
  if(matrix.sameSong(i,j)!==reference.areSameWaveSong(songs[i],songs[j]))throw Error('Ordered pair mismatch');
 for(const mood of moods){
  const args=[c.tracks,mood,c.familiar,c.limit,c.options],before=probe.calls;
  if(JSON.stringify(sequenceWaveTracks(...args))!==JSON.stringify(reference.sequenceWaveTracks(...args)))throw Error('Queue changed '+mood);
  if(probe.calls!==before+1)throw Error('Queue must execute exactly one native job');
  const reseq=[c.tracks,-1,mood,c.familiar,c.options.artistFeedback,c.options.recentTracks,c.options.offeredTracks,c.options];
  const expected=resequenceWaveQueue(...reseq),syncCalls=probe.calls;
  const actual=await resequenceWaveQueueInWorker(...reseq);
  if(probe.calls!==syncCalls)throw Error('Worker calculation ran on the renderer thread');
  if(JSON.stringify(actual)!==JSON.stringify(expected))throw Error('Worker queue changed '+mood);
  if(actual.some(track=>!c.tracks.includes(track)))throw Error('Worker replaced Track objects');
  const adaptive=reseq.slice();
  adaptive[7]={...c.options,novelty:'fresh'};
  const adaptiveExpected=resequenceWaveQueue(...adaptive);
  const adaptiveActual=await resequenceWaveQueueInWorker(...adaptive);
  if(JSON.stringify(adaptiveActual)!==JSON.stringify(adaptiveExpected))throw Error('Adaptive worker differs '+mood);
 }
 const fixed=Array.from({length:25},(_,i)=>({id:'s'+i,title:'Tune '+i,artist:{name:'Artist '+i},duration:180,album:{},source:'soundcloud'}));
 const openingTracks=[];
 for(let visit=0;visit<5;visit++){
  const result=await resequenceWaveQueueInWorker(fixed,-1,'default',[],new Map(),[],visit?fixed:[],{novelty:'balanced',openingTracks});
  if(result.length!==25 || result.slice(0,5).some(track=>openingTracks.includes(track)))throw Error('Repeated Flow opening in worker');
  openingTracks.push(...result.slice(0,5).reverse());
 }
 // Match the three familiarity classes in waveListeningBias.test.mjs. A style
 // match alone does not tell the worker whether the artist has been heard.
 const groups=['library','familiar','same'];
 const pool=groups.flatMap((group,idx) => fixed.map((track,i)=>({...track,id:group+i,title:group+' '+i,artist:{name:group+' artist '+i},waveModeGroup:group,waveSeedWeight:idx===0?2:undefined})));
 const familiar=pool.filter(t=>t.waveModeGroup!=='same').map(t=>t.artist.name);
 const tasteTracks=pool.filter(t=>t.waveModeGroup==='library');
 for(const [mood,expected] of [['default',[7,7,6]],['discover',[1,3,16]],['mix',[5,5,10]],['energy',[6,7,7]],['chill',[6,7,7]]]){
  const candidates=pool.map(t=>({...t,genre:mood==='chill'?'ambient':'metal'}));
  const ranked=await resequenceWaveQueueInWorker(candidates,-1,mood,familiar,new Map(),[],[],{novelty:'balanced',openingTracks:[],tasteTracks});
  const counts=groups.map(group=>ranked.slice(0,20).filter(t=>t.waveModeGroup===group).length);
  if(counts.join()!==expected.join())throw Error('Incorrect worker shares for '+mood+': '+counts.join());
 }
 const large=rankingCase(1000,300,1000);let ticks=0,maxGap=0,last=performance.now();
 const timer=setInterval(()=>{const now=performance.now();maxGap=Math.max(maxGap,now-last);last=now;ticks++;},4);
 const start=performance.now();
 const result=await resequenceWaveQueueInWorker(large.tracks,-1,'mix',large.familiar,large.options.artistFeedback,large.options.recentTracks,large.options.offeredTracks,large.options);
 const elapsedMs=performance.now()-start;clearInterval(timer);disposeWaveWorker();
 if(result.length!==1000 || ticks<3)throw Error('Renderer heartbeat stalled during worker computation');
 let dynamicJavaScriptBlocked=false;try{new Function('return 1')();}catch(error){dynamicJavaScriptBlocked=error instanceof EvalError;}
 if(!dynamicJavaScriptBlocked)throw Error('CSP unexpectedly allowed general JavaScript eval');
 return {ok:true,flowOpeners:openingTracks.length,orderedPairs:14400,modes:6,workerModes:6,workerTracks:1000,elapsedMs,ticks,maxGapMs:maxGap,dynamicJavaScriptBlocked};
})().catch(error=>({ok:false,message:error.message,stack:error.stack}));
`;
try {
  const built = path.join(output, 'built');
  fs.writeFileSync(
    path.join(output, 'entry.ts'),
    fixture
      .replaceAll("from './src/", "from '../../src/")
      .replaceAll("from './tests/", "from '../../tests/"),
  );
  fs.writeFileSync(
    path.join(output, 'index.html'),
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
      csp +
      '"><script type="module" src="./entry.ts"></script>',
  );
  // Compile only this isolated fixture, using Vite's actual worker asset transformation.
  await build({
    configFile: false,
    root: output,
    base: './',
    logLevel: 'warn',
    plugins: [
      {
        name: 'observe-native-job',
        enforce: 'pre',
        transform(code, id) {
          if (!/[/\\]rustCore\.ts$/.test(id)) return;
          const contents =
            code.replace('export function runRustCompute(', 'function observedRunRustCompute(') +
            '\nexport const probe={calls:0};export function runRustCompute(...args:Parameters<typeof observedRunRustCompute>){if(args[0]==="sequence_wave")probe.calls++;return observedRunRustCompute(...args);}';
          return { code: contents, map: null };
        },
      },
    ],
    build: { outDir: built, minify: false },
  });
  fs.mkdirSync(path.join(built, 'compute'));
  fs.copyFileSync(
    path.join(root, 'public/compute/soso-core.wasm'),
    path.join(built, 'compute/soso-core.wasm'),
  );
  fs.copyFileSync(
    path.join(root, 'tests/fixtures/waveBeforeFullRust.wasm'),
    path.join(built, 'compute/reference.wasm'),
  );
  const main = `const {fixture,ChromiumPage,network}=require(${JSON.stringify(require.resolve('./browserFixture.cjs'))});const path=require('node:path');const timer=setTimeout(()=>fixture.exit(1),30000);fixture.start().then(async()=>{let external=0;network.onBeforeRequest((details,reply)=>{const ok=/^(file|data|devtools):/.test(details.url);if(!ok)external++;reply({cancel:!ok});});const win=new ChromiumPage();await win.loadFile(path.join(__dirname,'built/index.html'));const result=await win.evaluate('window.computeResult');require('node:fs').writeFileSync(path.join(__dirname,'..','rust-chromium-result.json'),JSON.stringify({...result,externalRequests:external},null,2));console.log('RUST_CHROMIUM_OK '+JSON.stringify({...result,externalRequests:external}));clearTimeout(timer);await win.close();fixture.exit(result?.ok&&external===0?0:1);}).catch(error=>{console.error(error);clearTimeout(timer);fixture.exit(1);});`;
  fs.writeFileSync(path.join(output, 'main.cjs'), main);
  const env = { ...process.env };
  const result = spawnSync(process.execPath, [path.join(output, 'main.cjs')], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'inherit',
    timeout: 35000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('Rust Chromium integration failed: ' + result.status);
} finally {
  if (path.dirname(output) !== scratch || !path.basename(output).startsWith('rust-browser-'))
    throw Error('Unsafe fixture directory');
  fs.rmSync(output, { recursive: true, force: true });
}
