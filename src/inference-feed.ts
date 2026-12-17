import { updateInference, type InferenceFrame } from '../shared/inference-progress';

/** Subscribe only the small status row, not the whole conversation tree. */
export class InferenceFeed {
  private active = new Map<string, InferenceFrame>();
  private listeners = new Set<() => void>();
  get(runId: string) {
    return this.active.get(runId);
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
  clear = () => {
    this.active.clear();
    for (const notify of this.listeners) notify();
  };
  receive = (event: MessageEvent) => {
    let frame: InferenceFrame;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return;
    }
    if (
      typeof frame?.conversationId !== 'string' ||
      typeof frame.runId !== 'string' ||
      typeof frame.messageId !== 'string' ||
      !['waiting', 'loading', 'prefill', 'thinking', 'generating', 'tools', 'done'].includes(
        frame.phase,
      )
    )
      return;
    if (updateInference(this.active, frame)) for (const notify of this.listeners) notify();
  };
}
