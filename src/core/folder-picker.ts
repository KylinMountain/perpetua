import { execFile } from 'node:child_process';

/** Shows the system "choose folder" dialog on this Mac and returns the chosen absolute path, or null when
 * the Owner cancels. Other platforms have no picker; their pages fall back to typing a path. */
export function pickFolder(prompt: string, timeoutMs = 5 * 60_000): Promise<string | null> {
  if (process.platform !== 'darwin') return Promise.reject(new Error('folder_picker_unavailable'));
  const script = ['on run argv', 'activate', 'return POSIX path of (choose folder with prompt (item 1 of argv))', 'end run'];
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', [...script.flatMap(line => ['-e', line]), prompt], { timeout: timeoutMs, encoding: 'utf8' },
      (error, stdout, stderr) => {
        // -128 is AppleScript's "user cancelled".
        if (error) return /-128/.test(String(stderr)) ? resolve(null) : reject(new Error('folder_picker_failed'));
        const path = stdout.trim().replace(/(.)\/+$/, '$1');
        resolve(path.startsWith('/') ? path : null);
      });
  });
}
