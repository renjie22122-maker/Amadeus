import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const result = spawnSync(
  process.execPath,
  [
    '--import',
    'tsx',
    '--test',
    '--test-concurrency=1',
    'tests/composer-lifecycle.test.ts',
    'tests/composer-height.test.ts',
    'tests/composer-layout-browser.test.ts',
    'tests/diagram-preview.test.ts',
    'tests/clipboard-browser.test.ts',
    'tests/model-control.test.ts',
    'tests/knowledge-ui-polling.test.ts',
    'tests/conversation-workbench-browser.test.ts',
    'tests/media-viewer-browser.test.ts',
    'tests/conversation-panels-browser.test.ts',
    'tests/task-board-browser.test.ts',
    'tests/workspace-refresh-browser.test.ts',
    'tests/chat-voice-browser.test.ts',
    'tests/chat-delivery-browser.test.ts',
    'tests/inline-completion-browser.test.ts',
    'tests/swarm-browser.test.ts',
    'tests/operation-console-browser.test.ts',
    'tests/terminal-reconnect-ui.test.ts',
    'tests/assistant-voice-browser.test.ts',
    'tests/side-question-browser.test.ts',
    'tests/command-actions-browser.test.ts',
    'tests/personal-dot-browser.test.ts',
    'tests/command-menu-browser.test.ts',
    'tests/read-aloud-browser.test.ts',
    'tests/file-delivery-browser.test.ts',
  ],
  {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      AMADEUS_REQUIRE_BROWSER: '1',
      AMADEUS_TEST_WORKBENCH: '1',
      AMADEUS_TEST_REFRESH: '1',
      AMADEUS_TEST_CHAT_VOICE: '1',
      AMADEUS_TEST_SPEECH_BROWSER: '1',
      AMADEUS_TEST_DOCUMENT_PDF: '1',
    },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
