export type EditableSettings = {
  editVersion: string;
  profiles: { id: string }[];
  [field: string]: unknown;
};

export function changedSettings(base: EditableSettings, value: EditableSettings) {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([field, next]) =>
        field !== 'editVersion' && JSON.stringify(base[field]) !== JSON.stringify(next),
    ),
  );
}

/** Preserve unsaved values, deletions and newly typed credentials across a model import. */
export function mergeImportedModels(
  base: EditableSettings,
  draft: EditableSettings,
  saved: EditableSettings,
) {
  const changed = changedSettings(base, draft);
  const known = new Set([...base.profiles, ...draft.profiles].map((p) => p.id));
  return {
    ...saved,
    ...changed,
    profiles: [...draft.profiles, ...saved.profiles.filter((p) => !known.has(p.id))],
  };
}
