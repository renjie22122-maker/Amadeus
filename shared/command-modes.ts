// Only explicitly submitted, local composer commands can start a mode.
// Historical text, attachments and group messages never select a mode.
export const commandModes = [
  'lab',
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

/** Authority for an ordinary turn comes only from a local composer at admission. */
export function onDemandDesktop(
  run: {
    commandMode?: CommandMode;
    desktopAccess?: boolean;
    depth?: number;
    parentRunId?: string | null;
    scheduledTaskId?: string | null;
    recoveryOnly?: boolean;
    controlTicket?: unknown;
    recoveredFrom?: string;
  },
  prefs?: { enabled: boolean; onDemand?: boolean },
) {
  return !!(
    prefs?.enabled &&
    prefs.onDemand &&
    run.desktopAccess &&
    !run.commandMode &&
    run.depth === 0 &&
    !run.parentRunId &&
    !run.scheduledTaskId &&
    !run.recoveryOnly &&
    !run.controlTicket &&
    !run.recoveredFrom
  );
}
