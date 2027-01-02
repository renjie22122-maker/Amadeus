import { isQuarantinedMcp } from '../../shared/lab-policy.js';
import { defaultDockerLimits } from '../../shared/execution.js';
import { validDockerSettings } from './sandbox-policy.js';
import { migrateLegacyVoice } from '../../shared/media-capabilities.js';
import { localQwen4, qwen4Efforts } from '../../shared/model-metadata.js';
import { randomUUID } from 'node:crypto';
import { validMcpUrl, validMcpHeader } from '../../shared/mcp.js';
import {
  protectSettings,
  restoreSettings,
  windowsSecrets,
  type SecretCodec,
} from './credential-storage.js';
import { mediaProtocols } from '../../shared/media.js';
import { writePrivate } from './private-file.js';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Profile, Settings } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
const reasoning = z.enum(['auto', 'none', 'low', 'medium', 'high', 'max']);
const price = z.number().nonnegative().nullable();
export const profileSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(80),
    transport: z.enum(['openai-chat', 'anthropic', 'openai-responses', 'gemini']),
    baseUrl: z.url(),
    apiKey: z.string().default(''),
    model: z.string().min(1),
    reasoning: reasoning.default('auto'),
    reasoningFormat: z
      .enum(['none', 'openai', 'deepseek', 'anthropic', 'gemini', 'qwen4'])
      .default('none'),
    efforts: z.array(reasoning).default(['auto']),
    contextWindow: z.number().int().min(4096).max(10_000_000).default(65536),
    outputStrategy: z.enum(['adaptive', 'maximum', 'custom']).default('adaptive'),
    outputLimit: z.number().int().min(1).max(10_000_000).optional(),
    maxOutputTokens: z.number().int().min(256).max(1_000_000).default(8192),
    timeoutMs: z.number().int().min(1000).max(1800000).default(120000),
    vision: z.boolean().default(false),
    prices: z
      .object({ input: price, output: price, cached: price })
      .default({ input: null, output: null, cached: null }),
  })
  .refine(
    (p) =>
      p.reasoningFormat !== 'qwen4' ||
      (p.transport === 'openai-chat' && qwen4Efforts.includes(p.reasoning)),
    'Qwen4 requires Chat Completions and a supported reasoning level.',
  )
  .transform((p) => (p.reasoningFormat === 'qwen4' ? { ...p, efforts: [...qwen4Efforts] } : p));
const budgetFields = z
  .object({
    maxRequests: z.number().int().nonnegative().optional(),
    maxTokens: z.number().int().nonnegative().optional(),
    maxUsd: z.number().nonnegative().optional(),
    maxSeconds: z.number().int().min(0).max(2147483).optional(),
  })
  .optional();
