import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import esbuild from 'esbuild';
const root = fileURLToPath(new URL('../../', import.meta.url)),
  require = createRequire(import.meta.url);
const directory = path.join(root, 'scratch/equalizer-chromium');
fs.mkdirSync(directory, { recursive: true });
await esbuild.build({
  entryPoints: [path.join(root, 'scripts/testing/equalizerRenderer.tsx')],
  outdir: directory,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  logLevel: 'silent',
});
fs.writeFileSync(
  path.join(directory, 'index.html'),
  '<!doctype html><html class="dark"><meta charset="utf-8"><link rel="stylesheet" href="equalizerRenderer.css"><body style="margin:0;background:#141619;font-family:system-ui"><div id="root"></div><script src="equalizerRenderer.js"></script></body></html>',
);
const main = `const {fixture,ChromiumPage,network}=require(${JSON.stringify(require.resolve('./browserFixture.cjs'))}),fs=require('node:fs'),path=require('node:path');
const directory=${JSON.stringify(directory)};
const deadline=setTimeout(()=>{console.error('Equalizer test timeout');fixture.exit(1)},45000);
fixture.start().then(async()=>{
 const window=new ChromiumPage({width:1060,height:780});
 await window.loadFile(path.join(directory,'index.html'));
 await window.devtools.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
 const result=await window.evaluate('globalThis.runEqualizerChecks()');
 if(result.ok){
  const slider=await window.evaluate('(()=>{const svg=document.querySelector(".equalizer-graph"),p=svg.createSVGPoint(),c=document.querySelectorAll("[role=slider]")[4];p.x=Number(c.getAttribute("cx"));p.y=Number(c.getAttribute("cy"));const q=p.matrixTransform(svg.getScreenCTM());return {x:Math.round(q.x),y:Math.round(q.y)};})()');
  window.sendInputEvent({type:'mouseMove',...slider});
  window.sendInputEvent({type:'mouseDown',...slider,button:'left',clickCount:1});
  window.sendInputEvent({type:'mouseMove',x:slider.x,y:slider.y-30,button:'left'});
  window.sendInputEvent({type:'mouseUp',x:slider.x,y:slider.y-30,button:'left',clickCount:1});
  await new Promise(resolve=>setTimeout(resolve,120));
  const gain=await window.evaluate('Number(document.querySelectorAll("[role=slider]")[4].getAttribute("aria-valuenow"))');
  if(gain<=-1){result.ok=false;result.error='Real pointer drag failed';}else result.results.push({pointerDragGain:gain});
  await window.evaluate('document.querySelector(".equalizer-precise input").focus();document.querySelector(".equalizer-precise input").select()');
  await window.insertText('-');await new Promise(resolve=>setTimeout(resolve,30));
  await window.insertText('6');await new Promise(resolve=>setTimeout(resolve,60));
  const precise=await window.evaluate('Number(document.querySelectorAll("[role=slider]")[4].getAttribute("aria-valuenow"))');
  if(precise!==-6){result.ok=false;result.error='Negative gain keyboard entry failed: '+precise;}else result.results.push({preciseGain:precise});
  await window.evaluate('document.querySelector(".equalizer-precise input").blur()');
  await window.devtools.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await window.evaluate('document.querySelector(".equalizer-panel-top button").click()');
  await new Promise(resolve=>setTimeout(resolve,60));
  const reducedMotionY=await window.evaluate('Number(document.querySelector(".equalizer-handle").getAttribute("cy"))');
  if(Math.abs(reducedMotionY-118)>0.1){result.ok=false;result.error='Reduced motion should snap to neutral';}else result.results.push({reducedMotion:'respected'});
  await window.devtools.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await window.capturePage();await new Promise(resolve=>setTimeout(resolve,200));
  const image=await window.capturePage();fs.writeFileSync(path.join(directory,'preview.png'),image.toPNG());
 }
 console.log(JSON.stringify(result));fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(result,null,2));clearTimeout(deadline);await window.close();fixture.exit(result.ok?0:1);
}).catch(error=>{console.error(error);clearTimeout(deadline);fixture.exit(1)});`;
const target = path.join(directory, 'main.cjs');
fs.writeFileSync(target, main);
const env = { ...process.env };
const code = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [target], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'inherit',
  });
  child.once('error', reject);
  child.once('exit', resolve);
});
process.exitCode = code ?? 1;
