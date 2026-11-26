import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tar = require('tar');

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(desktopDir, '..');
const resources = path.join(desktopDir, 'resources');
const puppeteerCache = process.env.PUPPETEER_CACHE_DIR
  ? path.resolve(process.env.PUPPETEER_CACHE_DIR)
  : path.join(root, 'backend', '.cache', 'puppeteer');
const backendFiles = [
  'auth.js', 'betting.js', 'cashout.js', 'control-plane-client.js', 'desktop-capability.js', 'phone-preferences.js',
  'server.js', 'stream-preferences.js', 'package.json', 'package-lock.json'
];
const planFiles = ['catalog.js', 'errors.js', 'router.js'];

async function copyRequired(source, destination) {
  await stat(source);
  await cp(source, destination, { recursive: true, dereference: true });
}

await rm(resources, { recursive: true, force: true });
await mkdir(path.join(resources, 'backend', 'plans'), { recursive: true });
await Promise.all(backendFiles.map(file => copyRequired(path.join(root, 'backend', file), path.join(resources, 'backend', file))));
await Promise.all(planFiles.map(file => copyRequired(path.join(root, 'backend', 'plans', file), path.join(resources, 'backend', 'plans', file))));
await copyRequired(path.join(root, 'backend', 'node_modules'), path.join(resources, 'backend', 'node_modules'));
await copyRequired(path.join(root, 'frontend', 'dist'), path.join(resources, 'frontend'));
const browserArchive = path.join(resources, 'backend', 'puppeteer-browser.tgz');
await tar.c({ gzip: true, cwd: puppeteerCache, file: browserArchive }, ['.']);
const digest = createHash('sha256');
for await (const chunk of createReadStream(browserArchive)) digest.update(chunk);
await writeFile(`${browserArchive}.sha256`, digest.digest('hex'));
