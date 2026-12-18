'use strict';
const fs = require('node:fs');
const path = require('node:path');
function versionInfo(version) {
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
    throw new Error('Версия должна иметь формат MAJOR.MINOR.PATCH.');
  }
  const [major, minor, patch] = version.split('.').map(Number);
  const code = major * 1000000 + minor * 1000 + patch;
  if (!Number.isSafeInteger(code) || minor >= 1000 || patch >= 1000 || code < 1 || code > 2100000000) {
    throw new Error('Версия выходит за поддерживаемый диапазон.');
  }
  return {
    version,
    windowsInstaller: 'SoSo-Music-' + version + '-windows-x64-setup.exe',
    linuxDeb: 'SoSo-Music-' + version + '-linux-amd64.deb',
    linuxAppImage: 'SoSo-Music-' + version + '-linux-x86_64.AppImage',
  };
}
function readVersion(root) {
  return versionInfo(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
}
module.exports = { versionInfo, readVersion };
