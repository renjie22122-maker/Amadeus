import type { FastifyInstance } from 'fastify';
import type { Runtime } from '../core/runtime.js';
import { assert } from '../foundation/errors.js';
import { id, type Store } from '../storage/store.js';
import { createVideoAccountSettings } from '../services/video-account-settings.js';
import { matchModel } from '../../shared/model-metadata.js';
import { terminal } from '../foundation/lifecycle.js';
import { discoverModels, providerFor } from '../providers/registry.js';
import { profileSchema, type Configuration } from '../services/settings.js';

export function settingsRoutes(
  app: FastifyInstance,
  store: Store,
  runtime: Runtime,
  config: Configuration,
  directory: string,
) {
  const videoAccounts = createVideoAccountSettings(directory);
  function checkVersion(value: string | undefined, required = false) {
    assert(
      (!required && value === undefined) || value === '"' + config.editVersion + '"',
      'SETTINGS_CONFLICT',
      'Settings changed. Reload the latest settings before saving.',
      409,
    );
  }
  app.get('/api/settings/video-accounts', async () => ({
    ...(await videoAccounts.read()),
    conversations: store.conversations().map((c) => ({ id: c.id, title: c.title })),
    connections: store.list<any>('chat-connection').map((c) => ({
      conversationId: c.conversationId,
      transport: c.transport,
      peerType: c.peerType || 'private',
      peerId: c.peerId,
    })),
  }));
  app.put('/api/settings/video-accounts', async (req) => videoAccounts.save(req.body));
  app.get('/api/settings', async () => config.public());
  async function saveChanges(body: unknown) {
    assert(
      !store.runMetadata().some((r) => !terminal(r.status)),
      'RUN_ACTIVE',
      'Stop running tasks before changing model settings.',
    );
    // Model and UI preferences must not detach an in-flight, durable remote
    // task. Reset transports only when their validated configuration changes.
    const previous = JSON.stringify(config.get().mcp);
    const saved = config.save(body);
    if (previous !== JSON.stringify(config.get().mcp)) await runtime.mcp.close(true);
    return saved;
  }
  app.put('/api/settings', async (req) => {
    checkVersion(req.headers['if-match']);
    return saveChanges(req.body);
  });
  app.patch('/api/settings', async (req) => {
    checkVersion(req.headers['if-match'], true);
    assert(
      req.body && typeof req.body === 'object' && !Array.isArray(req.body),
      'SETTINGS_PATCH',
      'Expected changed settings fields.',
    );
    return saveChanges({ ...config.get(), ...req.body });
  });
  const candidate = (raw: any) => {
    const old = config.get().profiles.find((p) => p.id === raw.id);
    const p = profileSchema.parse({
      ...raw,
      apiKey:
        raw.apiKey === undefined
          ? old && new URL(old.baseUrl).origin === new URL(raw.baseUrl).origin
            ? old.apiKey
            : ''
          : raw.apiKey,
    });
    const u = new URL(p.baseUrl);
    assert(
      !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))),
      'ENDPOINT',
      'Use HTTPS or a local HTTP endpoint without query parameters.',
    );
    return p;
  };
  app.post('/api/models', async (req) =>
    discoverModels(
      candidate({ ...(req.body as any), model: (req.body as any)?.model || '__discovery__' }),
    ),
  );
  app.post('/api/models/import', async (req) => {
    checkVersion(req.headers['if-match']);
    assert(
      !store.runMetadata().some((r) => !terminal(r.status)),
      'RUN_ACTIVE',
      'Stop running tasks before changing model settings.',
    );
    const source = candidate({
        ...(req.body as any),
        model: (req.body as any)?.model || '__discovery__',
      }),
      models = await discoverModels(source),
      settings = config.get();
    // The lookup is asynchronous: check again before committing configuration.
    checkVersion(req.headers['if-match']);
    assert(
      !store.runMetadata().some((r) => !terminal(r.status)),
      'RUN_ACTIVE',
      'A task started during discovery; settings were not changed.',
    );
    const added: string[] = [];
    for (const metadata of models) {
      if (
        !metadata.id ||
        settings.profiles.some(
          (p) =>
            p.baseUrl === source.baseUrl &&
            p.transport === source.transport &&
            p.model === metadata.id,
        )
      )
        continue;
      const profile = matchModel(
        { ...source, id: id(), name: metadata.name || metadata.id },
        metadata,
      );
      settings.profiles.push(profile);
      added.push(profile.model);
    }
    if (!settings.defaultProfileId && settings.profiles.length)
      settings.defaultProfileId = settings.profiles[0].id;
    config.save(settings);
    return { added, models, settings: config.public() };
  });

  app.post('/api/test-connection', async (req) => {
    const profile = candidate(req.body);
    const result = await providerFor(profile).complete({
      profile,
      messages: [{ role: 'user', content: 'Reply with exactly: Connected' }],
      tools: [],
      signal: AbortSignal.timeout(profile.timeoutMs),
      onText: () => {},
    });
    return { text: result.message.content, usage: result.usage, model: profile.model };
  });
}
