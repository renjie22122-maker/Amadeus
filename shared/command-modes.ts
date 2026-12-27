// Only explicitly submitted, local composer commands can start a mode.
// Historical text, attachments and group messages never select a mode.
export const commandModes = [
  'plan',
  'review',
  'goal',
  'swarm',
  'guide',
  'computer',
  'browser',
  'summary',
  'skill',
] as const;
export type CommandMode = (typeof commandModes)[number];
export function interactionTarget(mode?: CommandMode) {
  return mode === 'guide' || mode === 'computer'
    ? 'computer'
    : mode === 'browser'
      ? 'browser'
      : undefined;
}
export function commandBody(text: string, mode: CommandMode) {
  const head = '/' + mode;
  return text.startsWith(head) && /\s/u.test(text.charAt(head.length))
    ? text.slice(head.length).trim()
    : '';
}
