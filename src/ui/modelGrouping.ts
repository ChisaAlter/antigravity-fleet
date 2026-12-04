import { MODEL_GROUP_ORDER, type AntigravityModelFamily } from '../shared/protocol';

export interface ModelFamilyGroup {
  group: string;
  families: AntigravityModelFamily[];
}

export function groupModelFamilies(
  families: AntigravityModelFamily[],
  query?: string,
  unknownGroupLabel = '其他模型',
): ModelFamilyGroup[] {
  const q = (query ?? '').trim().toLowerCase();
  const filtered = q
    ? families.filter(
        (f) =>
          f.displayName.toLowerCase().includes(q) ||
          f.id.toLowerCase().includes(q) ||
          (f.group ?? '').toLowerCase().includes(q) ||
          (f.description ?? '').toLowerCase().includes(q),
      )
    : families;

  const byGroup = new Map<string, AntigravityModelFamily[]>();
  for (const fam of filtered) {
    const grp = fam.group || unknownGroupLabel;
    const bucket = byGroup.get(grp);
    if (bucket) bucket.push(fam);
    else byGroup.set(grp, [fam]);
  }

  const ordered: ModelFamilyGroup[] = [];
  for (const grp of MODEL_GROUP_ORDER) {
    const bucket = byGroup.get(grp);
    if (bucket && bucket.length > 0) {
      ordered.push({ group: grp, families: bucket });
      byGroup.delete(grp);
    }
  }
  for (const [grp, bucket] of byGroup.entries()) {
    if (bucket.length > 0) {
      ordered.push({ group: grp, families: bucket });
    }
  }
  return ordered;
}
