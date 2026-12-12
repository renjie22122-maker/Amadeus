import { api } from './api';
export async function attachmentAction(id: string, action: 'open' | 'reveal') {
  const desktop = (
    window as Window & { amadeusDesktop?: { revealAttachment?: (id: string) => Promise<void> } }
  ).amadeusDesktop;
  if (action === 'reveal' && desktop?.revealAttachment) {
    await desktop.revealAttachment(id);
    return;
  }
  await api('/attachments/' + encodeURIComponent(id) + '/local-action', { action });
}
