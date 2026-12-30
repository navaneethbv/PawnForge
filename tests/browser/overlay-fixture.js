import { readFile } from 'node:fs/promises';

// The overlay's scripts in load order. The manifest is the only list of them.
export async function overlaySource({ bridge = true } = {}) {
  const { content_scripts: scripts } = JSON.parse(await readFile('manifest.json', 'utf8'));
  const files = scripts.filter(({ world }) => bridge || world !== 'MAIN').flatMap(({ js }) => js);
  return (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n');
}

// Shows every control: the panel is a one-line bar until a board is found, and Settings starts closed.
export async function openPanel(page) {
  await page.evaluate(() => {
    const minimize = document.querySelector('#pawnforge-minimize');
    if (minimize.getAttribute('aria-expanded') === 'false') minimize.click();
    document.querySelector('#pawnforge-settings').open = true;
  });
}

export async function injectOverlay(page, { bridge = true, open = true } = {}) {
  await page.addScriptTag({ content: await overlaySource({ bridge }) });
  if (open) await openPanel(page);
}
