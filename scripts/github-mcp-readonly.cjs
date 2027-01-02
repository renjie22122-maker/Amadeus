// Installed beside the official, pinned Windows x64 GitHub MCP binary. Never print
// credentials, accept MCP command-line overrides or inherit repository configuration.
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join, parse } = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const digest = '45b2c613d9dc1fc333973b7e89808c983d892e344891b50b205a34de4965d5bf';
const tools = [
  'issue_read',
  'list_issues',
  'search_issues',
  'pull_request_read',
  'list_pull_requests',
  'search_pull_requests',
  'actions_get',
  'actions_list',
  'get_job_logs',
  'get_commit',
  'list_commits',
  'search_commits',
  'get_file_contents',
  'get_file_blame',
  'get_repository_tree',
  'list_branches',
  'list_tags',
  'list_releases',
  'get_latest_release',
  'get_release_by_tag',
  'search_code',
  'search_repositories',
];
function settings() {
  return {
    id: 'github',
    name: 'GitHub MCP · 只读',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [__filename],
    cwd: __dirname,
    capability: 'general',
    startupTimeoutSeconds: 30,
    toolTimeoutSeconds: 60,
    allowedTools: tools,
    manualApprovalTools: tools,
  };
}
function start() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.argv.length !== 2)
    throw Error('Unsupported launcher');
  const binary = join(__dirname, 'github-mcp-server.exe');
  if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== digest)
    throw Error('Unexpected GitHub MCP binary');
  const cli = join(parse(process.env.SystemRoot).root, 'Program Files', 'GitHub CLI', 'gh.exe');
  const env = {};
  for (const k of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'])
    if (process.env[k]) env[k] = process.env[k];
  const token = execFileSync(cli, ['auth', 'token', '--hostname', 'github.com'], {
    cwd: __dirname,
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 8192,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  }).trim();
  if (!token || /\s/.test(token)) throw Error('GitHub CLI login unavailable');
  const child = spawn(binary, ['stdio', '--read-only', '--tools', tools.join(',')], {
    cwd: __dirname,
    windowsHide: true,
    env: { ...env, GITHUB_PERSONAL_ACCESS_TOKEN: token },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  // The MCP client owns the pipes. Loss of its stdin must end the token-bearing child.
  const stop = () => {
    if (child.exitCode === null && !child.killed) child.kill();
  };
  for (const event of ['SIGINT', 'SIGTERM', 'exit']) process.once(event, stop);
  child.once('error', () => {
    process.exitCode = 1;
    process.stdin.destroy();
  });
  child.once('close', (code) => {
    process.exitCode = code ?? 1;
    process.stdin.destroy();
  });
  child.stdin.on('error', stop);
  process.stdin.once('close', stop);
  process.stdout.once('error', stop);
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
}
if (require.main === module) {
  if (process.argv.length === 3 && process.argv[2] === '--settings')
    console.log(JSON.stringify(settings()));
  else
    try {
      start();
    } catch {
      console.error(
        'Could not start pinned read-only GitHub MCP. Verify the installation and gh auth status.',
      );
      process.exitCode = 1;
    }
}
module.exports = { settings, digest };
