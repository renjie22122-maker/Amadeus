import type { Conversation, Settings } from './types.js';

export const defaultDockerLimits = { memoryMiB: 1024, pids: 128, cpus: 2 } as const;
export type CommandPolicy = {
  backend: Settings['commandBackend'];
  network: 'deny' | 'host';
  workspace: 'host' | 'project' | 'scratch' | 'snapshot';
  hostCommandPolicy: NonNullable<Settings['hostCommandPolicy']>;
  limits?: NonNullable<Settings['dockerLimits']>;
  image?: string;
  user?: string;
};

/** Describes the requested boundary. Only the execution adapter can enforce it. */
export function commandPolicy(
  settings: Pick<
    Settings,
    | 'commandBackend'
    | 'nativeNetwork'
    | 'dockerImage'
    | 'dockerUser'
    | 'dockerLimits'
    | 'dockerWorkspace'
    | 'hostCommandPolicy'
  >,
): CommandPolicy {
  const backend = settings.commandBackend;
  const hostCommandPolicy = settings.hostCommandPolicy ?? 'configured';
  const uid = settings.dockerUser ?? '1000:1000';
  switch (backend) {
    case 'docker':
      return {
        backend,
        hostCommandPolicy,
        network: 'deny',
        workspace: settings.dockerWorkspace ?? 'project',
        image: settings.dockerImage,
        user: typeof uid === 'string' && !uid.includes(':') ? uid + ':' + uid : uid,
        limits: { ...(settings.dockerLimits ?? defaultDockerLimits) },
      };
    case 'mxc':
      return { backend, hostCommandPolicy, network: 'deny', workspace: 'scratch' };
    case 'native-windows':
      return {
        backend,
        hostCommandPolicy,
        network: settings.nativeNetwork ?? 'deny',
        workspace: 'project',
      };
    case 'approval-host':
      return { backend, hostCommandPolicy, network: 'host', workspace: 'host' };
  }
}
export function executionSettings<T extends Pick<Settings, 'commandBackend' | 'nativeNetwork'>>(
  settings: T,
  conversation: Pick<Conversation, 'execution'>,
): Omit<T, 'commandBackend' | 'nativeNetwork'> &
  Pick<Settings, 'commandBackend' | 'nativeNetwork'> {
  const choice = conversation.execution;
  return choice
    ? {
        ...settings,
        commandBackend: choice.backend,
        nativeNetwork:
          choice.backend === 'docker' || choice.backend === 'mxc'
            ? 'deny'
            : choice.backend === 'approval-host'
              ? 'host'
              : choice.network,
      }
    : settings;
}
