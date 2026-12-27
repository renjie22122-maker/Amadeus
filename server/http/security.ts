import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Runtime } from '../core/runtime.js';
import type { ApprovalGrant } from '../services/approval-grants.js';

const defender = z.object({
  AntivirusEnabled: z.boolean(),
  RealTimeProtectionEnabled: z.boolean(),
  AntivirusSignatureAge: z.number().int().nonnegative().nullable(),
  DefenderSignaturesOutOfDate: z.boolean().nullable(),
});
export async function readProtection() {
  if (process.platform !== 'win32') return { status: 'unsupported' as const };
  const root = process.env.SystemRoot || 'C:\\Windows';
  try {
    // Load only Windows' built-in module. No project files, caller arguments, scans or changes.
    const { stdout } = await promisify(execFile)(
      join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference='Stop'; Import-Module -Name (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\Modules\\Defender\\Defender.psd1'); Defender\\Get-MpComputerStatus | Select-Object AntivirusEnabled,RealTimeProtectionEnabled,AntivirusSignatureAge,DefenderSignaturesOutOfDate | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, timeout: 8000, maxBuffer: 16 * 1024, cwd: root },
    );
    return { status: 'available' as const, ...defender.parse(JSON.parse(stdout)) };
  } catch {
    return { status: 'unavailable' as const };
  }
}

export function securityRoutes(app: FastifyInstance, runtime: Runtime, read = readProtection) {
  let cached: ReturnType<typeof read> | undefined;
  let expires = 0;
  app.get('/api/security/protection', async () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 60_000;
      cached = read();
    }
    return { checkedAt: expires - 60_000, ...(await cached) };
  });
  app.get('/api/security/overview', async () => {
    const { store, config } = runtime;
    const settings = config.get();
    const now = Date.now();
    const devices = store
      .list<{ revokedAt?: number; scopes?: string[] }>('paired-device')
      .filter((d) => !d.revokedAt);
    const enabled = settings.mcp.filter((m) => m.enabled && !m.builtin);
    const chats = store.conversations().filter((c) => !c.archived && !c.parentId);
    const grants = store
      .list<ApprovalGrant>('approval-grant')
      .filter((g) => !g.revoked && g.remaining > 0 && g.expiresAt > now);
    const channels = store
      .list<{ enabled?: boolean; remoteApprovals?: boolean }>('chat-connection')
      .filter((ch) => ch.enabled);
    return {
      checkedAt: now,
      backend: settings.commandBackend,
      network:
        settings.commandBackend === 'approval-host'
          ? 'host'
          : settings.commandBackend === 'native-windows'
            ? settings.nativeNetwork || 'unknown'
            : 'deny',
      liveApprovals: store.pendingInputs().filter((i) => i.kind === 'approval').length,
      trusted: chats.filter((c) => c.permission === 'trusted').length,
      auto: chats.filter((c) => c.permission === 'auto').length,
      commandHooks: (settings.hooks || []).filter((h) => h.enabled && h.action === 'command')
        .length,
      devices: devices.length,
      control: devices.filter((d) => d.scopes?.includes('control')).length,
      remoteApprovals: channels.filter((ch) => ch.remoteApprovals).length,
      channels: channels.length,
      external: enabled.length,
      http: enabled.filter((s) => s.transport === 'http').length,
      native: process.platform === 'win32' && !!settings.desktopAssistant?.enabled,
      legacyDesktop: settings.mcp.some((m) => m.enabled && m.builtin === 'computer'),
      grantCount: grants.length,
      grants: grants
        .sort((a, b) => a.expiresAt - b.expiresAt)
        .slice(0, 100)
        .map(({ id, conversationId, remaining, expiresAt }) => ({
          id,
          conversationId,
          remaining,
          expiresAt,
        })),
    };
  });
}
