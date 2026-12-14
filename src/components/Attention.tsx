import { useEffect, useRef, useState } from 'react';
export function Attention({
  items,
  onSelect,
  zh = false,
}: {
  items: any[];
  onSelect: (conversation: string, input: string) => void;
  zh?: boolean;
}) {
  const label = (cn: string, en: string) => (zh ? cn : en);
  const seen = useRef(
      new Set<string>(
        (() => {
          try {
            return JSON.parse(sessionStorage.getItem('agentdemo.notified') || '[]');
          } catch {
            return [];
          }
        })(),
      ),
    ),
    [permission, setPermission] = useState(''),
    [enabled, setEnabled] = useState(
      () =>
        'Notification' in window &&
        Notification.permission === 'granted' &&
        localStorage.getItem('agentdemo.notifications') === 'yes',
    );
  useEffect(() => {
    for (const q of items) {
      if (seen.current.has(q.id)) continue;
      seen.current.add(q.id);
      if (
        'Notification' in window &&
        Notification.permission === 'granted' &&
        localStorage.getItem('agentdemo.notifications') === 'yes'
      ) {
        try {
          const n = new Notification('Amadeus', {
            body:
              q.payload?.action === 'resolve-effect'
                ? label('有中断操作的结果需要你核对', 'An interrupted operation needs verification')
                : label('有任务需要你的回答或授权', 'A task needs your answer or approval'),
            tag: q.id,
          });
          n.onclick = () => {
            window.focus();
            onSelect(q.conversationId, q.id);
            n.close();
          };
        } catch {}
      }
    }
    sessionStorage.setItem('agentdemo.notified', JSON.stringify([...seen.current].slice(-500)));
  }, [items, onSelect, zh]);
  return (
    <div className="attention-bar">
      <details>
        <summary>
          {zh ? '待处理' : 'Needs attention'} · {items.length}
        </summary>
        <div className="attention-list">
          {items.map((q) => (
            <button
              key={q.id}
              onClick={(e) => {
                const menu = e.currentTarget.closest('details');
                if (menu) menu.open = false;
                onSelect(q.conversationId, q.id);
              }}
            >
              {q.kind === 'approval' ? '◇' : '↳'} {q.title || q.conversationId.slice(0, 8)} ·{' '}
              {q.payload?.action === 'resolve-effect'
                ? label('核对操作结果', 'Verify outcome')
                : q.kind === 'approval'
                  ? label('操作授权', 'Approval')
                  : label('回答问题', 'Question')}
            </button>
          ))}
          {!items.length && <span>{zh ? '暂无待处理请求' : 'No pending requests'}</span>}
          <button
            onClick={async () => {
              if (!('Notification' in window)) {
                setPermission(
                  zh
                    ? '此浏览器不支持系统通知；请使用页面提醒'
                    : 'System notifications unavailable; in-app alerts remain active',
                );
                return;
              }
              try {
                if (enabled) {
                  localStorage.setItem('agentdemo.notifications', 'no');
                  setEnabled(false);
                  setPermission(zh ? '系统通知已关闭' : 'System notifications disabled');
                  return;
                }
                const allowed = (await Notification.requestPermission()) === 'granted';
                localStorage.setItem('agentdemo.notifications', allowed ? 'yes' : 'no');
                setEnabled(allowed);
                const desktop = 'amadeusDesktop' in window;
                if (allowed) {
                  setPermission(
                    desktop
                      ? label('本次运行已开启系统通知', 'Notifications enabled for this session')
                      : label('系统通知已开启', 'System notifications enabled'),
                  );
                } else {
                  setPermission(
                    desktop
                      ? label(
                          '未授权，仍可在“待处理”中查看提醒',
                          'Not allowed. Check Needs attention for requests.',
                        )
                      : label(
                          '未授权，请在浏览器设置中开启',
                          'Check your browser notification settings.',
                        ),
                  );
                }
              } catch {
                setPermission(zh ? '通知不可用' : 'Notifications unavailable');
              }
            }}
          >
            {enabled
              ? label('关闭系统通知', 'Disable desktop notifications')
              : label('启用系统通知', 'Enable desktop notifications')}
          </button>
          <small role="status">{permission}</small>
        </div>
      </details>
    </div>
  );
}
