/** Always require a person for collecting or publishing stored browser pixels.
 * Keep the no-argument catalog conservative about unconditional requirements only.
 */
export function browserManual(
  builtin: string | undefined,
  tool: string,
  args?: Record<string, unknown>,
) {
  return (
    builtin === 'browser' &&
    (tool === 'browser_record_start' ||
      tool === 'browser_record_finish' ||
      (tool === 'browser_acceptance' && args?.screenshots === true) ||
      ([
        'browser_click',
        'browser_scroll',
        'browser_press',
        'browser_select',
        'browser_wait',
      ].includes(tool) &&
        args?.recordingId !== undefined))
  );
}
