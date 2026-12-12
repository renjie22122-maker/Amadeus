import { Component, type ReactNode } from 'react';

export class AppBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const zh = navigator.language.startsWith('zh');
    return (
      <main className="page" role="alert">
        <h1>{zh ? '界面加载失败' : 'The interface could not load'}</h1>
        <p>
          {zh
            ? '可以重试或刷新页面。正在执行的任务可能仍在后台运行，请先检查任务状态。'
            : 'Try again or reload the page. Check task status before resubmitting, as work may still be running.'}
        </p>
        <button onClick={() => this.setState({ failed: false })}>{zh ? '重试' : 'Retry'}</button>
        <button onClick={() => location.reload()}>{zh ? '刷新页面' : 'Reload page'}</button>
      </main>
    );
  }
}
