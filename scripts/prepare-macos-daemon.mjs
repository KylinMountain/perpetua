import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = join(root, 'desktop', 'src-tauri', 'daemon');
const scratch = mkdtempSync(join(dirname(target), '.daemon-build-'));
const bundle = join(scratch, 'bundle');
const run = (program, args, cwd) => execFileSync(program, args, { cwd, stdio: 'inherit' });
const version = 'v' + process.versions.node;
const url = 'https://nodejs.org/dist/' + version;
// Downloads are kept per Node version, so packaging again does not fetch the same archives.
const cache = join(process.env.PERPETUA_NODE_CACHE || join(homedir(), 'Library', 'Caches', 'perpetua', 'node'), version);
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const download = (name, path) => {
  const partial = path + '.partial';
  run('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '3', '--proto', '=https', '--output', partial, url + '/' + name]);
  renameSync(partial, path);
};

if (process.platform !== 'darwin' || Number(process.versions.node.split('.')[0]) !== 24) {
  rmSync(scratch, { recursive: true, force: true });
  throw new Error('Preparing the universal macOS daemon requires macOS and Node 24');
}

try {
  mkdirSync(cache, { recursive: true });
  const sums = join(cache, 'SHASUMS256.txt');
  if (!existsSync(sums)) download('SHASUMS256.txt', sums);
  const checksums = new Map(readFileSync(sums,'utf8').trim().split('\n').map(line => {
    const [hash,file] = line.trim().split(/\s+/);
    return [file,hash];
  }));
  const executables = [];
  for (const arch of ['arm64','x64']) {
    const name = 'node-' + version + '-darwin-' + arch;
    const archive = name + '.tar.gz';
    const path = join(cache,archive);
    if (!existsSync(path) || sha256(path) !== checksums.get(archive)) download(archive,path);
    if (sha256(path) !== checksums.get(archive)) {
      rmSync(path, { force: true });
      throw new Error('Node distribution checksum mismatch for ' + archive);
    }
    run('tar',['-xzf',path,'-C',scratch,name + '/bin/node',name + '/LICENSE']);
    executables.push(join(scratch,name,'bin','node'));
  }

  mkdirSync(bundle);
  run('lipo',['-create',...executables,'-output',join(bundle,'node')]);
  run('codesign',['--force','--sign','-',join(bundle,'node')]);
  cpSync(join(dirname(dirname(executables[0])),'LICENSE'),join(bundle,'NODE-LICENSE'));
  run(process.execPath,[join(root,'node_modules','typescript','bin','tsc'),'-p',join(root,'tsconfig.json')],root);
  for (const file of ['package.json','pnpm-lock.yaml','dist','web','integrations','THIRD_PARTY_NOTICES.md']) {
    cpSync(join(root,file),join(bundle,file),{recursive:true});
  }
  // Install production dependencies without store symlinks so the resources are relocatable.
  run('pnpm',['install','--prod','--frozen-lockfile','--ignore-scripts','--ignore-workspace','--config.node-linker=hoisted'],bundle);
  run(join(bundle,'node'),[join(bundle,'dist','cli.js'),'employee','--help'],tmpdir());
  rmSync(target,{recursive:true,force:true});
  renameSync(bundle,target);
  console.log('Staged the universal macOS daemon at ' + target);
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
