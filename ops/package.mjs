import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageFiles } from './files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const archive = resolve(process.argv[2] ?? join(root, 'release', `xingtu-workflow-${pkg.version}.tar.gz`));
const temporary = mkdtempSync(join(tmpdir(), 'xingtu-package-'));
const directory = `xingtu-workflow-${pkg.version}`;
try {
  for (const file of packageFiles) {
    const target = join(temporary, directory, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, file), target);
  }
  mkdirSync(dirname(archive), { recursive: true });
  const result = spawnSync('tar', ['-czf', archive, '-C', temporary, directory], {
    stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tar 退出码 ${result.status}`);
  console.log(archive);
  console.log('SHA-256 ' + createHash('sha256').update(readFileSync(archive)).digest('hex'));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
