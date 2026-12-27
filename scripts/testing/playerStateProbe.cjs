const { fixture, ChromiumPage, network } = require('./browserFixture.cjs');
const path = require('path');
const output = process.argv[2];
let win;
const timeout = setTimeout(() => {
  console.error('Player state browser check timed out');
  fixture.exit(1);
}, 25000);
fixture
  .start()
  .then(async () => {
    let externalRequests = 0;
    network.onBeforeRequest((details, callback) => {
      const allowed = /^(file|data|blob):/.test(details.url);
      if (!allowed) externalRequests++;
      callback({ cancel: !allowed });
    });
    win = new ChromiumPage({});
    await win.loadFile(path.join(output, 'index.html'));
    const result = await win.evaluate('verifyPlayerState()');
    if (externalRequests) throw Error('Unexpected external requests: ' + externalRequests);
    console.log('NATIVE_PLAYER_STATE_OK', JSON.stringify({ ...result, externalRequests }));
    clearTimeout(timeout);
    await win.close();
    fixture.exit(0);
  })
  .catch((error) => {
    console.error(error);
    clearTimeout(timeout);
    fixture.exit(1);
  });
