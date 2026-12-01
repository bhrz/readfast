// Settings for `web-ext` (lint, run, build, sign). Only runtime files go in the package.
export default {
  ignoreFiles: [
    'tests',
    'store',
    'README.md',
    'package.json',
    'package-lock.json',
    'web-ext-config.mjs',
    'node_modules',
    'web-ext-artifacts',
  ],
  build: { filename: 'fastread-{version}.zip' },
};
