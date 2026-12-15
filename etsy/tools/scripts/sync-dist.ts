import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const packagesDir = path.join(distDir, 'packages');

const pkgJsonPath = path.join(rootDir, 'package.json');
const pkgVersion = fs.existsSync(pkgJsonPath)
  ? (JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version?: string }).version ?? '1.1.0'
  : '1.1.0';

function copyRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });
}

function moveMatchingZips(targetBrowser: 'chrome' | 'firefox'): void {
  fs.mkdirSync(packagesDir, { recursive: true });
  const entries = fs.existsSync(distDir) ? fs.readdirSync(distDir) : [];
  for (const entry of entries) {
    if (entry.endsWith('.zip') && entry.toLowerCase().includes(targetBrowser)) {
      const srcZip = path.join(distDir, entry);
      const destZip = path.join(
        packagesDir,
        `etsy-ads-collector-${targetBrowser}-v${pkgVersion}.zip`
      );
      fs.copyFileSync(srcZip, destZip);
      fs.rmSync(srcZip, { force: true });
      console.log(`[sync-dist] Packaged ${destZip}`);
    }
  }
}

const mode = process.argv[2] ?? '';

if (mode === 'chrome' || mode === 'zip-chrome') {
  const candidates = ['chrome-mv3', 'chrome-mv2'];
  for (const dir of candidates) {
    const candidatePath = path.join(distDir, dir);
    if (fs.existsSync(candidatePath)) {
      copyRecursive(candidatePath, path.join(distDir, 'chrome'));
      console.log(`[sync-dist] Synced ${dir} -> dist/chrome`);
      break;
    }
  }
  if (mode === 'zip-chrome') {
    moveMatchingZips('chrome');
  }
}

if (mode === 'firefox' || mode === 'zip-firefox') {
  const candidates = ['firefox-mv2', 'firefox-mv3'];
  for (const dir of candidates) {
    const candidatePath = path.join(distDir, dir);
    if (fs.existsSync(candidatePath)) {
      copyRecursive(candidatePath, path.join(distDir, 'firefox'));
      console.log(`[sync-dist] Synced ${dir} -> dist/firefox`);
      break;
    }
  }
  if (mode === 'zip-firefox') {
    moveMatchingZips('firefox');
  }
}
