import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

// Use Playwright's Chromium when installed. Windows users can also use a local browser.
function localChannel() {
  if (process.env.PLAYWRIGHT_CHANNEL) return process.env.PLAYWRIGHT_CHANNEL;
  if (existsSync(chromium.executablePath()) || process.platform !== 'win32') return;
  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ];
  const installed = (path: string) => roots.some((root) => root && existsSync(join(root, path)));
  if (installed('Google/Chrome/Application/chrome.exe')) return 'chrome';
  if (installed('Microsoft/Edge/Application/msedge.exe')) return 'msedge';
}

const channel = localChannel();

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'test-results',
  reporter: 'list',
  forbidOnly: Boolean(process.env.CI),
  use: { viewport: { width: 1440, height: 900 }, ...(channel && { channel }) },
});
