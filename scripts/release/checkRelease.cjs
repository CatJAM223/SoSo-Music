'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readVersion } = require('./version.cjs');
const root = path.resolve(__dirname, '../..');
const info = readVersion(root);
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
if (lock.version !== info.version || lock.packages?.['']?.version !== info.version) {
  throw new Error(
    'package-lock.json расходится с package.json. Используйте npm run release:version -- X.Y.Z.',
  );
}
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
if (!changelog.split(/\r?\n/).some((line) => line.startsWith('### [' + info.version + ']'))) {
  throw new Error('Добавьте запись для версии ' + info.version + ' в CHANGELOG.md.');
}
for (const file of ['README.md', 'README.ru.md', 'CHANGELOG.md', 'LICENSE', 'USAGE_NOTICE.txt']) {
  if (!fs.statSync(path.join(root, file)).isFile()) throw new Error('Отсутствует ' + file);
}
const tauri = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const cargo = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
const packageSection = cargo.split(/(?=^\[)/m).find((section) => section.startsWith('[package]'));
const cargoVersion = packageSection?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (tauri.version !== info.version || cargoVersion !== info.version) {
  throw new Error('Версии package.json, tauri.conf.json и src-tauri/Cargo.toml должны совпадать.');
}
const notes = path.join(root, 'docs/releases', 'v' + info.version + '.md');
if (!fs.statSync(notes, { throwIfNoEntry: false })?.isFile()) {
  throw new Error('Отсутствуют заметки к выпуску v' + info.version + '.');
}
console.log('Release metadata OK: ' + info.version);
console.log('Windows: SoSo-Music-' + info.version + '-windows-x64-setup.exe');
