const { fixture, ChromiumPage, network } = require('./browserFixture.cjs');
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
// Use a reduced-motion baseline to catch accidental resets of explicit media emulation.
const output = path.resolve(process.argv[2]);
let activeStage = 'startup';
const deadline = setTimeout(() => {
  console.error('UI interactions timed out during ' + activeStage);
  fixture.exit(1);
}, 55000);
fixture.start().then(async () => {
  const external = [];
  network.onBeforeRequest((details, reply) => {
    const allowed = /^(file|data|blob|devtools):/.test(details.url);
    if (!allowed) external.push(details.url);
    reply({ cancel: !allowed });
  });
  const win = new ChromiumPage({
    width: 1100,
    height: 800,
  });
  for (const [method, budgetMs] of [
    ['evaluate', 10000],
    ['capturePage', 5000],
  ]) {
    const invoke = win[method].bind(win);
    win[method] = async (...args) => {
      activeStage =
        method +
        ' ' +
        (typeof args[0] === 'string' ? args[0].replace(/\s+/g, ' ').slice(0, 100) : 'snapshot');
      let timer;
      try {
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
      }
    };
  }
  const errors = [];
  win.on('console-message', (_, level, message) => {
    if (level === 3) errors.push(message);
  });
  const checkSearch = async () => {
    await win.devtools.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    await win.evaluate(`(async()=>{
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
    assert.equal(await win.evaluate('window.fixtureComputeReady'), true);
    if (process.argv.includes('--search-only')) {
      await checkSearch();
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      await win.close();
      clearTimeout(deadline);
      fixture.exit(0);
      return;
    }
    const roomLayout = await win.evaluate(`(async()=>{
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
    await win.evaluate('window.showFixture("desktop", "table")');
    const tablePage = await win.page;
    await tablePage.locator('.track-table').waitFor();
    for (const width of [616, 760, 960]) {
      const layout = await tablePage.evaluate((width) => {
        document.querySelector('main').style.width = width + 'px';
        const row = document.querySelector('.soso-track-row');
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        return {
          preview: rect('.snippet-icon').width > 0,
          album: rect('.album-icon').width > 0,
          title: row.children[2].getBoundingClientRect().width,
          rowHeight: row.offsetHeight,
          durationAligned:
            Math.abs(
              row.lastElementChild.getBoundingClientRect().right -
                rect('.track-table > .track-grid > :last-child').right,
            ) < 1,
        };
      }, width);
      assert.equal(layout.preview, width <= 800);
      assert.equal(layout.album, width <= 680);
      assert.equal(layout.rowHeight, 56);
      assert.equal(layout.durationAligned, true);
      assert.ok(layout.title >= 230, JSON.stringify(layout));
      if (width === 616) {
        const album = tablePage.locator('.track-album button').first();
        await album.focus();
        await tablePage.keyboard.press('Enter');
        assert.equal(await tablePage.evaluate(() => window.fixtureAlbum), 'Fixture');
      }
    }
    console.log('TRACK_TABLE_ADAPTIVE_LAYOUT_OK');

    await win.devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    assert.equal(
      await win.evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),
      false,
      'Animation checks require the explicitly selected no-preference mode',
    );
    await win.evaluate(`(async () => {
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
    })()`);
    const page = await win.page;
    const editButton = page.locator('.playlist-cover-edit');
    await editButton.hover();
    const checkFill = () =>
      editButton.evaluate(async (button) => {
        await Promise.all(
          button.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {})),
        );
        const corner = button.getBoundingClientRect();
        const art = button.parentElement.getBoundingClientRect();
        return (
          Math.abs(corner.top - art.top) < 0.1 &&
          Math.abs(corner.left - art.left) < 0.1 &&
          new DOMMatrixReadOnly(getComputedStyle(button, '::before').transform).a === 1
        );
      });
    assert.ok(await checkFill(), 'Pencil hover leaves a gap at the cover edge');
    await page.mouse.down();
    assert.ok(await checkFill(), 'Pencil press shrinks the corner fill');
    await page.mouse.up();
    await page.locator('.edit-playlist-dialog:modal').waitFor();
    assert.ok(await checkFill(), 'Pencil fill disappears while editing');
    await win.evaluate(`(async () => {
      const ensure = (condition, message) => { if (!condition) throw Error(message); };
      const editor = document.querySelector('.edit-playlist-dialog:modal');
      const file = editor.querySelector('input[type=file]');
      const field = editor.querySelector('input[required]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Edited draft');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      file.dispatchEvent(new Event('cancel', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 30));
      ensure(editor.open && field.value === 'Edited draft', 'Cancelling the file picker closed or reset the playlist editor');
      editor.requestClose();
    })()`);
    await page.locator('.edit-playlist-dialog').waitFor({ state: 'detached' });
    assert.equal(await editButton.getAttribute('aria-expanded'), 'false');
    await win.evaluate("window.showFixture('desktop')");
    console.log('PLAYLIST_EDITOR_AND_TITLE_BAR_OK');
    for (const width of [1100, 620]) {
      win.setContentSize(width, 800);
      const positions = await win.evaluate(`(async () => {
        const tick = () => new Promise(resolve => setTimeout(resolve, 30));
        const visibleTrack = () => document.querySelector('.soso-player-bar .soso-track-switch');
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
    await win.devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reducedSlide = await win.evaluate(
      'getComputedStyle(document.querySelector(".soso-player-bar .soso-track-switch")).animationName',
    );
    assert.equal(reducedSlide, 'none');
    await win.devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    console.log('DIRECTIONAL_TRACK_SWITCH_OK');
    await win.evaluate(
      'document.documentElement.classList.add("dark");document.documentElement.dataset.theme="default";document.documentElement.style.setProperty("--theme-accent","#eab308");document.documentElement.style.setProperty("--theme-accent-rgb","234, 179, 8");',
    );
    for (const [layout, width, height] of [['desktop', 1100, 800]]) {
      win.setContentSize(width, height);
      const result = await win.evaluate(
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
            window.setAnimationSleep(true);
            await tick();
            const spinner = row('sc_1').querySelector('.animate-spin');
            if (getComputedStyle(spinner).animationPlayState !== 'paused')
              throw Error('Background spinner is still running');
            const bar = document.querySelector('.soso-player-bar');
            if (getComputedStyle(bar).opacity !== '1' || getComputedStyle(bar).transform !== 'none')
              throw Error('Player controls must be visible without focus');
            const view = document.querySelector('main');
            view.classList.add('soso-view-enter');
            await until(() => getComputedStyle(view).opacity === '1', 'Page frozen before focus');
            view.classList.remove('soso-view-enter');
            window.setAnimationSleep(false);
            await tick();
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
            if (
              !document
                .querySelector('.wave-control [role="status"]')
                .textContent.includes('Подбираю трек') ||
              !pending.querySelector('.wave-action .lucide-square') ||
              getComputedStyle(pending.querySelector('.wave-record'), '::before')
                .animationPlayState !== 'paused, running'
            )
              throw Error('Missing Wave loading indication on the deck');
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
      await win.devtools.sendCommand('Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
      await win.evaluate('document.querySelector(".soso-transport-play").focus()');
      win.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      assert.ok(
        await win.evaluate(`
        new Promise(resolve=>requestAnimationFrame(()=>resolve(
          !!document.querySelector('.soso-transport-forward:focus-visible') &&
          !document.querySelector('.soso-transport-forward .soso-transport-hint')
        )))
      `),
        'Next track should be focusable without revealing a title',
      );
      await win.devtools.sendCommand('Emulation.setFocusEmulationEnabled', {
        enabled: false,
      });
      await win.evaluate(
        'window.updateFixture({currentTrack:window.tracks[1],isLoadingTrack:true});new Promise(done=>setTimeout(done,200));',
      );
      fs.writeFileSync(
        path.join(path.dirname(output), 'ui-response-' + layout + '.png'),
        (await win.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
      );
    }
    const motion = await win.evaluate(`(async()=>{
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
    const cardPoint = await win.evaluate(
      '(()=>{const r=document.querySelector(".soso-music-card").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()',
    );
    win.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(cardPoint.x),
      y: Math.round(cardPoint.y),
    });
    const cardMotion = await win.evaluate(
      '(async()=>{await new Promise(r=>setTimeout(r,260));await new Promise(requestAnimationFrame);return getComputedStyle(document.querySelector(".soso-music-card")).translate;})()',
    );
    assert.equal(cardMotion, 'none');
    assert.equal(
      await win.evaluate('document.querySelector(".soso-music-card").matches(":hover")'),
      true,
    );
    fs.writeFileSync(
      path.join(path.dirname(output), 'ui-motion-navigation.png'),
      (await win.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    await win.evaluate(
      'window.showFixture("desktop");window.updateFixture({currentTrack:window.tracks[0],isPlaying:false});new Promise(r=>setTimeout(r,300))',
    );
    const seekRect = await win.evaluate(
      '(()=>{const r=document.querySelector(".soso-timeline").getBoundingClientRect();return{x:r.x,y:r.y+r.height/2,width:r.width,railHeight:document.querySelector(".soso-timeline-rail").getBoundingClientRect().height};})()',
    );
    assert.equal(seekRect.railHeight, 5);
    const seekInput = (type, fraction, button = 'left') =>
      win.sendInputEvent({
        type,
        x: Math.round(seekRect.x + seekRect.width * fraction),
        y: Math.round(seekRect.y),
        ...(type === 'mouseMove' ? {} : { button, clickCount: 1 }),
      });
    seekInput('mouseMove', 0.6);
    const preview = await win.evaluate(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seek-preview]");i++)await new Promise(r=>setTimeout(r,10));return document.querySelector("[data-seek-preview]")?.textContent ?? JSON.stringify({rect:document.querySelector(".soso-timeline").getBoundingClientRect().toJSON(),active:document.querySelector(".soso-timeline").getAttribute("aria-disabled")});})()',
    );
    assert.match(preview, /1:4[78]/);
    const previewLayout = await win.evaluate(`(async () => {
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
    await win.evaluate(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seeking]");i++)await new Promise(r=>setTimeout(r,10));})()',
    );
    seekInput('mouseMove', 0.75);
    const dragging = await win.evaluate(
      '(async()=>{for(let i=0;i<20&&Math.abs(Number(document.querySelector(".soso-timeline").getAttribute("aria-valuenow"))-135)>1;i++)await new Promise(r=>setTimeout(r,10));return {value:document.querySelector(".soso-timeline").getAttribute("aria-valuenow"),actions:window.actions};})()',
    );
    assert.ok(Math.abs(Number(dragging.value) - 135) <= 1, JSON.stringify(dragging));
    assert.deepEqual(dragging.actions, [], 'Dragging should preview without repeatedly seeking');
    fs.writeFileSync(
      path.join(path.dirname(output), 'ui-motion-seek.png'),
      (await win.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
    );
    seekInput('mouseUp', 0.75);
    const committed = await win.evaluate(
      '(async()=>{for(let i=0;i<20&&!window.actions.length;i++)await new Promise(r=>setTimeout(r,10));return {actions:window.actions,value:document.querySelector(".soso-timeline").getAttribute("aria-valuenow")};})()',
    );
    assert.equal(committed.actions.length, 1);
    assert.ok(Math.abs(Number(committed.value) - 135) <= 1);
    seekInput('mouseDown', 0.2);
    await win.evaluate(
      '(async()=>{for(let i=0;i<20&&!document.querySelector("[data-seeking]");i++)await new Promise(r=>setTimeout(r,10));})()',
    );
    await win.evaluate(
      '(()=>{const s=document.querySelector(".soso-timeline");s.dispatchEvent(new PointerEvent("pointercancel",{pointerId:1,bubbles:true}));})()',
    );
    seekInput('mouseUp', 0.2);
    assert.equal(await win.evaluate('window.actions.length'), 1, 'Cancelled scrub must not commit');
    console.log(
      'UI_SEEK_PREVIEW_OK ' +
        JSON.stringify({ hover: true, dragPreview: true, singleCommit: true, cancel: true }),
    );
    // Keep the pointer clear of the cabinet during keyboard checks.
    win.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    win.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    win.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await win.devtools.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    // Exercise the real Discover view. Hit the door away from the handle.
    await win.evaluate('window.showFixture("desktop","wave")');
    const door = page.locator('.wave-settings');
    const modes = page.locator('[data-wave-mode]');
    const stage = page.locator('.wave-control-stage');
    await door.waitFor();
    assert.equal(await modes.count(), 5);
    assert.equal(await page.locator('.wave-modes').evaluate((el) => el.inert), true);
    await page.evaluate(() =>
      Promise.all(
        document
          .querySelector('main')
          .getAnimations()
          .map((a) => a.finished),
      ),
    );
    const before = await stage.boundingBox();
    await page.evaluate(() =>
      window.updateFixture({ isWaveActive: true, currentTrack: window.tracks[0], isPlaying: true }),
    );
    await page.locator('.wave-control[data-playing=true]').waitFor();
    const deck = page.locator('.wave-deck');
    await deck.hover();
    assert.equal(await deck.locator('.wave-action .lucide-pause').isVisible(), true);
    const motor = () =>
      deck
        .locator('.wave-record')
        .evaluate((el) => getComputedStyle(el, '::before').animationPlayState);
    assert.equal(await motor(), 'running, paused');
    const tip = page.locator('.wave-mode-tip:visible');
    await door.hover();
    assert.equal(await tip.count(), 0, 'Closed cabinet must not show a mode description');
    await door.click({ position: { x: 80, y: 42 } });
    const sliding = await page.locator('.wave-door').evaluate(async (el) => {
      const animation = el.getAnimations().find((a) => a.transitionProperty === 'transform');
      if (!animation) return false;
      await animation.ready;
      animation.pause();
      animation.currentTime = animation.effect.getTiming().duration / 2;
      const matrix = new DOMMatrix(getComputedStyle(el).transform);
      const width = el.offsetWidth;
      const box = el.getBoundingClientRect();
      const y = box.top + box.height / 2;
      const doorAt = (x) => document.elementFromPoint(x, y)?.closest('.wave-settings');
      if (!doorAt(box.left + 5) || doorAt(box.left - 5))
        throw Error('Door and pointer target separated during the slide');
      animation.play();
      await animation.finished;
      return matrix.m41 > 0 && matrix.m41 < width * 0.88 && matrix.m42 === 0 && matrix.m11 === 1;
    });
    assert.ok(sliding, 'The cabinet must slide sideways');
    assert.deepEqual(await stage.boundingBox(), before);
    const handle = await page.locator('.wave-door-track').boundingBox();
    const handleX = handle.x + handle.width * 0.945;
    const handleY = handle.y + handle.height / 2;
    await page.mouse.click(handleX, handleY);
    assert.equal(await door.getAttribute('aria-expanded'), 'false');
    await page.mouse.click(handleX, handleY);
    assert.equal(await door.getAttribute('aria-expanded'), 'true');
    await page
      .locator('.wave-door')
      .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await page.locator('[data-wave-mode=chill]').hover();
    await tip.waitFor();
    assert.match(await tip.innerText(), /спокойных жанрах/);
    await page.mouse.move(1, 1);
    await tip.waitFor({ state: 'hidden' });
    await page.locator('[data-wave-mode=chill]').hover();
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('[data-wave-mode=chill]')).transform !== 'none',
    );
    await page.keyboard.press('Escape');
    assert.equal(await door.getAttribute('aria-expanded'), 'false');
    assert.ok(await door.evaluate((el) => document.activeElement === el));
    assert.equal(await tip.count(), 0, 'Returning focus to the door must hide mode descriptions');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.dataset.waveMode === 'default');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.waveMode), 'energy');
    await page.mouse.move(1, 1);
    await tip.waitFor();
    assert.match(await tip.innerText(), /энергичные жанры/);
    await page.locator('[data-wave-mode=energy]').click();
    const inspectTransfer = async (incoming) => {
      const transfer = stage.locator('.wave-transfer[data-incoming=' + incoming + ']');
      await transfer.waitFor();
      const seek = async (fraction) =>
        transfer.evaluate((el, fraction) => {
          for (const a of el.getAnimations({ subtree: true })) {
            if (!['wave-move-cover', 'wave-move-record'].includes(a.animationName)) continue;
            a.pause();
            a.currentTime = a.effect.getTiming().duration * fraction;
          }
          const scene = el.closest('.wave-control-stage');
          if (
            scene.querySelectorAll('.wave-jacket').length !== 1 ||
            scene.querySelectorAll('.wave-record').length !== 1 ||
            getComputedStyle(scene.querySelector('[data-moving]')).opacity !== '0'
          )
            throw Error('Overlapping sleeves or discs');
          const cover = el.querySelector('.wave-jacket-face');
          if (fraction === 0.25 && el.dataset.incoming === 'false') {
            const next = scene.querySelector('[data-wave-mode=energy]').getBoundingClientRect();
            cover.style.pointerEvents = 'auto';
            const front = document.elementFromPoint(
              next.x + next.width / 2,
              next.y + next.height / 2,
            );
            cover.style.removeProperty('pointer-events');
            if (front !== cover) throw Error('Next sleeve appears over the outgoing cover');
          }
          const face = cover.getBoundingClientRect();
          return {
            height: face.height,
            width: face.width,
            depth: el.querySelector('.wave-jacket-spine').getBoundingClientRect().height,
          };
        }, fraction);
      const side = await seek(0.06);
      const tilt = await seek(0.25);
      // Check the actual composite, including pseudo-elements that a DOM hit test misses.
      // The centre of the second slot is under the yellow cover. Once the disc
      // leaves, a point to the left of the spindle should be bare metal.
      if (incoming) await seek(0.44);
      const shot = await stage.screenshot({
        path: path.join(
          path.dirname(output),
          incoming ? 'wave-bare-deck.png' : 'wave-front-cover.png',
        ),
      });
      const [red, green, blue] = await page.evaluate(
        async ({ png, x, y }) => {
          const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
          const frame = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const ctx = new OffscreenCanvas(1, 1).getContext('2d');
          ctx.drawImage(
            frame,
            Math.round(frame.width * x) - 3,
            Math.round(frame.height * y) - 3,
            6,
            6,
            0,
            0,
            1,
            1,
          );
          frame.close();
          return [...ctx.getImageData(0, 0, 1, 1).data];
        },
        { png: shot.toString('base64'), x: incoming ? 0.16 : 0.68, y: incoming ? 0.44 : 0.32 },
      );
      if (incoming)
        assert.ok(Math.min(red, green, blue) > 90, 'Second vinyl visible on empty deck');
      else assert.ok(red > 200 && green > 155 && blue < 150, 'Shelf painted over yellow cover');
      const face = await seek(0.5);
      assert.ok(side.depth > side.height && side.height < tilt.height && tilt.height < face.height);
      assert.ok(face.height > face.width * 0.98 && face.depth < side.depth * 0.2);
      if (process.env.SOSO_CAPTURE_WAVE === '1') {
        for (const fraction of [0.12, 0.25, 0.44, 0.55, 0.74]) {
          await seek(fraction);
          await stage.screenshot({
            path: path.join(
              path.dirname(output),
              'wave-case-' + (Number(incoming) + fraction) + '.png',
            ),
          });
        }
      }
      await transfer.evaluate((el) =>
        el.getAnimations({ subtree: true }).forEach((a) => a.finish()),
      );
    };
    await inspectTransfer(false);
    await inspectTransfer(true);
    assert.deepEqual(await page.evaluate(() => window.actions), ['mood:energy']);
    await page.locator('.wave-transfer').waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await page.locator('[data-wave-mode=energy]').getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      await page
        .locator('.wave-deck .wave-record')
        .evaluate((el) => getComputedStyle(el, '::after').backgroundColor),
      'rgb(244, 125, 89)',
    );
    await page.locator('.wave-reset').click();
    await page.locator('.wave-reset:disabled').waitFor();
    assert.deepEqual(await page.evaluate(() => window.actions), ['mood:energy', 'wave:energy']);
    assert.equal(await motor(), 'paused, running');
    const angles = await deck.evaluate((el) => {
      const record = el.querySelector('.wave-record');
      const attempt = el
        .getAnimations({ subtree: true })
        .find((a) => a.animationName === 'wave-start');
      const duration = attempt.effect.getTiming().duration;
      return [0, 0.21, 0.36, 0.58, 0.9].map((fraction) => {
        attempt.currentTime = fraction * duration;
        return parseFloat(getComputedStyle(record, '::before').rotate);
      });
    });
    assert.ok(
      angles[1] > 20 &&
        angles[2] < angles[1] &&
        angles[3] > angles[2] &&
        Math.abs(angles[4] - angles[0]) < 1,
      'Loading must try twice and roll back',
    );
    await page.evaluate(() =>
      window.updateFixture({ isWaveStarting: false, isLoadingTrack: false, isPlaying: true }),
    );
    await page.locator('.wave-deck[aria-busy=false]').waitFor();
    assert.equal(await motor(), 'running, paused');
    await deck.click();
    await page.locator('.wave-control[data-playing=false]').waitFor();
    assert.equal(await motor(), 'paused, paused');
    assert.equal(await deck.locator('.wave-action .lucide-play').isVisible(), true);
    await deck.click();
    await page.locator('.wave-control[data-playing=true]').waitFor();
    for (const source of ['youtube', 'soundcloud', 'all']) {
      const option = page.locator('[data-wave-source="' + source + '"]');
      await option.click();
      assert.equal(await option.getAttribute('aria-pressed'), 'true');
      assert.equal(await door.getAttribute('aria-expanded'), 'true');
    }
    assert.deepEqual(await page.evaluate(() => window.actions.slice(-3)), [
      'source:youtube',
      'source:soundcloud',
      'source:all',
    ]);
    // Replace the target while shelving, then reverse a partly extracted case.
    const select = (name) => page.locator('[data-wave-mode=' + name + ']').click();
    await select('discover');
    await select('mix');
    await stage.locator('.wave-transfer[data-incoming=true]').waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('.wave-transfer[data-incoming=true] .wave-record')
          ?.getAnimations()[0]?.currentTime > 200,
    );
    await select('default');
    await page
      .locator('.wave-control[data-mood=default][data-changing=false]')
      .waitFor({ timeout: 4000 });
    assert.deepEqual(await page.evaluate(() => window.actions.slice(-3)), [
      'mood:discover',
      'mood:mix',
      'mood:default',
    ]);
    await select('mix');
    await select('default');
    await page
      .locator('.wave-control[data-mood=default][data-changing=false]')
      .waitFor({ timeout: 4000 });
    assert.equal(await stage.locator('.wave-record').count(), 1);
    assert.equal(await stage.locator('[data-moving]').count(), 0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(
      await deck
        .locator('.wave-record')
        .evaluate((el) => getComputedStyle(el, '::before').animationName),
      'none',
    );
    await page.locator('.wave-deck').click();
    await page.locator('.wave-control[data-playing=false]').waitFor();
    await page.locator('[data-wave-mode=chill]').click();
    assert.equal(await page.locator('.wave-transfer').count(), 0);
    await page.locator('.wave-control[data-playing=true][data-mood=chill]').waitFor();
    const actionsBeforeSwap = await page.evaluate(() => window.actions.length);
    await page.locator('.wave-swap').click();
    assert.ok((await door.boundingBox()).x < (await page.locator('.wave-deck').boundingBox()).x);
    assert.ok((await page.locator('.wave-reset').boundingBox()).x > (await deck.boundingBox()).x);
    await page.locator('.wave-swap').click();
    assert.equal(await page.evaluate(() => window.actions.length), actionsBeforeSwap);
    const layoutChecks = await page.evaluate(async () => {
      const main = document.querySelector('main');
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      for (const dark of [true, false])
        for (const width of [360, 420, 640, 1024]) {
          document.documentElement.classList.toggle('dark', dark);
          main.style.maxWidth = width + 'px';
          const cabinet = rect('.wave-cabinet'),
            deck = rect('.wave-deck'),
            disc = rect('.wave-deck .wave-record'),
            spindle = rect('.wave-spindle'),
            shelf = rect('.wave-sources'),
            modes = rect('.wave-modes');
          const title = document.createRange();
          title.selectNodeContents(document.querySelector('.wave-control-heading'));
          const text = title.getBoundingClientRect();
          const scene = rect('.wave-control-stage');
          if (Math.abs(text.left + text.right - scene.left - scene.right) > 2)
            throw Error('Wave title is not centered at ' + width);
          const panel = rect('.wave-settings');
          const label = rect('.wave-settings span');
          if (
            Math.abs(label.left + label.width / 2 - (panel.left + (panel.width * 394) / 716)) > 1 ||
            (CSS.supports('text-box: trim-both ex alphabetic') &&
              Math.abs(label.top + label.height / 2 - (panel.top + (panel.height * 320) / 642)) > 1)
          )
            throw Error('Wave door label is off center between the screws at ' + width);
          for (const selector of ['.wave-reset', '.wave-swap']) {
            const button = rect(selector);
            if (
              button.left < deck.left ||
              button.right > deck.right ||
              button.top < disc.bottom ||
              button.bottom > deck.bottom
            )
              throw Error('Misplaced deck control ' + selector + ' at ' + width);
          }
          if (
            Math.abs(disc.width - disc.height) > 0.5 ||
            Math.abs(disc.left + disc.right - spindle.left - spindle.right) > 1 ||
            Math.abs(disc.top + disc.bottom - spindle.top - spindle.bottom) > 1
          )
            throw Error('Record is stretched or off center at ' + width);
          if (rect('.wave-door').left < modes.right)
            throw Error('Open door covers the record shelf at ' + width);
          if (deck.right > cabinet.left && deck.bottom > cabinet.top)
            throw Error('Overlapping cabinet and deck at ' + width);
          if (
            shelf.top < modes.bottom ||
            shelf.bottom > cabinet.bottom ||
            shelf.left < cabinet.left ||
            shelf.right > cabinet.right
          )
            throw Error('Misplaced source shelf at ' + width);
          for (const button of document.querySelectorAll('[data-wave-mode],[data-wave-source]')) {
            if (
              button.scrollWidth > button.clientWidth + 1 ||
              button.scrollHeight > button.clientHeight + 1
            )
              throw Error('Clipped ' + button.textContent + ' at ' + width);
          }
        }
      main.style.maxWidth = '';
      document.documentElement.classList.add('dark');
      const control = document.querySelector('.wave-control');
      return {
        background: getComputedStyle(control).backgroundColor,
        image: getComputedStyle(control).backgroundImage,
        footer: !!control.querySelector('footer'),
      };
    });
    assert.deepEqual(layoutChecks, {
      background: 'rgba(0, 0, 0, 0)',
      image: 'none',
      footer: false,
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('#press-target').click();
    assert.equal(await door.getAttribute('aria-expanded'), 'false');
    console.log('WAVE_CABINET_UI_OK');
    await win.evaluate(
      'window.showFixture("desktop");window.updateFixture({currentTrack:window.tracks[0]});new Promise(r=>setTimeout(r,300))',
    );

    await win.devtools.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: false,
    });
    const rect = await win.evaluate(
      '(()=>{const b=document.querySelector("#press-target"),r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,duration:getComputedStyle(b).transitionDuration};})()',
    );
    assert.match(rect.duration, /0.14s/);
    win.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
    });
    win.sendInputEvent({
      type: 'mouseDown',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      button: 'left',
      clickCount: 1,
    });
    const pressedScale = await win.evaluate(
      '(async()=>{const deadline=performance.now()+1000;let scale;do{scale=getComputedStyle(document.querySelector("#press-target")).scale;if(scale==="0.97")return scale;await new Promise(requestAnimationFrame);}while(performance.now()<deadline);return scale;})()',
    );
    assert.equal(pressedScale, '0.97');
    win.sendInputEvent({
      type: 'mouseUp',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      button: 'left',
      clickCount: 1,
    });
    await win.devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reduced = await win.evaluate(
      'getComputedStyle(document.querySelector(".soso-track-enter")).animationDuration',
    );
    assert.ok(parseFloat(reduced) <= 0.001, reduced);
    const reducedControls = await win.evaluate(`(async()=>{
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
    await win.devtools.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    const dailyRetry = await win.evaluate(`(async () => {
      const originalTimeout = window.setTimeout;
      const originalRecommendations = window.desktopAPI.getRecommendedTracks;
      let requests = 0;
      let sawFailure = false;
      window.setTimeout = (callback, delay, ...args) =>
        originalTimeout(callback, delay === 30000 ? 100 : delay, ...args);
      window.desktopAPI.getRecommendedTracks = async () => {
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
        window.desktopAPI.getRecommendedTracks = originalRecommendations;
      }
    })()`);
    assert.deepEqual(dailyRetry, { requests: 3, sawFailure: true });
    console.log('UI_DAILY_RETRY_OK ' + JSON.stringify(dailyRetry));
    const chartRequests = await win.evaluate(`(async () => {
      const api = window.desktopAPI;
      const previous = { getCharts: api.getCharts, getLikedTracks: api.getLikedTracks };
      const liked = { deezer_id: 'sc_1', title: 'Saved fixture', artist: 'Fixture Artist', cover_url: window.tracks[0].album.cover };
      let likes = [liked], requests = 0;
      const wait = async (check) => {
        for (let i = 0; i < 100; i++) {
          if (check()) return;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        throw Error('Trending did not follow library changes. Requests: ' + requests);
      };
      const section = () => document.querySelector('[aria-labelledby="trending-title"]');
      const setLikes = (rows) => {
        likes = rows;
        window.updateFixture({likedTrackIds:new Set(rows.map(row => row.deezer_id))});
      };
      api.getLikedTracks = async () => likes;
      api.getCharts = async () => {
        requests++;
        return {tracks:{data:[{...window.tracks[1],id:'yt_chart',source:'youtube',title:'Trending fixture'}]}};
      };
      try {
        window.showFixture('desktop','wave');
        await wait(() => document.querySelector('img[alt="Saved fixture"]'));
        if (section() || requests) throw Error('Charts loaded with an existing like');
        setLikes([]);
        await wait(() => section()?.textContent.includes('Trending fixture'));
        setLikes([liked]);
        await wait(() => !section() && document.querySelector('img[alt="Saved fixture"]'));
        setLikes([]);
        await wait(() => requests === 2 && section()?.textContent.includes('Trending fixture'));
        return requests;
      } finally {
        window.showFixture('desktop');
        Object.assign(api, previous);
      }
    })()`);
    assert.equal(chartRequests, 2);
    console.log('UI_TRENDING_EMPTY_LIKES_OK');
    await checkSearch();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(
      'UI_PRESS_AND_REDUCED_MOTION_OK ' +
        JSON.stringify({ externalRequests: external.length, errors: errors.length }),
    );
    await win.close();
    clearTimeout(deadline);
    fixture.exit(0);
  } catch (error) {
    console.error(error, errors);
    await win.close();
    clearTimeout(deadline);
    fixture.exit(1);
  }
});
