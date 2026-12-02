import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const application = new URL('../', import.meta.url);
const output = new URL('../../.amplify-hosting/', import.meta.url);
const compute = new URL('compute/default/', output);
const configSecretId = process.env.OPEN_SLIDE_CONFIG_SECRET_ID?.trim() ?? '';
const artifactFiles = ['server.mjs', 'lib', 'public', 'package.json', 'node_modules'];
const { name, version } = JSON.parse(await readFile(new URL('package.json', application), 'utf8'));
const manifest = {
  version: 1,
  framework: { name, version },
  routes: [{ path: '/*', target: { kind: 'Compute', src: 'default' } }],
  computeResources: [{ name: 'default', runtime: 'nodejs22.x', entrypoint: 'server.js' }],
};

await rm(output, { recursive: true, force: true });
await mkdir(compute, { recursive: true });
await mkdir(new URL('static/', output));

for (const file of artifactFiles) {
  await cp(new URL(file, application), new URL(file, compute), {
    recursive: true,
    verbatimSymlinks: true,
  });
}

await writeFile(new URL('amplify-config.json', compute), JSON.stringify({ configSecretId }));
await writeFile(new URL('server.js', compute), "import './server.mjs';\n");
await writeFile(new URL('deploy-manifest.json', output), `${JSON.stringify(manifest, null, 2)}\n`);
