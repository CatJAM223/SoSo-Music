const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
// Use a reduced-motion baseline to catch accidental resets of explicit media emulation.
app.commandLine.appendSwitch('force-prefers-reduced-motion', 'reduce');
const output = path.resolve(process.argv[2]);
app.setPath('userData', path.join(output, 'profile'));
app.setPath('sessionData', path.join(output, 'profile'));
let activeStage = 'startup';
const deadline = setTimeout(() => {
  console.error('UI interactions timed out during ' + activeStage);
  app.exit(1);
}, 55000);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const external = [];
  session.defaultSession.webRequest.onBeforeRequest((details, reply) => {
    const allowed = /^(file|data|blob|devtools):/.test(details.url);
    if (!allowed) external.push(details.url);
    reply({ cancel: !allowed });
  });
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  });
  // An idle offscreen compositor may not schedule a second RAF. Keep real
  // frames flowing only while the renderer test asks for them, and bound hangs.
  for (const [method, budgetMs] of [
    ['executeJavaScript', 10000],
    ['capturePage', 5000],
  ]) {
    const invoke = win.webContents[method].bind(win.webContents);
    win.webContents[method] = async (...args) => {
      activeStage =
        method +
        ' ' +
        (typeof args[0] === 'string' ? args[0].replace(/\s+/g, ' ').slice(0, 100) : 'snapshot');
      let timer, frames;
      try {
        if (method === 'executeJavaScript' && args[0].includes('requestAnimationFrame'))
          frames = setInterval(() => win.webContents.invalidate(), 16);
        win.webContents.invalidate();
        return await Promise.race([
          invoke(...args),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(Error('UI operation timed out after ' + budgetMs + 'ms: ' + activeStage)),
              budgetMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
        clearInterval(frames);
      }
    };
  }
  const errors = [];
  win.webContents.on('console-message', (_, level, message) => {
    if (level === 3) errors.push(message);
  });
  const checkSearch = async () => {
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    await win.webContents.executeJavaScript(`(async()=>{
      function check(condition,message) {if(!condition)throw Error(message);}
      async function wait(predicate) {
        for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,15));}
        throw Error('Search fixture timed out');
      }
      const field=()=>document.querySelector('[role="combobox"]');
      const key=(key,options={})=>field().dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
      const option=()=>document.getElementById(field().getAttribute('aria-activedescendant'));
      window.showSearchFixture('Fixture');
      await wait(field);
      field().focus();
      await wait(()=>field().getAttribute('aria-expanded')==='true');
      const list=document.getElementById(field().getAttribute('aria-controls'));
      check(list?.querySelectorAll('[role="option"]').length===4,'Search alternatives are missing');
      key('ArrowDown');
      await wait(()=>option()?.textContent.includes('Fixture Artist'));
      check(document.activeElement===field()&&option().getAttribute('aria-selected')==='true','Search left the editable input');
      key('Enter',{isComposing:true});
      check(window.searchActions.length===0,'IME confirmation selected a result');
      key('ArrowDown');
      await wait(()=>option()?.textContent.includes('Fixture Album'));
      key('Enter');
      await wait(()=>window.searchActions[0]?.join(':')==='album:record');
      check(field().getAttribute('aria-expanded')==='false','Selecting a result left the popup open');
      key('ArrowUp');
      await wait(()=>option()?.getAttribute('aria-label')?.includes('Example Artist'));
      key('Escape');
      await wait(()=>!option()&&field().getAttribute('aria-expanded')==='false');
      check(document.activeElement===field(),'Escape did not retain input focus');
      key('ArrowDown');
      await wait(()=>option());
      document.getElementById('after-search').focus();
      await wait(()=>field().getAttribute('aria-expanded')==='false');
      field().focus();
      key('ArrowUp');
      await wait(()=>option()?.getAttribute('aria-label')?.includes('Example Artist'));
      key('ArrowUp');
      await wait(()=>option()?.textContent.includes('Fixture Song'));
      key('Enter');
      await wait(()=>window.searchActions[1]?.join(':')==='play:sc_song');
      check(field().value==='Fixture'&&field().getAttribute('aria-expanded')==='false','Playback modified the query or left the popup open');
      key('ArrowDown');
      await wait(()=>field().getAttribute('aria-expanded')==='true');
      Array.from(document.querySelectorAll('[role="option"]')).find(row=>row.textContent.includes('Fixture Song')).click();
      await wait(()=>window.searchActions[2]?.join(':')==='play:sc_song');
      check(window.searchActions.length===3,'Track suggestion also submitted a search');
      field().form.requestSubmit();
      await wait(()=>window.searchActions[3]?.join(':')==='search:Fixture');
      window.showSearchFixture('');
      await wait(()=>field()?.value==='');
      field().focus();
      await wait(()=>Array.from(document.querySelectorAll('button')).some(button=>button.textContent.trim()==='Previous search'));
      const history=Array.from(document.querySelectorAll('button')).find(button=>button.textContent.trim()==='Previous search');
      history.focus();
      check(document.activeElement===history,'History is not keyboard-focusable');
      history.click();
      check(window.searchActions[0]?.join(':')==='search:Previous search'&&document.activeElement===field(),'History activation failed');
      window.showSearchFixture('Fixture',true);
      await wait(()=>field()?.value==='Fixture');
      field().focus();
      await wait(()=>document.querySelector('[role="listbox"]')?.textContent.includes('Fixture Local'));
      await wait(()=>document.querySelector('[role="listbox"]')?.textContent.includes('Fixture Recent'));
      key('ArrowDown');
      await wait(()=>option()?.textContent.includes('Fixture Local'));
      key('ArrowDown');
      await wait(()=>option()?.getAttribute('aria-label')?.includes('Fixture Local'));
      const activeId=option().id;
      await wait(()=>window.finishAutocomplete);
      window.finishAutocomplete();
      await wait(()=>document.querySelector('[role="listbox"]')?.textContent.includes('Fixture Song'));
      check(option().id===activeId,'Network suggestions changed the selected local option');
      key('Enter');
      await wait(()=>window.searchActions[0]?.join(':')==='next:sc_local');
      const songAction=Array.from(document.querySelectorAll('[role="option"]')).find(row=>row.getAttribute('aria-label')?.includes('Играть следующим')&&row.getAttribute('aria-label').includes('Fixture Song'));
      check(songAction,'The network result is missing its Play next action');
      songAction.click();
      await wait(()=>window.searchActions[1]?.join(':')==='next:sc_song');
      check(field().value==='Fixture'&&field().getAttribute('aria-expanded')==='true','Queueing closed or changed the search');
    })()`);
    console.log('UI_SEARCH_KEYBOARD_OK');
  };
  try {
    await win.loadFile(path.join(output, 'index.html'));
    assert.equal(await win.webContents.executeJavaScript('window.fixtureComputeReady'), true);
    if (process.argv.includes('--search-only')) {
      win.webContents.debugger.attach('1.3');
      await checkSearch();
      win.webContents.debugger.detach();
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      win.destroy();
      clearTimeout(deadline);
      app.exit(0);
      return;
    }
    const roomLayout = await win.webContents.executeJavaScript(`(async()=>{
      for(let i=0;i<100&&!window.setRoomSession;i++) await new Promise(r=>setTimeout(r,10));
      window.setRoomSession({status:'connected',role:'host',selfId:'layout-test',playback:{track:null,playing:false,position:0,queue:[window.tracks[0]]}});
      for(let i=0;i<100&&!document.querySelector('[data-room-state="queued"]');i++) await new Promise(r=>setTimeout(r,10));
      if(document.querySelector('.room-track-status'))throw Error('Unexpected shared queue text badge');
      if(getComputedStyle(document.querySelector('[data-room-state="queued"]')).boxShadow==='none')throw Error('Missing shared queue highlight');
      if(document.querySelector('.soso-track-row button svg.lucide-plus'))throw Error('Orange row plus is still present');
      const queued=document.querySelector('[data-room-state="queued"]');
      queued.click();
      await new Promise(r=>setTimeout(r,30));
      if(window.roomCommands?.length)throw Error('Queued song was added twice');
      const row=document.querySelector('.soso-track-row'), duration=row.lastElementChild, cover=row.children[1];
      const a=duration.getBoundingClientRect(), b=cover.getBoundingClientRect();
      const result={columns:row.children.length, aligned:Math.abs((a.top+a.height/2)-(b.top+b.height/2))<2, durationRight:a.right};
      window.setRoomSession({status:'idle'});
      await new Promise(r=>setTimeout(r,40));
      return result;
    })()`);
    assert.equal(roomLayout.columns, 9);
    assert.equal(roomLayout.aligned, true, JSON.stringify(roomLayout));
    console.log('ROOM_TRACK_DURATION_ALIGNMENT_OK');

    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    assert.equal(
      await win.webContents.executeJavaScript(
        'matchMedia("(prefers-reduced-motion: reduce)").matches',
      ),
      false,
      'Animation checks require the explicitly selected no-preference mode',
    );
    await win.webContents.executeJavaScript(`(async () => {
      const ensure = (condition, message) => { if (!condition) throw Error(message); };
      const wait = async (test) => {
        for (let i = 0; i < 100; i++) {
          const value = test();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        throw Error('Playlist editor fixture timed out');
      };
      document.documentElement.dataset.theme = 'wallpaper';
      window.showFixture('desktop', 'playlist');
      const pencil = await wait(() => document.querySelector('.playlist-cover-edit'));
      const header = document.querySelector('.theme-title-bar');
      ensure(getComputedStyle(header).backgroundColor === 'rgba(0, 0, 0, 0)', 'Title bar hides the wallpaper');
      const fill = getComputedStyle(pencil, '::before');
      ensure(fill.transformOrigin === '0px 0px' && fill.transitionProperty === 'transform' &&
        new DOMMatrixReadOnly(fill.transform).a === 0, 'Corner fill does not start from the top left');
      pencil.click();
      const editor = await wait(() => document.querySelector('.edit-playlist-dialog:modal'));
      const file = editor.querySelector('input[type=file]');
      const field = editor.querySelector('input[required]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Edited draft');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      file.dispatchEvent(new Event('cancel', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 30));
      ensure(editor.open && field.value === 'Edited draft', 'Cancelling the file picker closed or reset the playlist editor');
      editor.requestClose();
      await wait(() => !document.querySelector('.edit-playlist-dialog'));
      window.showFixture('desktop');
    })()`);
    console.log('PLAYLIST_EDITOR_AND_TITLE_BAR_OK');
    for (const [width, selector] of [
      [1100, '.soso-player-bar'],
      [620, '.soso-mini-player'],
    ]) {
      win.setContentSize(width, 800);
      const positions = await win.webContents.executeJavaScript(`(async () => {
        const tick = () => new Promise(resolve => setTimeout(resolve, 30));
        const visibleTrack = () => document.querySelector(${JSON.stringify(selector)} + ' .soso-track-switch');
        window.updateFixture({ currentTrack: window.tracks[0], trackChangeDirection: undefined });
        await tick();
        const rail = document.querySelector('.soso-player-bar .soso-transport');
        const samples = [];
        for (const [index, direction] of [[1, 'next'], [0, 'previous']]) {
          window.updateFixture({ currentTrack: window.tracks[index], trackChangeDirection: direction });
          await tick();
          const track = visibleTrack();
          if (!track?.getBoundingClientRect().width) throw Error('Track display is not visible');
          if (track.contains(rail)) throw Error('Transport controls are inside the moving track');
          const slide = track.getAnimations().find(animation => animation.animationName === 'sosoTrackSlide');
          if (!slide) throw Error('Directional slide is missing');
          slide.pause();
          slide.currentTime = 0;
          samples.push(new DOMMatrixReadOnly(getComputedStyle(track).transform).m41);
          slide.finish();
        }
        return samples;
      })()`);
      assert.deepEqual(positions, [28, -28]);
    }
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reducedSlide = await win.webContents.executeJavaScript(
      'getComputedStyle(document.querySelector(".soso-mini-player .soso-track-switch")).animationName',
    );
    assert.equal(reducedSlide, 'none');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    console.log('DIRECTIONAL_TRACK_SWITCH_OK');
    await win.webContents.executeJavaScript(
      'document.documentElement.classList.add("dark");document.documentElement.dataset.theme="default";document.documentElement.style.setProperty("--theme-accent","#eab308");document.documentElement.style.setProperty("--theme-accent-rgb","234, 179, 8");',
    );
    for (const [layout, width, height] of [['desktop', 1100, 800]]) {
      win.setContentSize(width, height);
      const result = await win.webContents.executeJavaScript(
        '(' +
          async function (layout) {
            const tick = () =>
              new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
            const until = async (predicate, message = 'UI condition timed out') => {
              for (let i = 0; i < 150; i++) {
                if (predicate()) return;
                await new Promise((done) => setTimeout(done, 10));
              }
              throw Error(message);
            };
            window.showFixture(layout);
            await until(() => document.querySelectorAll('[data-track-id]').length === 2);
            await tick();
            const row = (id) => document.querySelector('[data-track-id="' + id + '"]');
            [...row('sc_1').querySelectorAll('div')]
              .find((el) => el.childElementCount === 0 && el.textContent === 'First')
              .click();
            await tick();
            if (window.actions.join(',') !== 'play:sc_1')
              throw Error('Title dispatched duplicate playback: ' + window.actions);
            // React state and the CSS background transition commit independently. Two
            // RAFs do not guarantee the first nontransparent transition sample.
            const hasLoadingState = () =>
              row('sc_1').dataset.playbackState === 'loading' &&
              row('sc_1').getAttribute('aria-busy') === 'true' &&
              !!row('sc_1').querySelector('.animate-spin');
            await until(hasLoadingState, 'Loading is not visible on selected row');
            if (!hasLoadingState()) throw Error('Loading is not visible on selected row');
            await until(
              () => getComputedStyle(row('sc_1')).backgroundColor !== 'rgba(0, 0, 0, 0)',
              'Loading row has no visual highlight',
            );
            if (getComputedStyle(row('sc_1')).backgroundColor === 'rgba(0, 0, 0, 0)')
              throw Error('Loading row has no visual highlight');
            row('sc_2').click();
            await tick();
            if (
              row('sc_1').dataset.playbackState === 'loading' ||
              row('sc_2').dataset.playbackState !== 'loading'
            )
              throw Error('Old row retained loading state');
            row('sc_2').querySelector('button[aria-label^="Отменить загрузку"]').click();
            await tick();
            if (
              window.actions.at(-1) !== 'toggle' ||
              row('sc_2').dataset.playbackState !== 'paused'
            )
              throw Error('Loading click did not cancel once');
            row('sc_2').click();
            await tick();
            if (
              window.actions.at(-1) !== 'toggle' ||
              row('sc_2').dataset.playbackState !== 'playing' ||
              window.actions.filter((a) => a.startsWith('play:')).length !== 2
            )
              throw Error('Paused current track restarted instead of resuming');
            const visibleMetadata = () =>
              [...document.querySelectorAll('.soso-track-enter')].find(
                (el) => el.getBoundingClientRect().height > 0,
              );
            const original = visibleMetadata();
            window.updateFixture({
              currentTrack: window.tracks[0],
              isPlaying: true,
              isLoadingTrack: false,
            });
            await tick();
            const changed = visibleMetadata();
            if (
              original === changed ||
              !changed.textContent.includes('First') ||
              getComputedStyle(changed).animationName !== 'sosoTrackEnter'
            )
              throw Error('Metadata did not get a short track transition');
            window.updateFixture({ volume: 0.25 });
            await tick();
            if (visibleMetadata() !== changed)
              throw Error('Unrelated state replays track transition');
            const image = [...document.querySelectorAll('.soso-art-enter')].find(
              (el) => el.getBoundingClientRect().height > 0,
            );
            image.style.display = 'none';
            window.updateFixture({ currentTrack: window.tracks[1] });
            await tick();
            const restored = [...document.querySelectorAll('.soso-art-enter')].find(
              (el) => el.getBoundingClientRect().height > 0,
            );
            if (!restored || restored.style.display === 'none')
              throw Error('Broken previous artwork hid the new cover');
            if (document.documentElement.scrollWidth > innerWidth + 1)
              throw Error('Horizontal overflow');
            window.fixturePosition = 10;
            window.updateFixture({ currentTime: 10, isPlaying: true });
            await tick();
            const timeline = document.querySelector(
              '[role="slider"][aria-label="Позиция воспроизведения"]',
            );
            const fill = timeline.firstElementChild.lastElementChild;
            const before = fill.getBoundingClientRect().width;
            window.fixturePosition = 11;
            await tick();
            const advanced = fill.getBoundingClientRect().width - before;
            if (advanced < (timeline.getBoundingClientRect().width / 180) * 0.8)
              throw Error(
                'Timeline waits for timeupdate instead of following the media clock: ' + advanced,
              );
            await tick();
            if (Math.abs(fill.getBoundingClientRect().width - before - advanced) > 0.1)
              throw Error('Timeline invented progress while media clock is stalled');
            window.setAnimationSleep(true);
            await tick();
            const sleepingWidth = fill.getBoundingClientRect().width;
            window.fixturePosition = 14;
            await tick();
            if (Math.abs(fill.getBoundingClientRect().width - sleepingWidth) > 0.1)
              throw Error('Background timeline still schedules visual frames');
            window.setAnimationSleep(false);
            await tick();
            if (fill.getBoundingClientRect().width <= sleepingWidth)
              throw Error('Timeline failed to catch up to audio time after focus returns');
            window.fixturePosition = 11;
            await tick();

            timeline.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
            );
            await tick();
            if (window.fixturePosition !== 16)
              throw Error('Keyboard seek used an old timeupdate position');
            window.showFixture(layout, 'wave');
            await until(() => document.querySelector('button[aria-label="Включить волну"]'));
            document.querySelector('button[aria-label="Включить волну"]').click();
            await tick();
            const pending = document.querySelector('button[aria-label="Отменить загрузку волны"]');
            if (!pending || pending.disabled || pending.getAttribute('aria-busy') !== 'true')
              throw Error('Wave has no cancellable immediate loading response');
            if (!pending.textContent.includes('Подбираю трек'))
              throw Error('Wave state is not explained');
            pending.click();
            await tick();
            if (window.actions.join(',') !== 'wave:default,stop-wave')
              throw Error('Wave cancellation is not wired');
            window.showFixture(layout);
            await tick();
            window.updateFixture({ currentTrack: window.tracks[0], isLoadingTrack: true });
            await tick();
            const cancel = [
              ...document.querySelectorAll('button[aria-label="Отменить загрузку"]'),
            ].find((el) => el.getBoundingClientRect().height > 0);
            if (!cancel || cancel.disabled || cancel.getAttribute('aria-busy') !== 'true')
              throw Error('Player loading control is inert');
            const loadingTextVisible = () =>
              [...document.querySelectorAll('[role="status"]')].some(
                (el) => el.textContent === 'Загружаем…' && el.getBoundingClientRect().height > 0,
              );
            await new Promise((resolve) => setTimeout(resolve, 600));
            if (loadingTextVisible()) throw Error('Loading added unwanted text next to the track');
            cancel.click();
            await tick();
            if (window.actions.at(-1) !== 'toggle') throw Error('Player did not dispatch cancel');
            if (loadingTextVisible()) throw Error('Cancelled start retained its loading label');
            if (layout === 'desktop') {
              const next = document.querySelector('button[aria-label="Следующий трек (N)"]');
              if (
                !next ||
                next.hasAttribute('aria-description') ||
                next.querySelector('.soso-transport-hint')
              )
                throw Error('Next track button has an unwanted track title');
            }
            return {
              layout,
              singleTitleAction: true,
              localLoading: true,
              resume: true,
              cancel: true,
              metadata: true,
              artworkRecovery: true,
              waveCancel: true,
            };
          }.toString() +
          ')(' +
          JSON.stringify(layout) +
          ')',
      );
      console.log('UI_INTERACTIONS_OK ' + JSON.stringify(result));
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
      await win.webContents.executeJavaScript(
        'document.querySelector(".soso-transport-play").focus()',
      );
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      assert.ok(
        await win.webContents.executeJavaScript(`
        new Promise(resolve=>requestAnimationFrame(()=>resolve(
          !!document.querySelector('.soso-transport-forward:focus-visible') &&
          !document.querySelector('.soso-transport-forward .soso-transport-hint')
        )))
      `),
        'Next track should be focusable without revealing a title',
      );
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
        enabled: false,
      });
      await win.webContents.executeJavaScript(
        'window.updateFixture({currentTrack:window.tracks[1],isLoadingTrack:true});new Promise(done=>setTimeout(done,200));',
      );
      fs.writeFileSync(
        path.join(path.dirname(output), 'ui-response-' + layout + '.png'),
        (
          await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
        ).toPNG(),
      );
    }
    const motion = await win.webContents.executeJavaScript(`(async()=>{
      const frame=()=>new Promise(requestAnimationFrame), wait=ms=>new Promise(r=>setTimeout(r,ms));
      window.showFixture('desktop','motion');
      await frame(); await wait(300); await frame();
      const nav=document.querySelector('.soso-sidebar-nav'), marker=nav.querySelector('.soso-nav-marker');
      const old=marker.getBoundingClientRect().top;
      nav.querySelectorAll('button')[4].click();
      await frame(); await wait(60); await frame();
      const middle=marker.getBoundingClientRect().top, selected=nav.querySelector('[aria-current="page"]');
      if(!(middle>old+1 && middle<selected.getBoundingClientRect().top-1)) throw Error('Navigation highlight did not travel between sections');
      await wait(300); await frame();
      if(Math.abs(marker.getBoundingClientRect().top-selected.getBoundingClientRect().top)>1) throw Error('Navigation highlight is misaligned');
      window.setQueueOpen(true);
      await frame(); await wait(50); await frame();
      let drawer=document.querySelector('[data-queue-drawer]');
      const entering=drawer.getBoundingClientRect().left;
      await wait(300); await frame();
      const resting=drawer.getBoundingClientRect().left;
      if(entering<=resting+1) throw Error('Queue appeared without sliding in');
      window.setQueueOpen(false); await frame();
      drawer=document.querySelector('[data-queue-drawer]');
      if(!drawer || !drawer.inert || drawer.getAttribute('aria-hidden')!=='true') throw Error('Closing queue remains interactive');
      await wait(60); window.setQueueOpen(true); await wait(300); await frame();
      drawer=document.querySelector('[data-queue-drawer]');
      if(!drawer || drawer.inert || Math.abs(drawer.getBoundingClientRect().left-resting)>1) throw Error('Quick queue reopen was lost');
      window.setQueueOpen(false); await wait(260); await frame();
      if(document.querySelector('[data-queue-drawer]')) throw Error('Closed queue was retained');
      return {navigationTravels:true,queueEnterAndExit:true,quickReopen:true};
    })()`);
    console.log('UI_MOTION_OK ' + JSON.stringify(motion));
    const cardPoint = await win.webContents.executeJavaScript(
      '(()=>{const r=document.querySelector(".soso-music-card").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()',
    );
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(cardPoint.x),
      y: Math.round(cardPoint.y),
    });
    const cardMotion = await win.webContents.executeJavaScript(
      '(async()=>{await new Promise(r=>setTimeout(r,260));await new Promise(requestAnimationFrame);return getComputedStyle(document.querySelector(".soso-music-card")).translate;})()',
    );
    assert.equal(cardMotion, '0px -3px');
    fs.writeFileSync(
      path.join(path.dirname(output), 'ui-motion-navigation.png'),
      (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    await win.webContents.executeJavaScript(
      'window.showFixture("desktop");window.updateFixture({currentTrack:window.tracks[0],isPlaying:false});new Promise(r=>setTimeout(r,300))',
    );
    const seekRect = await win.webContents.executeJavaScript(
      '(()=>{const r=document.querySelector(".soso-timeline").getBoundingClientRect();return{x:r.x,y:r.y+r.height/2,width:r.width,railHeight:document.querySelector(".soso-timeline-rail").getBoundingClientRect().height};})()',
    );
    assert.equal(seekRect.railHeight, 5);
    const seekInput = (type, fraction, button = 'left') =>
      win.webContents.sendInputEvent({
        type,
        x: Math.round(seekRect.x + seekRect.width * fraction),
        y: Math.round(seekRect.y),
        ...(type === 'mouseMove' ? {} : { button, clickCount: 1 }),
      });
    seekInput('mouseMove', 0.6);
    const preview = await win.webContents.executeJavaScript(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seek-preview]");i++)await new Promise(r=>setTimeout(r,10));return document.querySelector("[data-seek-preview]")?.textContent ?? JSON.stringify({rect:document.querySelector(".soso-timeline").getBoundingClientRect().toJSON(),active:document.querySelector(".soso-timeline").getAttribute("aria-disabled")});})()',
    );
    assert.match(preview, /1:4[78]/);
    const previewLayout = await win.webContents.executeJavaScript(`(async () => {
      await new Promise(resolve => setTimeout(resolve, 180));
      const label = document.querySelector('[data-seek-preview]');
      const bounds = label.getBoundingClientRect();
      const railElement = document.querySelector('.soso-timeline-rail');
      const rail = railElement.getBoundingClientRect();
      const thumb = document.querySelector('.soso-timeline-thumb');
      const style = getComputedStyle(label);
      const palette = document.createElement('span');
      palette.style.backgroundColor = 'var(--bg-card)';
      palette.style.color = 'var(--text-primary)';
      label.append(palette);
      const paletteStyle = getComputedStyle(palette);
      const themeColors = [paletteStyle.backgroundColor, paletteStyle.color];
      palette.remove();
      return {
        gap: rail.top - bounds.bottom,
        center: (bounds.left + bounds.right) / 2,
        railHeight: rail.height,
        railIsolation: getComputedStyle(railElement).isolation,
        thumbZIndex: getComputedStyle(thumb).zIndex,
        themeColors,
        background: style.backgroundColor,
        color: style.color,
        opacity: style.opacity,
      };
    })()`);
    assert.ok(previewLayout.gap >= 5 && previewLayout.gap <= 10, JSON.stringify(previewLayout));
    assert.ok(Math.abs(previewLayout.center - (seekRect.x + seekRect.width * 0.6)) <= 1);
    assert.equal(previewLayout.railHeight, 8);
    assert.equal(previewLayout.railIsolation, 'isolate');
    assert.equal(previewLayout.thumbZIndex, '1');
    assert.deepEqual([previewLayout.background, previewLayout.color], previewLayout.themeColors);
    assert.equal(previewLayout.opacity, '1');
    seekInput('mouseDown', 0.6);
    await win.webContents.executeJavaScript(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seeking]");i++)await new Promise(r=>setTimeout(r,10));})()',
    );
    seekInput('mouseMove', 0.75);
    const dragging = await win.webContents.executeJavaScript(
      '(async()=>{for(let i=0;i<20&&Math.abs(Number(document.querySelector(".soso-timeline").getAttribute("aria-valuenow"))-135)>1;i++)await new Promise(r=>setTimeout(r,10));return {value:document.querySelector(".soso-timeline").getAttribute("aria-valuenow"),actions:window.actions};})()',
    );
    assert.ok(Math.abs(Number(dragging.value) - 135) <= 1, JSON.stringify(dragging));
    assert.deepEqual(dragging.actions, [], 'Dragging should preview without repeatedly seeking');
    fs.writeFileSync(
      path.join(path.dirname(output), 'ui-motion-seek.png'),
      (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    seekInput('mouseUp', 0.75);
    const committed = await win.webContents.executeJavaScript(
      '(async()=>{for(let i=0;i<20&&!window.actions.length;i++)await new Promise(r=>setTimeout(r,10));return {actions:window.actions,value:document.querySelector(".soso-timeline").getAttribute("aria-valuenow")};})()',
    );
    assert.equal(committed.actions.length, 1);
    assert.ok(Math.abs(Number(committed.value) - 135) <= 1);
    seekInput('mouseDown', 0.2);
    await win.webContents.executeJavaScript(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seeking]");i++)await new Promise(r=>setTimeout(r,10));})()',
    );
    await win.webContents.executeJavaScript(
      '(()=>{const s=document.querySelector(".soso-timeline");s.dispatchEvent(new PointerEvent("pointercancel",{pointerId:1,bubbles:true}));})()',
    );
    seekInput('mouseUp', 0.2);
    assert.equal(
      await win.webContents.executeJavaScript('window.actions.length'),
      1,
      'Cancelled scrub must not commit',
    );
    console.log(
      'UI_SEEK_PREVIEW_OK ' +
        JSON.stringify({ hover: true, dragPreview: true, singleCommit: true, cancel: true }),
    );
    // Leave the upcoming wave disc clear of the real mouse so its independent
    // keyboard-focus checks are not overridden by a hovered slice.
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    // Exercise the actual Discover view and real pointer hit-testing of the morphing slices.
    await win.webContents.executeJavaScript(
      '(async()=>{window.showFixture("desktop","wave");for(let i=0;i<150&&!document.querySelector(".wave-settings");i++)await new Promise(r=>setTimeout(r,10));await new Promise(r=>setTimeout(r,450));})()',
    );
    fs.writeFileSync(
      path.join(path.dirname(output), 'wave-redesign-closed.png'),
      (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    const morphChecks = await win.webContents.executeJavaScript(
      '(' +
        async function () {
          const frame = () => new Promise(requestAnimationFrame),
            wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const circle = document.querySelector('.wave-pizza'),
            gear = document.querySelector('.wave-settings'),
            hero = document.querySelector('.wave-hero');
          const rect = () => circle.getBoundingClientRect(),
            before = rect();
          const stage = document.querySelector('.wave-control-stage'),
            beforeStage = stage.getBoundingClientRect();
          const title = document.querySelector('.wave-control-heading').getBoundingClientRect();
          if (document.querySelector('.wave-launch-caption'))
            throw Error('Idle wave still has a caption');
          if (
            beforeStage.height > 241 ||
            before.top - title.bottom > 35 ||
            gear.getBoundingClientRect().top - before.bottom > 40
          )
            throw Error('Closed wave has excessive empty space');
          window.updateFixture({
            isWaveActive: true,
            currentTrack: window.tracks[0],
            isPlaying: true,
          });
          await wait(30);
          if (
            document.querySelector('.wave-launch-caption') ||
            !document.querySelector('.wave-launch-icon')
          )
            throw Error('Playing wave still has a caption');
          window.updateFixture({ isPlaying: false });
          await wait(30);
          if (
            getComputedStyle(hero).backgroundColor !== 'rgba(0, 0, 0, 0)' ||
            getComputedStyle(hero).backgroundImage !== 'none' ||
            parseFloat(getComputedStyle(hero).borderTopWidth) !== 0
          )
            throw Error('Wave still has a background card');
          if (
            document.querySelector('.wave-control-orbit') ||
            document.querySelector('.wave-control-heading p')
          )
            throw Error('Unwanted decoration remains');
          gear.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await frame();
          await wait(180);
          const during = rect();
          if (!(during.width > before.width + 2 && during.width < 264))
            throw Error('Disc does not interpolate into the pizza ' + during.width);
          const stageGrowth = stage.getBoundingClientRect().height - beforeStage.height;
          if (
            Math.abs(during.x + during.width / 2 - before.x - before.width / 2) > 1 ||
            Math.abs(
              during.y + during.height / 2 - before.y - before.height / 2 - stageGrowth / 2,
            ) > 1
          )
            throw Error('Disc jumps independently of the expanding layout');
          await wait(450);
          const open = rect();
          gear.click();
          await frame();
          await wait(180);
          const closing = rect();
          if (!(closing.width > before.width + 2 && closing.width < open.width))
            throw Error('Disc does not interpolate back');
          await wait(450);
          if (
            document.querySelector('.wave-pizza') !== circle ||
            getComputedStyle(document.querySelector('.wave-launch')).visibility !== 'visible'
          )
            throw Error('Morph replaced the disc or lost the play control');
          return {
            sharedDisc: true,
            openingAndClosing: true,
            centreTracksLayout: true,
            compactClosed: true,
            iconOnly: true,
            backgroundRemoved: true,
          };
        }.toString() +
        ')()',
    );
    console.log('WAVE_DISC_MORPH_OK ' + JSON.stringify(morphChecks));
    const waveChecks = await win.webContents.executeJavaScript(
      '(' +
        async function () {
          const wait = () => new Promise((r) => setTimeout(r, 600));
          const gear = () => document.querySelector('.wave-settings');
          gear().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await wait();
          const circle = document.querySelector('.wave-pizza'),
            rect = circle.getBoundingClientRect();
          const pieces = [...document.querySelectorAll('[data-wave-slice]')];
          if (pieces.length !== 6 || window.actions.length)
            throw Error('Settings must expose five modes and reset without starting playback');
          const reset = document.querySelector('[data-wave-slice="reset"]');
          if (
            reset.parentElement !== circle ||
            parseFloat(reset.style.getPropertyValue('--slice-label-y')) < 80
          )
            throw Error('Reset is not the bottom pizza slice');
          const selected = document.querySelector('[data-selected="true"]');
          if (
            getComputedStyle(selected.querySelector('.wave-slice-shape')).backgroundColor !==
            'rgb(234, 179, 8)'
          )
            throw Error('Selected slice ignores theme accent');
          document.documentElement.style.setProperty('--theme-accent', '#06b6d4');
          document.documentElement.style.setProperty('--theme-accent-rgb', '6, 182, 212');
          await wait();
          // The registered mood colour and background colour animate in succession.
          // Await the actual result while keeping the offscreen compositor producing frames.
          const themeDeadline = performance.now() + 2000;
          while (
            getComputedStyle(selected.querySelector('.wave-slice-shape')).backgroundColor !==
            'rgb(6, 182, 212)'
          ) {
            if (performance.now() >= themeDeadline)
              throw Error('Theme change did not update selection');
            await new Promise(requestAnimationFrame);
          }
          const energy = document.querySelector('[data-wave-slice="energy"]');
          energy.focus();
          await wait();
          if (
            energy.dataset.preview !== 'true' ||
            getComputedStyle(energy.querySelector('.wave-slice-description')).visibility !==
              'visible'
          )
            throw Error(
              'Keyboard focus did not reveal the explanation ' +
                JSON.stringify({
                  preview: energy.dataset.preview,
                  visibility: getComputedStyle(energy.querySelector('.wave-slice-description'))
                    .visibility,
                  active: document.activeElement.outerHTML.slice(0, 250),
                  root: document.querySelector('.wave-control').dataset.settingsOpen,
                }),
            );
          energy.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          if (document.activeElement.dataset.waveSlice !== 'discover')
            throw Error('Arrow navigation is broken');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await wait();
          if (gear().getAttribute('aria-expanded') !== 'false' || document.activeElement !== gear())
            throw Error('Escape did not restore settings focus');
          gear().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await wait();
          energy.click();
          await wait();
          if (
            window.actions.join(',') !== 'mood:energy' ||
            gear().getAttribute('aria-expanded') !== 'false'
          )
            throw Error('Mode selection must update the active wave once and close the settings');
          gear().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await wait();
          if (reset.disabled) throw Error('Changing an active wave mood blocked the transport');
          if (document.querySelector('[data-selected="true"]').dataset.waveSlice !== 'energy')
            throw Error('Chosen mode was not highlighted');
          reset.click();
          await wait();
          if (window.actions.join(',') !== 'mood:energy,wave:energy')
            throw Error('Reset did not rebuild the current mode');
          gear().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          await wait();
          if (!reset.disabled) throw Error('Loading allows duplicate reset');
          window.updateFixture({ isWaveStarting: false, isLoadingTrack: false, isPlaying: true });
          await wait();
          document.activeElement.blur();
          const target = document.querySelector('[data-wave-slice="chill"]'),
            r = circle.getBoundingClientRect();
          return {
            x:
              r.left +
              (r.width * parseFloat(target.style.getPropertyValue('--slice-label-x'))) / 100,
            y:
              r.top +
              (r.height * parseFloat(target.style.getPropertyValue('--slice-label-y'))) / 100,
            closedLaunch: true,
            sixSlices: true,
            resetAtBottom: true,
            themeReactive: true,
            keyboard: true,
            selectAndReset: true,
          };
        }.toString() +
        ')()',
    );
    const sourceChecks = await win.webContents.executeJavaScript(
      '(' +
        async function () {
          const panel = document.querySelector('.wave-sources'),
            circle = document.querySelector('.wave-pizza');
          const panelRect = panel.getBoundingClientRect(),
            circleRect = circle.getBoundingClientRect();
          if (panelRect.left < circleRect.right + 16)
            throw Error('Source panel must appear to the right of the circle');
          if (panel.querySelector('.wave-source-detail') || panel.textContent.includes('Только'))
            throw Error('Source subtitles must be removed');
          for (const source of ['youtube', 'soundcloud']) {
            const brand = panel.querySelector(
              '[data-wave-source="' + source + '"] [data-brand="' + source + '"]',
            );
            if (!brand) throw Error('Missing platform brand icon: ' + source);
            if (brand.tagName === 'IMG' && (!brand.complete || !brand.naturalWidth))
              throw Error('Platform icon failed to load');
          }
          for (const source of ['youtube', 'soundcloud', 'all']) {
            document.querySelector('[data-wave-source="' + source + '"]').click();
            await new Promise((resolve) => setTimeout(resolve, 20));
            if (
              document
                .querySelector('[data-wave-source="' + source + '"]')
                .getAttribute('aria-pressed') !== 'true'
            )
              throw Error('Source selection was not reflected');
            if (panel.getAttribute('aria-hidden') !== 'false')
              throw Error('Source selection closed the panel');
          }
          return { rightPanel: true, allThreeChoices: true };
        }.toString() +
        ')()',
    );
    console.log('WAVE_SOURCES_OK ' + JSON.stringify(sourceChecks));
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
    await win.webContents.executeJavaScript('new Promise(r=>setTimeout(r,450))');
    fs.writeFileSync(
      path.join(path.dirname(output), 'wave-redesign-open.png'),
      (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(waveChecks.x),
      y: Math.round(waveChecks.y),
    });
    await win.webContents.executeJavaScript(
      '(async()=>{await new Promise(r=>setTimeout(r,500));const b=document.querySelector(\'[data-wave-slice="chill"]\');if(b.dataset.preview!=="true")throw Error("Real pointer did not reveal slice");const shape=b.querySelector(".wave-slice-shape");if(getComputedStyle(shape).transform==="none")throw Error("Slice did not move out");})()',
    );
    fs.writeFileSync(
      path.join(path.dirname(output), 'wave-redesign-hover.png'),
      (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    const crop = await win.webContents.executeJavaScript(
      '(()=>{const r=document.querySelector(".wave-hero").getBoundingClientRect();return{x:Math.round(r.left+r.width/2-230),y:Math.ceil(r.top+1),width:460,height:Math.floor(r.height-2)};})()',
    );
    fs.writeFileSync(
      path.join(path.dirname(output), 'wave-redesign-preview.png'),
      (await win.webContents.capturePage(crop, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const layoutChecks = await win.webContents.executeJavaScript(
      '(' +
        async function () {
          const wait = () => new Promise((r) => setTimeout(r, 50)),
            main = document.querySelector('main');
          const results = [];
          for (const dark of [true, false])
            for (const width of [360, 420]) {
              document.documentElement.classList.toggle('dark', dark);
              main.style.maxWidth = width + 'px';
              main.style.margin = '0 auto';
              await wait();
              const root = document.querySelector('.wave-control').getBoundingClientRect();
              const stage = document.querySelector('.wave-control-stage').getBoundingClientRect();
              for (const button of document.querySelectorAll('[data-wave-slice]')) {
                button.focus();
                await wait();
                const card = button.querySelector('.wave-slice-copy').getBoundingClientRect();
                const desc = button
                  .querySelector('.wave-slice-description')
                  .getBoundingClientRect();
                if (card.left < root.left - 1 || card.right > root.right + 1)
                  throw Error(
                    'Expanded mode card escapes narrow layout ' +
                      width +
                      ' ' +
                      button.dataset.waveSlice,
                  );
                if (card.top < stage.top - 1 || card.bottom > stage.bottom + 1)
                  throw Error('Mode card overlaps heading or settings ' + button.dataset.waveSlice);
                const action = button.querySelector('.wave-slice-action').getBoundingClientRect();
                if (
                  action.bottom > card.bottom - 7 ||
                  action.right > card.right - 7 ||
                  desc.bottom > action.top - 2
                )
                  throw Error(
                    'Mode contents escape square ' +
                      button.dataset.waveSlice +
                      ' ' +
                      JSON.stringify({
                        width,
                        dark,
                        waveSize: getComputedStyle(
                          document.querySelector('.wave-control'),
                        ).getPropertyValue('--wave-size'),
                        card: { x: card.x, y: card.y, width: card.width, height: card.height },
                        desc: { bottom: desc.bottom, height: desc.height },
                        action: { top: action.top, bottom: action.bottom, right: action.right },
                      }),
                  );
                if (
                  parseFloat(
                    getComputedStyle(button.querySelector('.wave-slice-description')).fontSize,
                  ) < 12
                )
                  throw Error('Explanation text is too small');
                if (
                  !/^rgb\(/.test(
                    getComputedStyle(button.querySelector('.wave-slice-shape')).backgroundColor,
                  )
                )
                  throw Error('Explanation background is translucent');
                if (desc.bottom > card.bottom - 7)
                  throw Error(
                    'Mode explanation is clipped ' + width + ' ' + button.dataset.waveSlice,
                  );
              }
              const sourcePanel = document.querySelector('.wave-sources').getBoundingClientRect();
              const circle = document.querySelector('.wave-pizza').getBoundingClientRect();
              if (
                sourcePanel.left < root.left ||
                sourcePanel.right > root.right ||
                sourcePanel.top < circle.bottom + 12
              )
                throw Error('Source panel escapes or overlaps narrow layout');
              results.push({ dark, width, allSixExplanationsFit: true, sourcePanelFits: true });
            }
          main.style.maxWidth = '';
          main.style.margin = '';
          document.documentElement.classList.add('dark');
          document.activeElement.blur();
          await wait();
          return results;
        }.toString() +
        ')()',
    );
    console.log('WAVE_RADIAL_LAYOUT_OK ' + JSON.stringify(layoutChecks));
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });

    // Keep original hit area active through the morph, even near the circle's centre.
    const innerPoint = await win.webContents.executeJavaScript(
      '(()=>{const r=document.querySelector(".wave-pizza").getBoundingClientRect();return{x:r.left+r.width*.42,y:r.top+r.height*.45};})()',
    );
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(innerPoint.x),
      y: Math.round(innerPoint.y),
    });
    await win.webContents.executeJavaScript(
      '(async()=>{await new Promise(r=>setTimeout(r,500));if(document.querySelector(\'[data-wave-slice="chill"]\').dataset.preview!=="true")throw Error("Morph lost its original hit area");})()',
    );
    await win.webContents.executeJavaScript(
      'document.querySelector("#press-target").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));new Promise(r=>setTimeout(r,450))',
    );
    assert.equal(
      await win.webContents.executeJavaScript(
        'document.querySelector(".wave-settings").getAttribute("aria-expanded")',
      ),
      'false',
    );
    console.log('WAVE_RADIAL_UI_OK ' + JSON.stringify(waveChecks));
    await win.webContents.executeJavaScript(
      'window.showFixture("desktop");window.updateFixture({currentTrack:window.tracks[0]});new Promise(r=>setTimeout(r,300))',
    );

    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: false,
    });
    const rect = await win.webContents.executeJavaScript(
      '(()=>{const b=document.querySelector("#press-target"),r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,duration:getComputedStyle(b).transitionDuration};})()',
    );
    assert.match(rect.duration, /0.14s/);
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
    });
    win.webContents.sendInputEvent({
      type: 'mouseDown',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      button: 'left',
      clickCount: 1,
    });
    const pressedScale = await win.webContents.executeJavaScript(
      '(async()=>{const deadline=performance.now()+1000;let scale;do{scale=getComputedStyle(document.querySelector("#press-target")).scale;if(scale==="0.97")return scale;await new Promise(requestAnimationFrame);}while(performance.now()<deadline);return scale;})()',
    );
    assert.equal(pressedScale, '0.97');
    win.webContents.sendInputEvent({
      type: 'mouseUp',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      button: 'left',
      clickCount: 1,
    });
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reduced = await win.webContents.executeJavaScript(
      'getComputedStyle(document.querySelector(".soso-track-enter")).animationDuration',
    );
    assert.ok(parseFloat(reduced) <= 0.001, reduced);
    const reducedControls = await win.webContents.executeJavaScript(`(async()=>{
      window.showFixture('desktop','motion'); window.setQueueOpen(true);
      await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
      const selectors=['.soso-nav-marker','.soso-transport-play','.soso-control-icon','[data-queue-drawer]'];
      const result=selectors.map(selector=>{
        const style=getComputedStyle(document.querySelector(selector));
        return {selector,durations:[...style.transitionDuration.split(','),...style.animationDuration.split(',')].map(parseFloat)};
      });
      window.setQueueOpen(false);
      return result;
    })()`);
    for (const result of reducedControls) {
      assert.ok(
        result.durations.every((value) => value <= 0.001),
        JSON.stringify(result),
      );
    }
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    const dailyRetry = await win.webContents.executeJavaScript(`(async () => {
      const originalTimeout = window.setTimeout;
      const originalRecommendations = window.electronAPI.getRecommendedTracks;
      let requests = 0;
      let sawFailure = false;
      window.setTimeout = (callback, delay, ...args) =>
        originalTimeout(callback, delay === 30000 ? 100 : delay, ...args);
      window.electronAPI.getRecommendedTracks = async () => {
        requests++;
        if (requests === 1) throw Error('Temporary catalog failure');
        if (requests === 2) return [];
        return [window.tracks[0]];
      };
      try {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new Event('visibilitychange'));
        window.showFixture('desktop', 'wave');
        for (let i = 0; i < 100; i++) {
          const section = document.querySelector('[aria-labelledby="daily-recommendations-title"]');
          sawFailure ||= !!section?.querySelector('button') && requests === 1;
          if (section?.querySelector('.soso-music-card')) return { requests, sawFailure };
          await new Promise(resolve => originalTimeout(resolve, 10));
        }
        throw Error('Daily picks did not recover on the open home page. Requests: ' + requests);
      } finally {
        window.showFixture('desktop');
        while (document.querySelector('[aria-labelledby="daily-recommendations-title"]')) {
          await new Promise(resolve => originalTimeout(resolve, 10));
        }
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
        window.setTimeout = originalTimeout;
        window.electronAPI.getRecommendedTracks = originalRecommendations;
      }
    })()`);
    assert.deepEqual(dailyRetry, { requests: 3, sawFailure: true });
    console.log('UI_DAILY_RETRY_OK ' + JSON.stringify(dailyRetry));
    await checkSearch();
    win.webContents.debugger.detach();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(
      'UI_PRESS_AND_REDUCED_MOTION_OK ' +
        JSON.stringify({ externalRequests: external.length, errors: errors.length }),
    );
    win.destroy();
    clearTimeout(deadline);
    app.exit(0);
  } catch (error) {
    console.error(error, errors);
    win.destroy();
    clearTimeout(deadline);
    app.exit(1);
  }
});
