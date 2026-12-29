import { defineConfig } from '@vscode/test-cli';

// Set VSCODE_TEST_EXECUTABLE to run the tests in an installed VS Code instead
// of downloading one. Either way the test instance gets its own settings and
// extensions folder under .vscode-test, separate from your own.
const executable = process.env.VSCODE_TEST_EXECUTABLE;

export default defineConfig({
  files: 'out/test/suite/**/*.test.js',
  ...(executable ? { useInstallation: { fromPath: executable } } : {}),
  launchArgs: [
    // Keep test passwords out of the real system keychain.
    '--use-inmemory-secretstorage',
    '--disable-workspace-trust',
  ],
  mocha: { ui: 'bdd', timeout: 60_000 },
});
