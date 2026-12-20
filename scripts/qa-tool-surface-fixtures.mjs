export const headers = Array.from({ length: 11 }, (_, i) => `untouched-${i + 1}`).join('\n') + '\n';

export const markers = { first: 'ERROR_FIRST_SENTINEL', middle: 'MIDDLE_SENTINEL', last: 'ERROR_LAST_SENTINEL' };

export const progress = 'progress-start\n\x1b[32mWORK 10%\x1b[0m\r\x1b[32mWORK 60%\x1b[0m\r\x1b[32mWORK 100%\x1b[0m\nprogress-after\n';

export const jobScript = `import fs from 'node:fs';
fs.writeSync(1, 'BG-START\\n');
const end = Date.now() + 8000;
const timer = setInterval(() => {
  if (fs.existsSync('release-job')) {
    clearInterval(timer); fs.writeSync(1, 'BG-END\\n'); process.exitCode = 23;
  } else if (Date.now() >= end) { clearInterval(timer); process.exitCode = 98; }
}, 25);
`;

export const edit = (path, edits, then_run) => ({ path, edits, ...(then_run && { then_run }) });
export const replace = (oldText, newText) => ({ oldText, newText });
