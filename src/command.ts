import spawn from 'cross-spawn-cb';
import getopts from 'getopts-compat';
import { bind } from 'node-version-call';
import path from 'path';
import type { Writable } from 'stream';
import type { CommandCallback, CommandOptions } from 'tsds-lib';
import url from 'url';
import concatWritable from './lib/concat-writable.ts';

const major = +process.versions.node.split('.')[0];
// `node -e`, `node -p` and stdin scripts define require and __filename as globals, so a typeof check alone
// sends the ESM build down the CJS branch there; only the CJS build has module-scoped bindings that differ from the globals.
const __dirname = path.dirname(typeof __filename !== 'undefined' && __filename !== global.__filename ? __filename : url.fileURLToPath(import.meta.url));
const dist = path.join(__dirname, '..');

const RETRY_MAX = 40;
const RETRY_DELAY = 3000;
const RETRY_ERRORS = /.*(ETARGET|ENOTEMPTY|ENOENT|ECONNRESET).*/;

interface WritableOutput extends Writable {
  output?: string;
}

function run(args: string[], options: CommandOptions, callback: CommandCallback) {
  const cwd: string = (options.cwd as string) || process.cwd();
  const opts = getopts(args, { alias: { 'dry-run': 'd' }, boolean: ['dry-run'] });
  const filteredArgs = args.filter((arg) => arg !== '--dry-run' && arg !== '-d');

  if (opts['dry-run']) {
    console.log('Dry-run: would run npm install');
    return callback();
  }

  // npm run exports npm config as npm_config_* vars; an inherited allow-scripts
  // is command-line scoped, which npm rejects for project installs.
  function installEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.npm_config_allow_scripts;
    return env;
  }

  function install(attempt: number, cb: (err?: Error | null) => void) {
    console.log(`npm install${attempt > 1 ? ` (${attempt})` : ''}`);

    const cp = spawn.crossSpawn('npm', ['install'].concat(filteredArgs), { encoding: 'utf8', cwd, env: installEnv() });
    if (cp.stdout) cp.stdout.pipe(process.stdout);
    if (cp.stderr) cp.stderr.pipe(process.stderr);

    const stderr = cp.stderr?.pipe(
      concatWritable((output) => {
        (stderr as WritableOutput).output = output.toString();
      })
    ) as WritableOutput;

    spawn.worker(cp, { encoding: 'utf8' }, (err) => {
      if (!err) return cb();

      const msg = (stderr.output || '').toString();
      if (RETRY_ERRORS.test(msg)) {
        if (attempt >= RETRY_MAX) return cb(new Error(`Failed to install ${path.basename(cwd)}`)); // out of attempts
        setTimeout(() => {
          spawn('npm', ['cache', 'clean', '-f'], { stdio: 'inherit', cwd }, (err) => {
            err ? cb(err) : install(attempt + 1, cb);
          });
        }, RETRY_DELAY);
      }
      cb(err);
    });
  }

  install(1, callback);
}

type commandFunction = (args: string[], options: CommandOptions, callback: CommandCallback) => void;

const worker = (major >= 20 ? run : bind('>=20', path.join(dist, 'cjs', 'command.js'), { callbacks: true })) as commandFunction;

export default function command(args: string[], options: CommandOptions, callback: CommandCallback): void {
  worker(args, options, callback);
}
