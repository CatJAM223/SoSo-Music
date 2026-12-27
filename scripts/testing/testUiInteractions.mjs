import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
const root = fileURLToPath(new URL('../../', import.meta.url)),
  require = createRequire(import.meta.url);
const scratch = path.join(root, 'scratch'),
  output = fs.mkdtempSync(path.join(scratch, 'ui-interactions-'));
const mutation = process.env.SOSO_UI_TEST_MUTATION || '';
if (!['', 'player-button'].includes(mutation)) throw Error('Unknown UI test mutation');
let mutations = 0;
const entry = `
import React,{createContext,useContext,useState} from 'react';
import {createRoot} from 'react-dom/client';
import wasm from './public/compute/soso-core.wasm';
import {initializeRustCompute} from './src/shared/compute/rustCore';
import {TrackTable} from './src/desktop/ui/components/TrackTable';
import {TrackRow as DesktopRow} from './src/desktop/ui/components/TrackRow';
import {PlayerBar as DesktopBar} from './src/desktop/ui/components/PlayerBar';
import {Sidebar} from './src/desktop/ui/components/Sidebar';
import {SearchBar} from './src/desktop/ui/components/SearchBar';
import {QueueDrawer} from './src/shared/components/QueueDrawer';
import {SearchAlbumResults} from './src/shared/components/SearchAlbumResults';
import {DiscoverView as DesktopDiscover} from './src/desktop/ui/pages/DiscoverView';
import {PlaylistView} from './src/desktop/ui/pages/PlaylistView';
import {TitleBar} from './src/desktop/ui/components/TitleBar';
import {FixtureAudioState} from './src/shared/context/AudioContext';
const art=color=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="'+color+'"/></svg>');
window.tracks=['First','Second'].map((title,i)=>({id:'sc_'+(i+1),title,source:'soundcloud',artist:{name:'Fixture Artist'},duration:180,album:{title:'Fixture',cover:art(i?'#7b57ce':'#dfb52b')}}));
const initial={currentTrack:null,currentTime:0,duration:180,isPlaying:false,isLoadingTrack:false,isWaveStarting:false,isWaveActive:false,waveMood:'default',waveSource:'all',queue:window.tracks,queueIndex:0,shuffledUpcomingIndices:[],likedTrackIds:new Set(),dislikedTrackIds:new Set(),cachedTrackIds:new Set(),savedAlbumIds:new Set(),followedArtistIds:new Set(),snippetTrack:null,isSnippetPlaying:false,volume:.5,isMuted:false,repeatMode:'off',isShuffle:false,isVolumeNormalizationEnabled:true,crossfadeDuration:4,sleepTimerMode:'off',sleepTimerRemaining:null};
window.fixturePosition=0;
window.actions=[];
const sleepListeners=new Set();
window.setAnimationSleep=value=>sleepListeners.forEach(listener=>listener(value));
const bridge=new Proxy({getAnimationsPaused:async()=>false,onAnimationsPaused:listener=>{sleepListeners.add(listener);return()=>sleepListeners.delete(listener);},listeningRoomRequest:async request=>{if(request.op==='command')window.roomCommands=(window.roomCommands||[]).concat(request.payload);return {status:"idle"};},onListeningRoomSession:listener=>{window.setRoomSession=listener;return()=>{};},getCharts:async()=>({tracks:{data:[]}}),hasLyrics:async()=>false,getChords:async()=>null},{get:(target,key)=>target[key]??(async()=>[])});
bridge.getWindowVisible=async()=>true;
bridge.onWindowVisible=()=>()=>{};
window.desktopAPI=bridge;
const waveSearchOptions=()=>({});
function Fixture(){
 const [state,setState]=useState(initial),[layout,setLayout]=useState('desktop'),[mode,setMode]=useState('rows'),[view,setView]=useState('discover'),[queueOpen,setQueueOpen]=useState(false);
 window.setQueueOpen=setQueueOpen;
 window.updateFixture=patch=>setState(previous=>({...previous,...patch}));
 window.showFixture=(nextLayout,nextMode='rows')=>{window.actions=[];setState({...initial});setLayout(nextLayout);setMode(nextMode);};
 const startWave=mood=>{window.actions.push('wave:'+mood);setState(previous=>({...previous,isWaveStarting:true,isWaveActive:true,isLoadingTrack:true,waveMood:mood}));};
 window.fixtureControls={
  getPlaybackTime:()=>window.fixturePosition,
  seek:seconds=>{window.actions.push('seek:'+seconds);window.fixturePosition=seconds;setState(previous=>({...previous,currentTime:seconds}));},
  playTrack:track=>{window.actions.push('play:'+track.id);setState(previous=>({...previous,currentTrack:track,isPlaying:false,isLoadingTrack:true}));},
  togglePlay:()=>{window.actions.push('toggle');setState(previous=>({...previous,isPlaying:previous.isLoadingTrack?false:!previous.isPlaying,isLoadingTrack:false}));},
  startWave,waveSearchOptions,
  changeWaveMood:mood=>{if(!state.isWaveActive)return startWave(mood);window.actions.push('mood:'+mood);setState(previous=>({...previous,waveMood:mood}));},
  setWaveSource:source=>{window.actions.push('source:'+source);setState(previous=>({...previous,waveSource:source}));},
  stopWave:()=>{window.actions.push('stop-wave');setState(previous=>({...previous,isWaveStarting:false,isWaveActive:false,isLoadingTrack:false}));},
  isOfflineCached:()=>false,toggleLike:()=>window.actions.push('like'),isTrackDisliked:()=>false,
 };
 const Row=DesktopRow,Bar=DesktopBar,Discover=DesktopDiscover;
 const noop=()=>{};
 if(mode==='table') return <FixtureAudioState.Provider value={state}>
   <main style={{width:616}}><TrackTable tracks={window.tracks} onNavigateToAlbum={album=>window.fixtureAlbum=album.title} onOpenAddToPlaylist={noop}/></main>
 </FixtureAudioState.Provider>;
 if(mode==='playlist') return <FixtureAudioState.Provider value={state}>
   <TitleBar currentPageLabel="Fixture playlist"/>
   <PlaylistView playlist={{id:'fixture-playlist',name:'Fixture playlist',cover_url:art('#7b57ce')}} onOpenAddToPlaylist={noop} onPlaylistUpdated={noop} onPlaylistDeleted={noop}/>
 </FixtureAudioState.Provider>;
 return <FixtureAudioState.Provider value={state}><div className="p-5"><button id="press-target" className="rounded-lg px-4 py-2 bg-soso-brand text-black">Control</button><button id="disabled-target" disabled className="ml-4 rounded-lg px-4 py-2">Disabled</button></div><main key={layout+mode} className="soso-view-enter px-4 pb-32">{mode==='motion'?<div className="flex gap-6 h-96"><Sidebar currentView={view} onNavigate={setView} onOpenCreatePlaylist={noop} onOpenSettings={noop} refreshPlaylistsTrigger={0}/><div className="flex-1 pt-4"><SearchAlbumResults albums={[{id:'album_1',title:'Measured album',artist:{name:'Fixture'},cover:art('#7b57ce')}]} onOpenAlbum={()=>window.actions.push('album')}/></div></div>:mode==='wave'?<Discover onNavigate={noop} onNavigateToArtist={noop} onOpenAddToPlaylist={noop}/>:window.tracks.map((track,index)=><Row key={track.id} track={track} index={index} playlistContext={window.tracks} onOpenAddToPlaylist={noop}/>)}</main><Bar onToggleQueue={()=>setQueueOpen(value=>!value)} isQueueOpen={queueOpen} onToggleLyrics={noop} onOpenAddToPlaylist={noop}/><QueueDrawer isOpen={queueOpen} onClose={()=>setQueueOpen(false)}/></FixtureAudioState.Provider>;
}
const root=createRoot(document.getElementById('root'));
window.fixtureComputeReady=initializeRustCompute(wasm).then(ready=>{if(ready)root.render(<Fixture/>);return ready;});
window.showSearchFixture=(initialQuery,queueAction=false)=>{
  window.searchActions=[];
  bridge.getSearchHistory=async()=>[{id:1,query:'Previous search'}];
  bridge.getLibraryPage=async request=>({
    kind:'tracks',items:queueAction&&request.query==='Fixture'?[{deezer_id:'sc_local',title:'Fixture Local',artist:'Local artist',duration:180}]:[]
  });
  bridge.getListeningHistory=async()=>queueAction?[{track_id:'sc_recent',title:'Fixture Recent',artist:'Recent artist',source:'soundcloud'}]:[];
  bridge.getAutocomplete=async()=>{
    if(queueAction)await new Promise(resolve=>{window.finishAutocomplete=resolve;});
    return [
    {id:'artist',type:'artist',title:'Fixture Artist',source:'soundcloud'},
    {id:'record',type:'album',title:'Fixture Album',artist:'Example Artist',source:'soundcloud'},
    {id:'song',type:'track',title:'Fixture Song',artist:'Example Artist',source:'soundcloud',track:{id:'sc_song',title:'Fixture Song',artist:{name:'Example Artist'},album:{title:'Fixture Album'},source:'soundcloud',duration:180,preview:''}}
    ];
  };
  root.render(<main key={initialQuery+queueAction}><SearchBar initialQuery={initialQuery} onSearch={query=>window.searchActions.push(['search',query])} onPlayTrack={track=>window.searchActions.push(['play',track.id])} onPlayNext={queueAction?(track=>window.searchActions.push(['next',track.id])):undefined} onNavigateToArtist={artist=>window.searchActions.push(['artist',artist.id])} onNavigateToAlbum={album=>window.searchActions.push(['album',album.id])}/><button id="after-search">After search</button></main>);
};
`;
try {
  await build({
    stdin: { contents: entry, loader: 'tsx', resolveDir: root },
    outfile: path.join(output, 'fixture.js'),
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    loader: { '.png': 'file', '.webp': 'file', '.wasm': 'binary' },
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [
      {
        name: 'isolated-player-button-mutation',
        setup(builder) {
          if (!mutation) return;
          builder.onLoad(
            { filter: /desktop[/\\]ui[/\\]components[/\\]PlayerBar\.tsx$/ },
            (args) => {
              const source = fs.readFileSync(args.path, 'utf8');
              const before = 'onClick={togglePlay}';
              if (source.split(before).length !== 2)
                throw Error('Player button mutation must match once');
              mutations++;
              return { contents: source.replace(before, 'onClick={() => {}}'), loader: 'tsx' };
            },
          );
        },
      },
      {
        name: 'services-only',
        setup(builder) {
          builder.onResolve(
            {
              filter: /(?:context\/(?:AudioContext|ToastContext)|bridge\/platformBridge)(?:\.ts)?$/,
            },
            (args) => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }),
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => {
            if (args.path.endsWith('AudioContext'))
              return {
                resolveDir: root,
                loader: 'js',
                contents:
                  'import React,{createContext,useContext} from "react";export const FixtureAudioState=createContext({});export const useAudioState=()=>useContext(FixtureAudioState);export const useAudioProgress=()=>({...useContext(FixtureAudioState),bufferedRanges:[]});export const useSnippetProgress=()=>0;export const useAudioControls=()=>new Proxy(window.fixtureControls,{get:(target,key)=>target[key]??(()=>{})});',
              };
            if (args.path.endsWith('ToastContext'))
              return { loader: 'js', contents: 'export const emitToast=()=>{};' };
            return {
              loader: 'js',
              contents:
                'export const platformBridge=new Proxy({getTastePolicy:async()=>({revision:0,exclusions:[]}),getCharts:async()=>({tracks:{data:[]}}),hasLyrics:async()=>false,getChords:async()=>null,getLibraryPage:(...args)=>window.desktopAPI.getLibraryPage(...args),getListeningHistory:(...args)=>window.desktopAPI.getListeningHistory(...args)},{get:(target,key)=>target[key]??(async()=>[])});',
            };
          });
        },
      },
    ],
  });
  if (mutation && mutations !== 1) throw Error('UI mutation was not applied exactly once');
  const css = await postcss([tailwind({ base: root })]).process(
    fs.readFileSync(path.join(root, 'src/renderer/index.css'), 'utf8'),
    {
      from: path.join(root, 'src/renderer/index.css'),
    },
  );
  fs.writeFileSync(
    path.join(output, 'fixture.css'),
    css.css + '\n' + fs.readFileSync(path.join(output, 'fixture.css'), 'utf8'),
  );
  fs.cpSync(path.join(root, 'public/fonts'), path.join(output, 'fonts'), { recursive: true });
  fs.writeFileSync(
    path.join(output, 'index.html'),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fonts/fonts.css"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>',
  );
  const env = { ...process.env };
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'scripts/testing/uiInteractionsProbe.cjs'),
      output,
      ...process.argv.slice(2).filter((arg) => arg === '--search-only'),
    ],
    { cwd: root, stdio: 'inherit', env, windowsHide: true, timeout: 60000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('UI interaction checks failed: ' + result.status);
} finally {
  if (path.dirname(output) !== scratch || !path.basename(output).startsWith('ui-interactions-'))
    throw Error('Unsafe fixture path');
  fs.rmSync(output, { recursive: true, force: true });
}
