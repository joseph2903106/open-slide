import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const UUID = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const BASE_PATTERN = new RegExp(`^/content/${UUID}/${UUID}/$`);
const SLIDE_ID_PATTERN = /^[a-z0-9_-]+$/i;
const RELEASE_FORMAT = 'open-slide-native-v1';

const HELP = `Usage: node pack-native.mjs --base <reserved-path> [--workspace <directory>] [--out <file.zip>]

Builds a native player ZIP from an installed, trusted Open Slide workspace with exactly one deck.
Reserve a version in the cloud player before building to obtain its /content/<deck-id>/<version-id>/ base.
Dependencies must already be installed. The workspace defaults to the current directory.
The output defaults to <slide-id>.open-slide.zip in the current directory.
`;

async function loadCore(workspace) {
  const workspaceRequire = createRequire(path.join(workspace, 'package.json'));
  for (const directory of workspaceRequire.resolve.paths('@open-slide/core') ?? []) {
    const packageFile = path.join(directory, '@open-slide', 'core', 'package.json');
    try {
      const coreFile = await realpath(packageFile);
      const core = JSON.parse(await readFile(coreFile, 'utf8'));
      const viteEntrypoint = core.exports?.['./vite']?.import;
      if (typeof viteEntrypoint !== 'string') {
        throw new Error('The installed @open-slide/core does not provide its Vite build API.');
      }
      const requireCore = createRequire(coreFile);
      const { createViteConfig } = await import(
        pathToFileURL(path.resolve(path.dirname(coreFile), viteEntrypoint)).href
      );
      const { build, loadConfigFromFile } = await import(
        pathToFileURL(requireCore.resolve('vite')).href
      );
      const glob = requireCore('fast-glob');
      const { zipSync } = requireCore('fflate');
      return { build, createViteConfig, glob, loadConfigFromFile, zipSync };
    } catch (error) {
      if (error.code !== 'ENOENT' || error.path !== packageFile) throw error;
    }
  }
  throw new Error('Install the Open Slide workspace dependencies before packaging.');
}

async function loadWorkspaceConfig(loadConfigFromFile, workspace) {
  const configFile = path.join(workspace, 'open-slide.config.ts');
  try {
    await realpath(configFile);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    configFile,
    workspace,
    'silent',
    undefined,
    'runner',
  );
  return loaded?.config ?? {};
}

function requireInside(parent, child) {
  const relative = path.relative(parent, child);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('The deck and slide directory must be inside the Open Slide workspace.');
  }
}

async function findDeck(glob, workspace, slidesDir) {
  const slidesRoot = path.resolve(workspace, slidesDir);
  requireInside(workspace, slidesRoot);
  const entries = await glob('*/index.{tsx,jsx,ts,js}', {
    cwd: slidesRoot,
    absolute: true,
    onlyFiles: true,
  });
  if (entries.length !== 1) {
    throw new Error(
      `Expected a workspace containing exactly one deck entry. Found ${entries.length}.`,
    );
  }
  requireInside(workspace, await realpath(entries[0]));
  const slideId = path.basename(path.dirname(entries[0]));
  if (!SLIDE_ID_PATTERN.test(slideId)) {
    throw new Error(
      'The slide folder name may use only letters, digits, hyphens, and underscores.',
    );
  }
  return slideId;
}

function omitLibraryMetadata() {
  const modules = new Map([
    ['virtual:open-slide/folders', 'export default { folders: [], assignments: {} };'],
    [
      'virtual:open-slide/themes',
      'export const themes = []; export async function loadThemeDemo() {}',
    ],
  ]);
  return {
    name: 'cloud-player:single-deck-catalog',
    enforce: 'pre',
    resolveId(id) {
      return modules.has(id) ? `\0${id}` : undefined;
    },
    load(id) {
      if (id.startsWith('\0')) return modules.get(id.slice(1));
    },
  };
}

async function buildDeck(core, workspace, authorConfig, base, dist) {
  const viteConfig = await core.createViteConfig({
    userCwd: workspace,
    config: {
      base,
      slidesDir: authorConfig.slidesDir,
      assetsDir: authorConfig.assetsDir,
      themesDir: authorConfig.themesDir,
      locale: authorConfig.locale,
      agent: { enabled: false },
      build: { allowHtmlDownload: false, showSlideBrowser: false, showSlideUi: false },
    },
    mode: 'build',
  });
  await core.build({
    ...viteConfig,
    base,
    publicDir: false,
    plugins: [omitLibraryMetadata(), ...(viteConfig.plugins ?? [])],
    build: { ...viteConfig.build, outDir: dist, sourcemap: false },
  });
}

async function writePackage(zipSync, dist, base, slideId, output) {
  const html = await readFile(path.join(dist, 'index.html'), 'utf8');
  if (!html.includes(`${base}assets/`)) {
    throw new Error('The native build did not use its reserved content path.');
  }
  const files = await readdir(dist, { recursive: true, withFileTypes: true });
  const archive = Object.create(null);
  for (const file of files) {
    if (!file.isFile()) continue;
    const absolute = path.join(file.parentPath, file.name);
    archive[path.relative(dist, absolute).split(path.sep).join('/')] = await readFile(absolute);
  }
  archive['open-slide-player.json'] = Buffer.from(
    JSON.stringify({ format: RELEASE_FORMAT, base, entry: `s/${slideId}/embed` }),
  );
  await writeFile(output, zipSync(archive), { flag: 'wx', mode: 0o600 });
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      workspace: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!BASE_PATTERN.test(values.base ?? '')) {
    throw new Error('Provide the reserved --base /content/<deck UUID>/<version UUID>/ path.');
  }
  const workspace = await realpath(values.workspace ?? process.cwd());
  const core = await loadCore(workspace);
  const authorConfig = await loadWorkspaceConfig(core.loadConfigFromFile, workspace);
  const slideId = await findDeck(core.glob, workspace, authorConfig.slidesDir ?? 'slides');
  const output = path.resolve(values.out ?? `${slideId}.open-slide.zip`);
  if (path.extname(output).toLowerCase() !== '.zip')
    throw new Error('The output file must end in .zip.');

  const buildDir = await mkdtemp(path.join(tmpdir(), 'open-slide-native-'));
  try {
    await buildDeck(core, workspace, authorConfig, values.base, buildDir);
    await writePackage(core.zipSync, buildDir, values.base, slideId, output);
    process.stdout.write(`Native package saved to ${output}\n`);
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`Could not package the deck. ${error.message}\n`);
  process.exitCode = 1;
});
