import type { AgentEvent } from '../shared/types';
import type { MediaJob } from '../shared/media';
import { attachmentKind } from './attachment-kind';

// Generated file URLs often end in a numeric ID. Only resolve known receipts in
// the current chat, never fetch an unknown URL to guess its type.
export function linkedMedia(href: string, events: AgentEvent[]) {
  const output = /^\/api\/conversations\/([\w-]+)\/media\/([\w-]+)\/files\/([\w-]+)$/.exec(href);
  if (output) {
    const event = events.findLast(
      (e) =>
        e.type === 'media.updated' &&
        e.conversationId === output[1] &&
        e.data.job?.id === output[2],
    );
    const job: MediaJob | undefined = event?.data.job;
    const file = job?.outputs.find((f) => String(f.id) === output[3]);
    if (!file || file.preview) return;
    const kind = file.mime.split('/')[0];
    if (kind === 'image' || kind === 'video') return { src: href, kind, name: file.name } as const;
    return;
  }
  const attachment = /^\/api\/attachments\/([\w-]+)(?:\?(?:preview|inline)=1)?$/.exec(href);
  if (!attachment) return;
  const id = attachment[1];
  for (const e of events) {
    const file =
      e.type === 'user.message'
        ? e.data.attachments?.find((f: { id: string }) => f.id === id)
        : ['file.attached', 'media.attached', 'interaction.frame'].includes(e.type)
          ? e.data.attachment
          : null;
    if (file?.id !== id) continue;
    const kind = attachmentKind(file);
    if (kind === 'image' || kind === 'video')
      return {
        kind,
        src: '/api/attachments/' + id + '?inline=1',
        name: file.name as string,
      } as const;
    return;
  }
}
/** Keep each job at its first receipt; later progress never moves it to a newer turn. */
export function mediaTimeline(events: AgentEvent[]) {
  const first = new Map<string, number>(),
    latest = new Map<string, MediaJob>();
  for (const event of events) {
    const job = event.type === 'media.updated' ? event.data.job : undefined;
    if (!job?.id) continue;
    if (!first.has(job.id)) first.set(job.id, event.id);
    latest.set(job.id, job);
  }
  return new Map(
    [...first]
      .filter(([id]) => latest.get(id)?.purpose !== 'read-aloud')
      .map(([id, eventId]) => [eventId, latest.get(id)!]),
  );
}
