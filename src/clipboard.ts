// Keep the legacy path inside the click when the async API is absent (e.g. LAN HTTP).
export async function copyPlainText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // A browser can expose the API but reject the write.
  }

  if (!document.execCommand) return false;
  const previous = document.activeElement;
  // Input selections are separate from document ranges in Chromium.
  const input =
    (previous instanceof HTMLTextAreaElement || previous instanceof HTMLInputElement) &&
    previous.selectionStart !== null
      ? {
          field: previous,
          start: previous.selectionStart,
          end: previous.selectionEnd,
          direction: previous.selectionDirection,
        }
      : null;
  const selection = input ? null : window.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    : [];
  const field = document.createElement('textarea');
  field.readOnly = true;
  field.tabIndex = -1;
  field.value = text;
  field.style.cssText = 'position:fixed;top:0;left:-10000px;opacity:0';
  try {
    // Elements outside a modal dialog are inert.
    (previous?.closest('dialog[open]') || document.body).append(field);
    field.focus({ preventScroll: true });
    field.select();
    return document.activeElement === field && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (previous instanceof HTMLElement && previous.isConnected)
      previous.focus({ preventScroll: true });
    if (input && input.field.isConnected && input.field.selectionStart !== null)
      input.field.setSelectionRange(input.start, input.end, input.direction ?? undefined);
    if (selection && ranges.length) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}
