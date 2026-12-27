import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
const root = fileURLToPath(new URL('../../', import.meta.url)),
  require = createRequire(import.meta.url);
const scratch = path.join(root, 'scratch'),
  folder = fs.mkdtempSync(path.join(scratch, 'background-memory-'));
try {
  const contents = `
import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {BlackHoleBackground} from './src/shared/components/BlackHoleBackground';
import {WeatherEffects} from './src/shared/components/WeatherEffects';
import {ListeningSceneBackground} from './src/shared/components/ListeningSceneBackground';
import {WallpaperBackground} from './src/shared/components/WallpaperBackground';
window.state={themePreset:'blackhole',weatherMode:'rain',sceneIntensity:'quiet',paused:false,wallpaperPath:'tone.wav',wallpaperDim:0,wallpaperBlur:0};
window.paint=()=>window.dispatchEvent(new Event('change-fixture'));
const root=createRoot(document.getElementById('root'));
root.render(<><BlackHoleBackground/><WeatherEffects/><ListeningSceneBackground/><WallpaperBackground/></>);
window.ready=true;`;
  await build({
    stdin: { contents, loader: 'tsx', resolveDir: root },
    outfile: path.join(folder, 'renderer.js'),
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'background-fixture',
        setup(builder) {
          builder.onResolve(
            {
              filter:
                /(?:context\/(?:ThemeContext|AudioContext)|hooks\/useBackgroundAnimationsPaused)$/,
            },
            (args) => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }),
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
            loader: 'js',
            resolveDir: root,
            contents:
              "import {useState,useEffect} from 'react';function state(){const [,redraw]=useState(0);useEffect(()=>{const change=()=>redraw(x=>x+1);window.addEventListener('change-fixture',change);return()=>window.removeEventListener('change-fixture',change);},[]);return window.state;}" +
              (args.path === 'ThemeContext'
                ? 'export const useTheme=state;'
                : args.path === 'AudioContext'
                  ? 'export const useAudioState=()=>({isPlaying:false});'
                  : 'export const useBackgroundAnimationsPaused=()=>state().paused;'),
          }));
        },
      },
    ],
  });
  fs.copyFileSync(path.join(root, 'public/icon.png'), path.join(folder, 'local-fixture.png'));
  fs.writeFileSync(
    path.join(folder, 'index.html'),
    '<!doctype html><div id="root"></div><script src="renderer.js"></script>',
  );
  const main = `
const {fixture,ChromiumPage,network}=require(${JSON.stringify(require.resolve('./browserFixture.cjs'))});const assert=require('node:assert/strict');const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const folder=process.argv[2];
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const media=http.createServer((request,response)=>{
 if(request.url!=='/file/local/local-fixture.png'){response.writeHead(404).end();return;}
 response.writeHead(200,{'Content-Type':'image/png','Access-Control-Allow-Origin':'*'});
 response.end(fs.readFileSync(path.join(folder,'local-fixture.png')));
});
fixture.start().then(async()=>{
 await new Promise(resolve=>media.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+media.address().port;
 network.onBeforeRequest(({url},permit)=>permit({cancel:!(url===origin+'/file/local/local-fixture.png'||/^(file|blob|data):/.test(url))}));
 const win=new ChromiumPage({width:1440,height:900});
 await win.addInitScript('window.__SOSO_MEDIA_ORIGIN__='+JSON.stringify(origin));
 await win.loadFile(path.join(folder,'index.html'));await delay(300);
 const results=[];
 for(const theme of ['blackhole','weather','nighttrain','cassette']){
  await win.evaluate("Object.assign(state,{themePreset:"+JSON.stringify(theme)+",paused:false});paint();");await delay(150);
  const visible=await win.evaluate("Array.from(document.querySelectorAll('canvas')).map(c=>({width:c.width,height:c.height}))");
  assert.ok(visible.some(c=>c.width>0&&c.height>0),theme+' should have a visible canvas');
  await win.evaluate("state.paused=true;paint();");await delay(100);
  const hidden=await win.evaluate("Array.from(document.querySelectorAll('canvas')).map(c=>({width:c.width,height:c.height}))");
  assert.ok(hidden.every(c=>c.width===0&&c.height===0),theme+' must release hidden buffers');
  await win.evaluate("state.paused=false;paint();");await delay(100);
  assert.ok(await win.evaluate("Array.from(document.querySelectorAll('canvas')).some(c=>c.width>0&&c.height>0)"),theme+' must redraw after restore');
  results.push({theme,visible,hidden});
 }
 await win.evaluate("Object.assign(state,{themePreset:'wallpaper',wallpaperPath:'local-fixture.png',paused:false});paint();");
 await (await win.page).waitForFunction(()=>document.querySelector('img')?.naturalWidth>0,{},{timeout:2000});
 await win.evaluate("state.paused=true;paint();");await delay(100);
 assert.equal(await win.evaluate("document.querySelectorAll('img,video').length"),0);
 fs.writeFileSync(path.join(folder,'result.json'),JSON.stringify({ok:true,results,wallpaperReleased:true},null,2));
 console.log('Decorative canvases release buffers on hide and restore on show; wallpaper unmounts.');await win.close();fixture.exit(0);
}).catch(error=>{console.error(error);fixture.exit(1);}).finally(()=>media.close());`;
  fs.writeFileSync(path.join(folder, 'main.cjs'), main);
  const env = { ...process.env };
  const result = spawnSync(process.execPath, [path.join(folder, 'main.cjs'), folder], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: 'inherit',
    timeout: 25000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Background resource regression: ' + result.status);
  fs.copyFileSync(
    path.join(folder, 'result.json'),
    path.join(scratch, 'background-memory-result.json'),
  );
} finally {
  if (path.dirname(folder) !== scratch || !path.basename(folder).startsWith('background-memory-'))
    throw new Error('Unexpected test directory');
  fs.rmSync(folder, { recursive: true, force: true });
}
