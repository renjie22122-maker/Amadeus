import type { Settings } from '../../shared/types';
import type { CommandPolicy } from '../../shared/execution';

export type ExecutionCheck = {
  backend: string;
  ready: boolean;
  policy?: CommandPolicy;
  policyDigest?: string;
  imageId?: string;
  error?: string;
  checks?: {
    id: string;
    status: 'passed' | 'failed' | 'unverified';
    detail?: string;
  }[];
};

export function hostGuardText(policy: Settings['hostCommandPolicy'], zh: boolean) {
  if (policy === 'deny')
    return zh
      ? '所有对话均禁止宿主命令。请选择隔离环境。'
      : 'Host commands are blocked in every chat. Select an isolated backend.';
  if (policy === 'manual')
    return zh
      ? '每条宿主命令都需人工批准，持续值守时会暂缓。自动审核、信任和记住的授权均不能跳过。'
      : 'Every host command needs manual approval. Continuous review defers it. Auto-review, trust and remembered grants cannot skip this check.';
  return zh
    ? '按对话权限执行。自动审核可能放行，信任模式可免逐次审批。'
    : 'Chat permissions apply. Auto-review can approve commands and trusted chats can skip individual approval.';
}

export function executionLabels(zh: boolean, workspace: Settings['dockerWorkspace']) {
  return {
    'approval-host': zh ? '宿主执行 · 无沙箱' : 'Host execution · No sandbox',
    'native-host': zh ? 'AppContainer · 允许网络' : 'AppContainer · Network allowed',
    'native-deny': zh ? 'AppContainer · 严格离线' : 'AppContainer · Offline',
    mxc: zh ? 'Windows MXC · 空白临时目录' : 'Windows MXC · Empty workspace',
    docker:
      workspace === 'snapshot'
        ? zh
          ? 'Docker · 离线副本'
          : 'Docker · Offline snapshot'
        : zh
          ? 'Docker · 离线读写项目'
          : 'Docker · Offline project access',
  };
}

export function boundaryText(
  policy: Pick<CommandPolicy, 'backend' | 'network' | 'workspace'>,
  zh: boolean,
) {
  switch (policy.backend) {
    case 'approval-host':
      return zh
        ? '命令使用你的账号权限，可访问项目外文件和网络。'
        : 'Commands can access files outside the project and the network with your account permissions.';
    case 'docker':
      return policy.workspace === 'snapshot'
        ? zh
          ? '每条命令使用新的离线项目副本，改动不会写回。'
          : 'Each command uses a new offline project copy. Changes are discarded.'
        : zh
          ? '容器离线运行，命令改动会直接写入挂载的项目目录。'
          : 'Offline containers can change files directly in the mounted project folder.';
    case 'mxc':
      return zh
        ? '在新的离线临时目录中执行。无法读取项目文件或保留改动。'
        : 'Runs in a fresh offline directory without project files. Changes are discarded.';
    case 'native-windows':
      return policy.network === 'deny'
        ? zh
          ? '限制文件访问。断网预检失败时拒绝运行。'
          : 'Restricts file access. Commands stop if the offline preflight fails.'
        : zh
          ? '限制文件访问，允许使用宿主网络。'
          : 'Restricts file access and permits host networking.';
  }
}

// Desktop control and file adapters have their own permissions. Only command
// backends support the command sandbox, including on older approval records.
export function approvalBoundary(backend: string, zh: boolean) {
  switch (backend) {
    case 'approval-host':
      return zh
        ? '命令可使用你的账号权限访问项目外的文件和网络。'
        : 'Commands can use your account permissions to access files outside the project and the network.';
    case 'windows-native':
      return zh
        ? '此操作直接作用于 Windows 桌面，不受命令沙箱限制。请核对目标窗口和操作内容。'
        : 'This affects your Windows desktop outside the command sandbox. Verify the target window and action.';
    case 'media-service':
      return zh
        ? '请求内容将发送给所选媒体服务，可能产生费用。'
        : 'Request content is sent to the selected media provider and may incur charges.';
    case 'native-windows':
    case 'docker':
    case 'mxc':
      return zh
        ? '记录未包含完整隔离策略。隔离环境启动失败时不会改为宿主执行。'
        : 'The full policy was not recorded. Startup failure never switches execution to the host.';
    default:
      return zh
        ? '此工具有独立的权限范围，命令沙箱设置不适用。'
        : 'This tool has separate permissions outside command sandbox settings.';
  }
}

export function PolicyReceipt({
  policy,
  digest,
  imageId,
  zh,
}: {
  policy: CommandPolicy;
  digest?: string;
  imageId?: string;
  zh: boolean;
}) {
  const { limits } = policy;
  return (
    <div className="execution-receipt">
      {boundaryText(policy, zh)}
      {policy.backend === 'docker' && policy.image && (
        <small>
          {policy.image} {policy.user && ' · UID:GID ' + policy.user}
          {typeof imageId === 'string' && /^sha256:[0-9a-f]{64}$/.test(imageId) && (
            <span title={imageId}> · {imageId.slice(0, 19)}</span>
          )}
        </small>
      )}
      {limits && (
        <small>
          {limits.memoryMiB} MiB · {limits.cpus} CPU · {limits.pids}{' '}
          {zh ? '进程上限' : 'process limit'}
        </small>
      )}
      {typeof digest === 'string' && digest && (
        <small title={digest}>
          {zh ? '策略指纹' : 'Policy digest'} · {digest.slice(0, 12)}
        </small>
      )}
    </div>
  );
}

export function ExecutionReport({ check, zh }: { check: ExecutionCheck; zh: boolean }) {
  const names: Record<string, string> = {
    policy: zh ? '策略参数' : 'Policy parameters',
    start: zh ? '启动测试' : 'Startup',
    workspace: zh ? '临时目录读写' : 'Temporary file access',
    'non-root': zh ? '非 root 用户' : 'Non-root user',
    metadata: zh ? '测试元数据隔离' : 'Test metadata isolation',
    interfaces: zh ? '仅见回环网卡' : 'Only loopback interface visible',
    network: zh ? '回环连接拒绝预检' : 'Loopback denial preflight',
  };
  return (
    <div className="execution-report" role="status">
      <strong>
        {check.backend === 'approval-host'
          ? executionLabels(zh, undefined)['approval-host']
          : check.backend}{' '}
        · {check.ready ? (zh ? '启动成功' : 'Started') : zh ? '检查未通过' : 'Check failed'}
      </strong>
      {check.policy && (
        <PolicyReceipt
          policy={check.policy}
          digest={check.policyDigest}
          imageId={check.imageId}
          zh={zh}
        />
      )}
      {check.policy?.backend === 'approval-host' && (
        <small>{hostGuardText(check.policy.hostCommandPolicy, zh)}</small>
      )}
      {check.checks?.map((item) => (
        <div key={item.id} className="execution-test" data-status={item.status}>
          <span>{names[item.id] ?? item.id}</span>
          <b>
            {item.status === 'passed'
              ? zh
                ? '已通过'
                : 'Passed'
              : item.status === 'failed'
                ? zh
                  ? '未通过'
                  : 'Failed'
                : zh
                  ? '未验证'
                  : 'Unverified'}
          </b>
          {item.detail && item.detail !== check.error && <small>{item.detail}</small>}
        </div>
      ))}
      {check.error && <small className="execution-error">{check.error}</small>}
      <small>
        {zh
          ? '只反映已测项目。启动成功不代表隔离已通过验证。'
          : 'Only the listed checks were performed. Startup alone does not verify isolation.'}
      </small>
    </div>
  );
}
