import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { builtInDemos, demoBase } from '../lib/demo.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const upstream = path.join(repository, 'apps', 'demo');
const core = new URL('../../packages/core/', import.meta.url);
const requireCore = createRequire(new URL('package.json', core));
const run = promisify(execFile);

async function stagePublicDemos(staging) {
  await symlink(path.join(upstream, 'node_modules'), path.join(staging, 'node_modules'), 'dir');
  for (const { slug } of builtInDemos) {
    const source = `apps/demo/slides/${slug}/index.tsx`;
    // Read only the tracked source to keep authored or untracked decks out of the demo bundle.
    const { stdout } = await run('git', ['show', `HEAD:${source}`], { cwd: repository });
    const destination = path.join(staging, 'slides', slug);
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, 'index.tsx'), stdout, { flag: 'wx' });
  }
}

async function build(output) {
  const staging = await mkdtemp(path.join(tmpdir(), 'open-slide-built-in-demos-'));
  try {
    await stagePublicDemos(staging);
    const { createViteConfig } = await import(new URL('dist/vite/index.js', core));
    const { build: viteBuild } = await import(pathToFileURL(requireCore.resolve('vite')).href);
    const config = await createViteConfig({
      userCwd: staging,
      config: {
        base: demoBase,
        agent: { enabled: false },
        build: { allowHtmlDownload: false, showSlideBrowser: false, showSlideUi: false },
      },
      mode: 'build',
    });
    const dist = path.join(staging, 'dist');
    await viteBuild({
      ...config,
      base: demoBase,
      publicDir: false,
      build: { ...config.build, outDir: dist, sourcemap: false },
    });
    const index = await readFile(path.join(dist, 'index.html'), 'utf8');
    if (!index.includes(`${demoBase}assets/`)) {
      throw new Error('The built Open Slide samples do not use the demo asset path.');
    }
    await cp(dist, output, { recursive: true, force: false, errorOnExist: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const output = process.argv[2];
if (!output || process.argv.length !== 3) {
  process.stderr.write('Usage: node cloud-player/scripts/build-demo.mjs <new-output-directory>\n');
  process.exitCode = 1;
} else {
  await build(path.resolve(output));
}
