import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function loadWindowsMsvcEnvironment(env) {
  if (process.platform !== 'win32' || env.VSCMD_ARG_TGT_ARCH === 'x64') return;
  const vswhere = path.join(
    env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
    'Microsoft Visual Studio/Installer/vswhere.exe',
  );
  if (fs.existsSync(vswhere)) {
    const found = spawnSync(
      vswhere,
      ['-latest', '-products', '*', '-find', 'VC/Auxiliary/Build/vcvars64.bat'],
      { encoding: 'utf8', windowsHide: true },
    );
    const vcvars = found.stdout?.trim().split(/\r?\n/)[0];
    if (vcvars && fs.existsSync(vcvars)) {
      const setup = spawnSync(
        env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `call "${vcvars}" >nul && set`],
        { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true },
      );
      if (setup.status === 0)
        for (const line of setup.stdout.split(/\r?\n/)) {
          const equals = line.indexOf('=');
          if (equals > 0) env[line.slice(0, equals)] = line.slice(equals + 1);
        }
    }
  }
}
