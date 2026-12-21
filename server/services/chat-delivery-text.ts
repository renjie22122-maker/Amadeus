import type { ModelMessage } from '../../shared/types.js';

// Reserved completion signal after a successful, explicit delivery plan. Never
// interpret the signal itself as authority to send anything.
export const preparedReply = '[CHAT_PREPARED]';

// A secondary guard for old transcripts, direct replies and individual bubbles.
// Match only standalone dispatch acknowledgements, never a substring in a
// discussion of delivery, an error explanation or a quoted message.
const zhWait =
  /^(?:就|正(?:在)?|现在|请)?等(?:待)?(?:平台|系统)?(?:发送|投递|送达)(?:结果|回执|确认|反馈)了?$/u;
const zhQueued =
  /^(?:已将)?(?:回复|答复|消息|回信|文本|发送计划)(?:已(?:经)?)?(?:排好(?:队)?了?|排队(?:中|了)?|入队|加(?:入|进)(?:发送)?队列|准备(?:好|就绪)了?|安排好(?:发送)?了?|待发送|等待发送)$/u;
const enQueued =
  /^(?:the )?(?:reply|response|message) (?:(?:is|has been|was) )?(?:queued(?: for (?:delivery|sending))?|prepared|ready to send)$/i;
const enWait =
  /^(?:waiting for|awaiting) (?:the )?(?:delivery|send|sending)(?: status| result| receipt| confirmation)?$/i;
// A queue summary can also name the topic or number of bubbles. Require
// the trailing dispatch clause so ordinary remarks about the topic survive.
const queueSummary =
  /^(?=[^。!?;]{0,140}已)[^。!?;]{1,140}排好(?:了|队)?(?:[零一二三四五六七八九十两\d]+(?:条|句)(?:回复|消息|话)?)?$/u;
export function deliveryNote(text: string) {
  if (text.length > 320) return false;
  const line = text
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\ufeff*~]/gu, '')
    .trim();
  if (!line || /[?？]/u.test(line)) return false;
  const parts = line
    .split(/[,，、。.!！…;；\r\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 2 || parts.length === 3) {
    const compact = parts.map((p) => p.replace(/\s/g, ''));
    if (
      queueSummary.test(compact[0]) &&
      zhWait.test(compact.at(-1)!) &&
      (parts.length === 2 ||
        /^共[零一二三四五六七八九十两\d]+(?:条|句)(?:消息|回复|话)?$/u.test(compact[1]))
    )
      return true;
  }
  return (
    parts.length > 0 &&
    parts.every((s) => {
      const compact = s.replace(/\s/g, '');
      return (
        compact === preparedReply ||
        compact === '[NO_REPLY]' ||
        zhQueued.test(compact) ||
        zhWait.test(compact) ||
        enQueued.test(s) ||
        (parts.length > 1 && enWait.test(s))
      );
    })
  );
}

// Only filter model-authored text. Platform commands, errors and approval
// notices have a different source and must never pass through this filter.
export function recipientText(plain: string) {
  if (deliveryNote(plain)) return '';
  if (!plain.includes('\n')) return plain;
  const lines = plain.split('\n');
  // Leave quotations, code examples and interior paragraphs in context.
  let first = 0,
    end = lines.length;
  while (first < end && (!lines[first].trim() || deliveryNote(lines[first]))) first++;
  while (first < end && (!lines[end - 1].trim() || deliveryNote(lines[end - 1]))) end--;
  return lines.slice(first, end).join('\n');
}

// Project completed history only for a new remote turn. Preserve tool-call
// pairing, the actual planned messages and all user text. Do not rewrite the
// stored checkpoint or turn a preparation acknowledgement into a sent receipt.
export function chatHistory(messages: ModelMessage[]): ModelMessage[] {
  const preparations = new Set<string>();
  const out: ModelMessage[] = [];
  let privateFinal = false;
  for (const m of messages) {
    if (m.contextKind === 'chat-snapshot') continue;
    if (m.role === 'user' && !m.contextKind) {
      privateFinal = false;
      preparations.clear();
    }
    if (m.role === 'assistant') {
      for (const call of m.calls ?? [])
        if (call.name === 'prepare_chat_reply') preparations.add(call.id);
      if (!m.calls?.length) {
        const hidden = privateFinal;
        privateFinal = false;
        if (hidden || (m.content.trim() !== '[NO_REPLY]' && deliveryNote(m.content))) continue;
      }
    }
    if (m.role === 'tool' && m.callId && preparations.delete(m.callId)) {
      try {
        const result = JSON.parse(m.content);
        if (result?.prepared === true) {
          // The tool knows whether the final was private regardless of language.
          // Metadata-only plans still use the final answer for addressed replies.
          privateFinal = result.finalTextWillBeSent === false;
          out.push({ role: 'tool', callId: m.callId, content: '{"prepared":true}' });
          continue;
        }
      } catch {
        /* Preserve tool errors and truncated output. */
      }
    }
    out.push(m);
  }
  return out;
}
