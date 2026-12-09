import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

// Keep this limit in line with the WeChat layout accepted by the article page.
const maxLayoutBytes = 12 * 1024 * 1024;
const layout = 'final.wx.html';

function inspect() {
  if (process.argv.length !== 2) return { status: 'unexpected_arguments' };
  const named = lstatSync(layout);
  if (!named.isFile()) return { status: 'not_a_regular_file' };
  const fd = openSync(layout, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.dev !== named.dev || file.ino !== named.ino) return { status: 'not_a_regular_file' };
    if (!file.size) return { status: 'empty_layout' };
    if (file.size > maxLayoutBytes) return { status: 'layout_too_large' };
    const bytes = Buffer.alloc(file.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== file.size) return { status: 'layout_changed' };
    const html = bytes.toString('utf8', 0, length);
    const tags = { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0, img: 0, table: 0 };
    // These are lightweight structure counts, not HTML validation or a render.
    for (const match of html.matchAll(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(h[1-6]|img|table)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
      if (match[2]) tags[match[2].toLowerCase() as keyof typeof tags]++;
    }
    let inlineImageRefs = 0;
    const inlineImage = /\bdata:image\//gi;
    while (inlineImage.test(html)) inlineImageRefs++;
    return { status: 'ok', bytes: length, tags, inlineImageRefs };
  } finally {
    closeSync(fd);
  }
}

// The subprocess output goes straight into the agent transcript: never emit HTML,
// attribute values, filenames, or filesystem exception messages on any path.
try {
  const result = inspect();
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status !== 'ok') process.exitCode = 1;
} catch {
  process.stdout.write('{"status":"layout_unavailable"}\n');
  process.exitCode = 1;
}
