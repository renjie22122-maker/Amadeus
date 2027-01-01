import { useState } from 'react';
import { Crosshair, MonitorPlay, Globe, Hand, History } from 'lucide-react';
import type { AgentEvent } from '../../shared/types';
import type { RunView } from '../types';
import { MediaImage } from './MediaViewer';
import { WindowPreview } from './WindowPreview';
import { DesktopAssistant, type DesktopControls } from './DesktopAssistant';

export type WorkbenchTools = {
  desktop?: DesktopControls;
  onCompose: (mode: 'computer' | 'guide' | 'browser') => void;
  onSwarm: () => void;
  onSettings: () => void;
  workers: number;
  adapters: readonly { builtin?: string; enabled: boolean }[];
  run?: RunView;
  active: boolean;
  canAttach: boolean;
  onAttach: (file: File) => Promise<void>;
  notify: (message: string) => void;
  onTakeover: () => Promise<void>;
};
export function OperationConsole({
  tools,
  events,
  zh,
  close,
}: {
  tools?: WorkbenchTools;
  events: AgentEvent[];
  zh: boolean;
  close: () => void;
}) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const [frameId, setFrameId] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const frames = events
    .filter((e) => e.type === 'interaction.frame' && e.data?.attachment?.id)
    .slice(-100);
  const frame = frames.find((e) => e.id === frameId) ?? frames.at(-1);
  const observation = frame?.data.observation;
  const point =
    observation?.screenshotId &&
    events
      .filter(
        (e) =>
          e.type === 'interaction.point' &&
          e.runId === frame?.runId &&
          e.id > frame!.id &&
          e.data.observation?.screenshotId === observation.screenshotId &&
          e.data.observation.width === observation.width &&
          e.data.observation.height === observation.height,
      )
      .at(-1)?.data.observation.point;
  const visual = observation?.visual;
  const region = visual?.region;
  const operations = events
    .filter(
      (e) =>
        e.type === 'tool.started' &&
        (e.data.name === 'mcp_call' || e.data.name === 'computer_action'),
    )
    .slice(-50)
    .reverse();
  const actions = operations.map((e) => ({
    event: e,
    name: String(
      e.data.name === 'computer_action'
        ? e.data.arguments?.action || 'Windows'
        : e.data.arguments?.arguments?.action || e.data.arguments?.tool || 'MCP',
    ).slice(0, 80),
  }));
  const computed = (v: number, size: number) => (100 * v) / size + '%';
  const canStop =
    tools?.active &&
    (tools.run?.commandMode === 'computer' ||
      tools.run?.commandMode === 'guide' ||
      tools.run?.commandMode === 'browser' ||
      actions.some(
        (a) =>
          a.event.runId === tools.run?.id &&
          (a.event.data.name === 'computer_action' ||
            a.event.data.arguments?.tool === 'computer_action'),
      ));
  const modes = [
    {
      id: 'guide',
      icon: Crosshair,
      title: tr('指给我看', 'Guide me'),
      info: tr('只观察和标记', 'Observe and point'),
    },
    {
      id: 'computer',
      icon: MonitorPlay,
      title: tr('操作电脑', 'Operate'),
      info: tr('获批后控制窗口', 'Approved input'),
    },
    {
      id: 'browser',
      icon: Globe,
      title: tr('浏览网页', 'Browser'),
      info: tr('使用独立标签页', 'Dedicated tabs'),
    },
  ] as const;
  const stateLabels: Record<string, string> = {
    changed: tr('画面已变化', 'Changed'),
    stable: tr('画面稳定', 'Stable'),
    timeout: tr('观察超时', 'Timed out'),
    frame_limit: tr('达到帧数上限', 'Frame limit'),
    observation_failed: tr('未能核对画面', 'Observation failed'),
  };
  return (
    <div className="operation-console">
      {tools && (
        <>
          {canStop && (
            <button
              className="takeover"
              disabled={stopping}
              onClick={async () => {
                window.dispatchEvent(new Event('amadeus-stop-live'));
                setStopping(true);
                try {
                  await tools.onTakeover();
                  tools.notify(
                    tr(
                      '已请求停止本轮，请核对已执行的操作。',
                      'Stop requested. Check actions already performed.',
                    ),
                  );
                } catch (e) {
                  tools.notify((e as Error).message);
                } finally {
                  setStopping(false);
                }
              }}
            >
              <Hand size={16} />
              {tr('我来接管，停止本轮', 'Take over and stop this turn')}
            </button>
          )}
          {tools.desktop && (
            <DesktopAssistant
              controls={tools.desktop}
              zh={zh}
              active={tools.active}
              close={close}
            />
          )}
          <WindowPreview
            key={JSON.stringify([
              tools.desktop?.conversationId,
              tools.desktop?.version,
              tools.desktop?.profileId,
            ])}
            controls={tools.desktop}
            zh={zh}
            canAttach={tools.canAttach}
            onAttach={tools.onAttach}
            notify={tools.notify}
          />
          <div className="operation-modes">
            {modes.map(({ id, icon: Icon, title, info }) => {
              const available =
                (id !== 'browser' && tools.desktop?.preferences?.enabled) ||
                tools.adapters.some(
                  (s) => s.enabled && s.builtin === (id === 'browser' ? 'browser' : 'computer'),
                );
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    if (!available) {
                      if (id !== 'browser' && tools.desktop) {
                        tools.notify(
                          tr('请在上方配置中启用电脑助手。', 'Enable the desktop assistant above.'),
                        );
                      } else tools.onSettings();
                      return;
                    }
                    if (matchMedia('(max-width: 900px)').matches) close();
                    tools.onCompose(id);
                  }}
                >
                  <Icon size={18} />
                  <strong>{title}</strong>
                  <small>
                    {available
                      ? info
                      : id !== 'browser' && tools.desktop
                        ? tr('上方配置启用', 'Set up above')
                        : tr('前往设置启用', 'Enable in settings')}
                  </small>
                </button>
              );
            })}
          </div>
          <p>
            {tr(
              '选择模式只会填写指令。批准输入或屏幕标记后，请在 3 秒内切回目标窗口。关闭视图不会停止任务。',
              'Choosing a mode drafts a command. After approving input or a visible guide, switch back to the target within 3 seconds. Closing this view leaves the task running.',
            )}
          </p>
        </>
      )}
      <section className="operation-record">
        <div className="operation-label">
          <span>{tr('助手观察记录', 'Agent observations')}</span>
          {frame && (
            <button
              type="button"
              className="operation-follow"
              disabled={frameId === null}
              onClick={() => setFrameId(null)}
            >
              {frameId === null
                ? tr('跟随最新', 'Following latest')
                : tr('回到最新', 'Follow latest')}
            </button>
          )}
        </div>
        {frame ? (
          <>
            <select
              aria-label={tr('画面记录', 'Captured frames')}
              value={frame.id}
              onChange={(e) => setFrameId(Number(e.target.value))}
            >
              {[...frames].reverse().map((e) => (
                <option key={e.id} value={e.id}>
                  {new Date(e.createdAt).toLocaleString()} · {e.data.adapter} · {e.data.tool}
                </option>
              ))}
            </select>
            <div className="operation-image">
              <MediaImage
                className="workbench-image"
                src={
                  '/api/attachments/' + encodeURIComponent(frame.data.attachment.id) + '?preview=1'
                }
                alt={tr('工具返回的画面', 'Captured tool frame')}
              />
              {region && (
                <span
                  className="operation-region"
                  aria-label={tr('大致变化位置', 'Approximate changes')}
                  style={{
                    left: computed(region.x, observation.width),
                    top: computed(region.y, observation.height),
                    width: computed(region.width, observation.width),
                    height: computed(region.height, observation.height),
                  }}
                />
              )}
              {point && (
                <span
                  className="operation-point"
                  aria-label={tr('助手标记位置', 'Agent pointer')}
                  style={{
                    left: computed(point.x, observation.width),
                    top: computed(point.y, observation.height),
                  }}
                />
              )}
            </div>
            {point && (
              <p className="operation-note">
                {tr(
                  '圆点为助手指引位置，未点击。',
                  'The dot marks a suggestion. No click was sent.',
                )}
              </p>
            )}
            {visual && (
              <p className="operation-note">
                {stateLabels[visual.status]} · {visual.frames} {tr('帧', 'frames')}
                {region && tr(' · 方框表示变化范围', ' · Highlight shows changes')}
              </p>
            )}
          </>
        ) : (
          <p className="operation-empty">
            {tr(
              '获批的观察操作返回截图后，可在这里查看标记和变化。',
              'Approved captures and visual changes will appear here.',
            )}
          </p>
        )}
      </section>

      {!!actions.length && (
        <details className="operation-history">
          <summary>
            <History size={14} /> {tr('最近的工具请求', 'Recent tool requests')} · {actions.length}
          </summary>
          {actions.map(({ event: e, name }) => (
            <div key={e.id}>
              <time>{new Date(e.createdAt).toLocaleTimeString()}</time>
              <code>{name}</code>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