const schema = z.object({
  desktopAssistant: z
    .object({
      onDemand: z.boolean().optional(),
      enabled: z.boolean(),
      speed: z.enum(['careful', 'balanced', 'quick']).default('balanced'),
      instructions: z.string().trim().max(1000).default(''),
    })
    .strict()
    .optional(),
  specialists: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1).max(80),
        instructions: z.string().max(6000),
        skillIds: z.array(z.string()).max(100),
        allowedTools: z.array(z.string().min(1).max(100)).min(1).max(200),
      }),
    )
    .max(30)
    .default([]),
  actionRules: z
    .array(
      z.object({
        id: z.string().min(1),
        enabled: z.boolean(),
        tool: z.string().min(1).max(100),
        decision: z.enum(['deny', 'ask']),
        projectId: z.string().optional(),
        pathGlob: z.string().max(300).optional(),
        commandEquals: z.string().max(20000).optional(),
        backend: z.enum(['approval-host', 'docker', 'native-windows', 'mxc']).optional(),
        reason: z.string().min(1).max(1000),
      }),
    )
    .max(100)
    .default([]),
  hooks: z
    .array(
      z
        .object({
          id: z.string(),
          enabled: z.boolean(),
          stage: z.enum([
            'beforeTool',
            'afterTool',
            'beforeCommand',
            'afterCommand',
            'beforeCompaction',
            'afterCompaction',
            'beforeTaskComplete',
            'afterTaskComplete',
            'beforeMemoryWrite',
            'afterMemoryWrite',
          ]),
          tool: z.string().min(1).max(100),
          action: z.enum(['deny', 'notify', 'command']),
          command: z.string().min(1).max(8000).optional(),
          timeoutSeconds: z.number().int().min(1).max(300).optional(),
          message: z.string().min(1).max(2000),
          projectId: z.string().optional(),
        })
        .refine(
          (h) => h.action !== 'deny' || h.stage.startsWith('before'),
          'Deny hooks must run before the tool.',
        )
        .refine(
          (h) =>
            h.action !== 'command' ||
            (!!h.command &&
              ['beforeTool', 'afterTool', 'beforeCommand', 'afterCommand'].includes(h.stage)),
          'Command hooks require a command and a tool/command lifecycle stage.',
        ),
    )
    .max(64)
    .default([]),

  agentName: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\u0000-\u001f\u007f]+$/)
    .default('Amadeus'),
  autoReview: z
    .object({
      profileId: z.string().default(''),
      timeoutMs: z.number().int().min(5000).max(120000).default(30000),
    })
    .default({ profileId: '', timeoutMs: 30000 }),
  media: z
    .object({
      connections: z
        .array(
          z.object({
            id: z.string().min(1),
            name: z.string().min(1).max(100),
            protocol: z.enum(mediaProtocols.map((p) => p.id) as [any, ...any[]]),
            kind: z.enum(['image', 'video', 'music', 'speech', 'transcription', 'model3d']),
            baseUrl: z.url(),
            apiKey: z.string().default(''),
            model: z.string().min(1),
            enabled: z.boolean().default(false),
            defaults: z.record(z.string(), z.unknown()).default({}),
            estimatedUsd: z.number().nonnegative().nullable().default(null),
            billing: z
              .object({
                amountPath: z
                  .string()
                  .regex(/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/)
                  .max(200)
                  .optional(),
                unitsPath: z
                  .string()
                  .regex(/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/)
                  .max(200)
                  .optional(),
                usdPerUnit: z.number().nonnegative().optional(),
              })
              .optional(),
            capabilities: z
              .object({
                execution: z
                  .object({
                    target: z.string().max(4000),
                    maxConcurrent: z.number().int().min(1).max(8),
                  })
                  .optional(),
                transcriptionPreview: z
                  .object({
                    protocol: z.literal('audio-snapshot-v1'),
                    target: z.string().max(4000),
                  })
                  .optional(),
                readAloud: z
                  .object({ protocol: z.literal('wav-ndjson-v1'), target: z.string().max(4000) })
                  .optional(),
                references: z
                  .object({
                    target: z.string().max(4000),
                    maxPerField: z.number().int().min(1).max(64).optional(),
                    maxTotal: z.number().int().min(1).max(64).optional(),
                    arrayFields: z
                      .array(z.string().regex(/^[a-zA-Z][\w]*$/))
                      .max(64)
                      .optional(),
                  })
                  .optional(),
              })
              .optional(),
          }),
        )
        .default([]),
      transcriptionId: z.string().default(''),
      autoApproveMaxUsd: z.number().nonnegative().nullable().default(null),
    })
    .default({ connections: [], transcriptionId: '', autoApproveMaxUsd: null }),

  web: z
    .object({
      enabled: z.boolean().default(true),
      searchProfileId: z.string().default(''),
      searchBaseUrl: z.url().default('https://api.deepseek.com/anthropic/v1'),
      searchModel: z.string().default(''),
      timeoutMs: z.number().int().min(1000).max(120000).default(60000),
    })
    .default({
      enabled: true,
      searchProfileId: '',
      searchBaseUrl: 'https://api.deepseek.com/anthropic/v1',
      searchModel: '',
      timeoutMs: 60000,
    }),

  profiles: z.array(profileSchema),
  defaultProfileId: z.string(),
  maxParallelRuns: z.number().int().min(0).max(12).default(3),
  maxEndpointRequests: z.number().int().min(0).max(1000).optional(),
  taskBudget: budgetFields,
  goalBudget: budgetFields,
  maxAgentDepth: z.number().int().min(0).max(5).default(2),
  maxChildren: z.number().int().min(0).max(32).default(0),
  compactionRatio: z.number().min(0.3).max(0.9).default(0.75),
  dockerImage: z.string().default('node:24-bookworm-slim'),
  memberWorkspace: z.enum(['copy', 'git']).default('copy'),
  dockerWorkspace: z.enum(['project', 'snapshot']).default('project'),
  labWorkspacePolicy: z
    .enum(['disabled', 'inspect', 'manage', 'confirm-all'])
    .default('confirm-all'),
  hostCommandPolicy: z.enum(['configured', 'manual', 'deny']).default('configured'),
  dockerLimits: z
    .object({
      memoryMiB: z.number().int().min(256).max(8192),
      pids: z.number().int().min(32).max(512),
      cpus: z.number().int().min(1).max(8),
    })
    .strict()
    .default(defaultDockerLimits),
  commandBackend: z
    .enum(['approval-host', 'docker', 'native-windows', 'mxc'])
    .default(process.platform === 'win32' ? 'native-windows' : 'docker'),
  dockerUser: z
    .string()
    .regex(/^\d+(?::\d+)?$/)
    .default('1000:1000'),
  collaborativeInterpretation: z.boolean().default(false),
  modelRecovery: z.enum(['standard', 'long', 'always']).default('long'),
  projectDiagnostics: z.boolean().default(false),
  recoveryPlugin: z
    .object({
      mode: z.enum(['off', 'unattended', 'all']).default('off'),
      retryMax: z.number().int().min(0).max(36).default(8),
      continueMax: z.number().int().min(0).max(5).default(2),
      windowMinutes: z.number().int().min(1).max(4320).default(90),
      resumeOnRestart: z.boolean().default(false),
      resumePlans: z.boolean().optional(),
    })
    .optional(),
  approveFileWrites: z.boolean().default(false),
  nativePython: z.string().default(''),
  nativeNetwork: z.enum(['deny', 'host']).default('deny'),
  retrieval: z
    .object({
      graph: z.boolean().default(true),
      vectors: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().default(''),
          apiKey: z.string().default(''),
          authorizedTarget: z.string().optional(),
          backend: z.enum(['faiss', 'milvus', 'qdrant']),
          index: z.enum(['flat', 'hnsw', 'ivf-flat', 'ivf-pq']),
        })
        .optional(),
      rerank: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().default(''),
          apiKey: z.string().default(''),
          authorizedTarget: z.string().optional(),
          model: z.string().min(1),
          candidates: z.number().int().min(1).max(60).default(40),
          minScore: z.number().finite().optional(),
        })
        .optional(),
      lightRag: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().default(''),
          apiKey: z.string().default(''),
          authorizedTarget: z.string().optional(),
          scope: z.string().min(1),
          embeddingModel: z.string().optional(),
          mode: z.enum(['local', 'global', 'hybrid', 'mix']).default('mix'),
        })
        .optional(),
    })
    .optional(),
  embedding: z
    .object({
      baseUrl: z.string(),
      apiKey: z.string(),
      model: z.string(),
      backend: z.enum(['remote', 'local']).optional(),
    })
    .default({ baseUrl: '', apiKey: '', model: '' }),
  mcp: z
    .array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          command: z.string(),
          transport: z.enum(['stdio', 'http']).optional(),
          oauth: z
            .object({
              enabled: z.boolean(),
              clientId: z.string().min(1).optional(),
              clientSecretEnv: z
                .string()
                .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
                .optional(),
              issuer: z.string().url().optional(),
              scopes: z.array(z.string().min(1)).max(100).optional(),
            })
            .optional(),
          cwd: z.string().refine(isAbsolute, 'MCP working directory must be absolute.').optional(),
          startupTimeoutSeconds: z.number().int().min(1).max(120).optional(),
          toolTimeoutSeconds: z.number().int().min(1).max(600).optional(),
          headersFromHost: z
            .record(
              z.string().refine(validMcpHeader, 'Reserved or invalid MCP header.'),
              z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            )
            .optional(),
          url: z.string().optional(),
          bearerTokenEnv: z
            .string()
            .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
            .optional(),
          envFromHost: z
            .record(
              z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
              z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            )
            .optional(),
          allowedTools: z.array(z.string().min(1)).max(1000).optional(),
          manualApprovalTools: z
            .array(
              z
                .string()
                .trim()
                .min(1)
                .max(1024)
                .regex(/^[^\r\n\0]+$/),
            )
            .max(1000)
            .optional(),
          capability: z.enum(['general', 'browser', 'computer']).optional(),
          builtin: z.enum(['browser', 'computer']).optional(),
          browser: z
            .object({
              allowedHosts: z.array(z.string().regex(/^[a-zA-Z0-9.-]+$/)).max(100),
              persistSession: z.boolean(),
            })
            .optional(),
          args: z.array(z.string()),
          enabled: z.boolean(),
          /** Restricted to explicit local /lab turns (security research). */
          labOnly: z.boolean().optional(),
        })
        .refine((s) => s.transport !== 'http' || (!s.builtin && !!s.url && validMcpUrl(s.url)), {
          message:
            'HTTP MCP requires HTTPS (or loopback HTTP), without URL credentials, query or fragment; bundled adapters use stdio.',
        })
        .refine(
          (s) =>
            !s.oauth?.enabled ||
            (s.transport === 'http' &&
              !s.bearerTokenEnv &&
              !Object.keys(s.headersFromHost || {}).some(
                (k) => k.toLowerCase() === 'authorization',
              ) &&
              (!s.oauth.clientId || !!s.oauth.issuer) &&
              (!s.oauth.clientSecretEnv || !!s.oauth.clientId)),
          {
            message:
              'OAuth needs HTTP, exclusive Authorization, and an issuer for pre-registered clients.',
          },
        ),
    )
    .transform((servers) => {
      // An old settings export can contain the same server twice. Quarantine
      // every alias with the same id so a lookup never chooses an unsafe copy.
      const restricted = new Set(servers.filter(isQuarantinedMcp).map((s) => s.id));
      return servers.map((s) =>
        restricted.has(s.id) ? { ...s, enabled: false, labOnly: true } : s,
      );
    })
    .refine((servers) => {
      const protectedIds = new Set(
        servers.filter((s) => s.manualApprovalTools?.length).map((s) => s.id),
      );
      return servers.filter((s) => protectedIds.has(s.id)).length === protectedIds.size;
    }, 'An MCP connection with manual approvals needs a unique server ID.')
    .default([]),
});
export class Configuration {
  private readonly epoch = randomUUID();
  get editVersion() {
    return this.epoch + '-' + this.generation;
  }
  private value: Settings;
  private generation = 0;
  get revision() {
    return this.generation;
  }
  constructor(
    private path: string,
    private options: { persistSecrets?: boolean; secretCodec?: SecretCodec } = {},
  ) {
    this.value = existsSync(path)
      ? schema.parse({
          commandBackend: 'approval-host',
          ...restoreSettings(JSON.parse(readFileSync(path, 'utf8')), this.codec()),
        })
      : schema.parse({ profiles: [], defaultProfileId: '' });
    for (const c of this.value.media?.connections || []) migrateLegacyVoice(c);
    // The original local presets exposed no reasoning control. Preserve their
    // inexpensive default and leave explicitly configured profiles alone.
    for (const p of this.value.profiles) {
      if (
        p.reasoningFormat === 'none' &&
        p.reasoning === 'auto' &&
        p.efforts.length === 1 &&
        p.efforts[0] === 'auto' &&
        localQwen4(p) &&
        p.id === 'local-' + p.model.toLowerCase()
      ) {
        p.reasoningFormat = 'qwen4';
        p.efforts = [...qwen4Efforts];
        p.reasoning = 'none';
      }
    }
    // Upgrade only the former default brand; retain user-selected identities.
    if (this.value.agentName === 'AgentDemo') this.value.agentName = 'Amadeus';
  }
  private codec() {
    return this.options.secretCodec || (process.platform === 'win32' ? windowsSecrets : undefined);
  }
  get(): Settings {
    return structuredClone(this.value);
  }
  profile(key?: string): Profile {
    const p = this.value.profiles.find((p) => p.id === (key || this.value.defaultProfileId));
    assert(
      p,
      'MODEL_NOT_CONFIGURED',
      'Add a model connection in Settings before starting a task.',
      409,
    );
    return structuredClone(p);
  }
  public() {
    return {
      ...this.get(),
      editVersion: this.editVersion,
      desktopAvailable: process.platform === 'win32',
      media: {
        ...this.value.media,
        connections: (this.value.media?.connections || []).map(({ apiKey, ...p }) => ({
          ...p,
          hasKey: !!apiKey,
        })),
      },
      profiles: this.value.profiles.map(({ apiKey, ...rest }) => ({ ...rest, hasKey: !!apiKey })),
      retrieval: this.value.retrieval && {
        ...this.value.retrieval,
        ...Object.fromEntries(
          ['vectors', 'rerank', 'lightRag'].map((k) => {
            const c = (this.value.retrieval as any)[k];
            return [k, c && { ...c, apiKey: undefined, hasKey: !!c.apiKey }];
          }),
        ),
      },
      embedding: {
        ...this.value.embedding,
        apiKey: undefined,
        hasKey: !!this.value.embedding.apiKey,
      },
    };
  }
  save(input: unknown) {
    const raw = input as any;
    // Older editors don't know the safety controls. Missing fields must not
    // silently relax a host restriction or re-enable a writable project mount.
    for (const key of [
      'memberWorkspace',
      'projectDiagnostics',
      'labWorkspacePolicy',
      'hostCommandPolicy',
      'dockerWorkspace',
      'dockerLimits',
      'goalBudget',
    ] as const)
      if (raw && typeof raw === 'object' && raw[key] === undefined) raw[key] = this.value[key];
    for (const k of ['vectors', 'rerank', 'lightRag']) {
      const c = raw.retrieval?.[k],
        old = (this.value.retrieval as any)?.[k];
      if (c && c.apiKey === undefined)
        c.apiKey = old?.baseUrl === c.baseUrl ? old.apiKey || '' : '';
    }
    // Older settings editors omit new per-server restrictions. Clearing the list is explicit.
    if (Array.isArray(raw.mcp))
      for (const server of raw.mcp) {
        if (!server || typeof server !== 'object') continue;
        // A full PUT from a legacy client must not convert a lab connection
        // into an ordinary one. Disabling/removing the entry remains possible.
        const old = this.value.mcp.find((s) => s.id === server.id);
        if (old && isQuarantinedMcp(old)) server.labOnly = true;
        if (server.manualApprovalTools !== undefined) continue;
        if (old?.manualApprovalTools?.length)
          server.manualApprovalTools = [...old.manualApprovalTools];
      }
    for (const p of raw.profiles || [])
      if (p.apiKey === undefined) {
        const old = this.value.profiles.find((x) => x.id === p.id);
        p.apiKey =
          old && new URL(old.baseUrl).origin === new URL(p.baseUrl).origin ? old.apiKey : '';
      }
    if (raw.embedding && raw.embedding.apiKey === undefined)
      raw.embedding.apiKey =
        raw.embedding.baseUrl === this.value.embedding.baseUrl ? this.value.embedding.apiKey : '';
    for (const p of raw.media?.connections || [])
      if (p.apiKey === undefined) {
        const old = this.value.media?.connections.find((x) => x.id === p.id);
        p.apiKey =
          old &&
          old.protocol === p.protocol &&
          new URL(old.baseUrl).origin === new URL(p.baseUrl).origin
            ? old.apiKey
            : '';
      }
    const next = schema.parse(raw);
    if (next.commandBackend === 'docker')
      assert(
        validDockerSettings(next.dockerImage, next.dockerUser),
        'DOCKER_POLICY',
        'Choose a local image reference and a non-root numeric user and group.',
      );
    assert(
      new Set(next.media.connections.map((p) => p.id)).size === next.media.connections.length,
      'DUPLICATE_MEDIA',
      'Media connection IDs must be unique.',
    );
    for (const p of next.media.connections) {
      const u = new URL(p.baseUrl);
      assert(
        (u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname))) &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash,
        'MEDIA_ENDPOINT',
        'Media services require HTTPS or literal loopback HTTP, without credentials, query or fragment.',
      );
      const preset = mediaProtocols.find((x) => x.id === p.protocol)!;
      assert(
        ['fal', 'replicate'].includes(p.protocol) || preset.kind === p.kind,
        'MEDIA_KIND',
        'Protocol does not support this media type.',
      );
    }
    assert(
      next.commandBackend !== 'native-windows' ||
        !next.nativePython ||
        (isAbsolute(next.nativePython || '') && existsSync(next.nativePython!)),
      'NATIVE_CONFIGURATION',
      'AppContainer requires an existing absolute Python interpreter path. Configure Native Python interpreter before saving.',
    );

    assert(
      new Set(next.profiles.map((p) => p.id)).size === next.profiles.length,
      'DUPLICATE_PROFILE',
      'Connection IDs must be unique.',
    );
    for (const p of next.profiles) {
      const u = new URL(p.baseUrl);
      assert(
        !u.username && !u.password && !u.search && !u.hash,
        'INVALID_ENDPOINT',
        'Model endpoint must not contain credentials, query or fragment.',
      );
      assert(
        u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)),
        'INVALID_ENDPOINT',
        'Use HTTPS, or a local HTTP model endpoint.',
      );
      assert(
        p.efforts.includes(p.reasoning),
        'UNSUPPORTED_REASONING',
        'Default reasoning must be in the supported effort list.',
      );
    }
    assert(
      !next.profiles.length || next.profiles.some((p) => p.id === next.defaultProfileId),
      'DEFAULT_MODEL',
      'Select an existing default connection.',
    );
    mkdirSync(dirname(this.path), { recursive: true });
    const persisted = structuredClone(next);
    if (
      this.options.persistSecrets === false ||
      this.path.replaceAll('\\', '/').split('/').includes('.diagnostics')
    ) {
      for (const p of persisted.profiles) p.apiKey = '';
      persisted.embedding.apiKey = '';
      for (const k of ['vectors', 'rerank', 'lightRag'])
        if ((persisted.retrieval as any)?.[k]) (persisted.retrieval as any)[k].apiKey = '';
      for (const p of persisted.media?.connections || []) p.apiKey = '';
    }
    const codec = this.codec();
    const protectedValue = codec ? protectSettings(persisted, codec) : persisted;
    writePrivate(this.path + '.tmp', JSON.stringify(protectedValue, null, 2));
    renameSync(this.path + '.tmp', this.path);
    this.value = next;
    ++this.generation;
    return this.public();
  }
}
