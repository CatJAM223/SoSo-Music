const { fixture, ChromiumPage, network } = require('../testing/browserFixture.cjs');
const fs = require('fs'),
  path = require('path');
const [input, output] = process.argv.slice(2);
fixture
  .start()
  .then(async () => {
    fs.mkdirSync(output, { recursive: true });
    const window = new ChromiumPage({
      width: 768,
      height: 432,
    });
    await window.loadFile(path.join(input, 'index.html'));
    for (const [preset, mode, weather, name] of [
      ['default', 'dark', 'clear', 'default-dark'],
      ['default', 'light', 'clear', 'default-light'],
      ['sakura', 'light', 'clear', 'sakura'],
      ['weather', 'light', 'clear', 'weather-clear'],
      ['weather', 'dark', 'rain', 'weather-rain'],
      ['blackhole', 'dark', 'clear', 'blackhole'],
      ['nighttrain', 'dark', 'clear', 'nighttrain'],
      ['cassette', 'dark', 'clear', 'cassette'],
    ]) {
      await window.evaluate(
        `window.renderTheme(${JSON.stringify(preset)},${JSON.stringify(mode)},${JSON.stringify(weather)})`,
      );
      await new Promise((r) => setTimeout(r, 1000));
      fs.writeFileSync(path.join(output, name + '.png'), (await window.capturePage()).toPNG());
      console.log('Captured', name);
    }
    fixture.exit(0);
  })
  .catch((e) => {
    console.error(e);
    fixture.exit(1);
  });
