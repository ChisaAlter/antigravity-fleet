import React from 'react';
import {
  EFFORT_LABELS,
  EFFORT_ORDER,
  getSupportedEfforts,
  isCustomModelId,
  resolveModelId,
  splitModelId,
  type AcpThoughtLevel,
  type AntigravityModelFamily,
  type EffortTier,
} from '../../../shared/protocol';
import { toAcpThoughtLevel, toEffortTier } from '../../utils/paths';
import { type GroupedModelFamily } from './settingsHelpers';

export interface ModelProfilePickerProps {
  label?: string;
  familyLabel?: string;
  thoughtLabel?: string;
  model?: string;
  thoughtLevel?: AcpThoughtLevel | string;
  families: AntigravityModelFamily[];
  groupedFamilies: GroupedModelFamily[];
  allowInherit?: boolean;
  inheritModelLabel?: string;
  inheritThoughtLabel?: string;
  layout?: 'row' | 'grid';
  compact?: boolean;
  onChange: (patch: { model?: string; thoughtLevel?: AcpThoughtLevel }) => void;
}

export const ModelProfilePicker: React.FC<ModelProfilePickerProps> = React.memo(
  ({
    label,
    familyLabel = '模型家族',
    thoughtLabel = '思考强度',
    model,
    thoughtLevel,
    families,
    groupedFamilies,
    allowInherit = false,
    inheritModelLabel = '跟随默认',
    inheritThoughtLabel = '跟随默认',
    layout = 'row',
    compact = false,
    onChange,
  }) => {
    const trimmedModel = model?.trim() || '';
    const hasModel = Boolean(trimmedModel);
    const activeModelId = hasModel ? trimmedModel : allowInherit ? '' : (families[0]?.id ?? '');
    const split = activeModelId ? splitModelId(activeModelId, families) : null;
    const isCustom = Boolean(split && (split.family.isCustom || isCustomModelId(split.family.id)));
    const customNoThinking = Boolean(isCustom && !split?.family.supportsThinking);
    const supportedEfforts = split ? getSupportedEfforts(split.family) : [];
    const profEffort = toEffortTier(thoughtLevel);
    const effectiveEffort: EffortTier = split
      ? isCustom
        ? (profEffort ?? split.effort ?? 'high')
        : (split.effort ?? profEffort ?? 'high')
      : (profEffort ?? 'high');

    const handleFamilyChange = (famId: string) => {
      if (!famId) {
        onChange({ model: undefined, thoughtLevel: undefined });
        return;
      }
      const pickedFam = families.find((f) => f.id === famId);
      const fallbackEffort = profEffort ?? split?.effort ?? pickedFam?.defaultEffort ?? 'high';
      const nextId = resolveModelId(famId, fallbackEffort, families);
      if (pickedFam?.isCustom || isCustomModelId(nextId)) {
        const nextThought = pickedFam?.supportsThinking
          ? toAcpThoughtLevel(fallbackEffort)
          : undefined;
        onChange({ model: nextId, thoughtLevel: nextThought });
        return;
      }
      const resolved = splitModelId(nextId, families);
      onChange({
        model: nextId,
        thoughtLevel: toAcpThoughtLevel(resolved.effort),
      });
    };

    const handleEffortChange = (rawVal: string) => {
      const val = rawVal as '' | EffortTier;
      if (!val) {
        if (split) {
          onChange({ model: split.family.variants[split.effort] ?? model, thoughtLevel: undefined });
        } else {
          onChange({ thoughtLevel: undefined });
        }
        return;
      }
      if (split) {
        const nextId = resolveModelId(split.family.id, val, families);
        onChange({
          model: nextId,
          thoughtLevel: customNoThinking ? undefined : toAcpThoughtLevel(val),
        });
      } else {
        onChange({ thoughtLevel: toAcpThoughtLevel(val) });
      }
    };

    const selectClassName = compact ? 'field-select is-compact' : 'field-select';
    const effortValue = customNoThinking
      ? effectiveEffort
      : hasModel
        ? effectiveEffort
        : (profEffort ?? '');
    const effortDisabled = customNoThinking || (hasModel && supportedEfforts.length <= 1);
    const effortTitle = customNoThinking
      ? '该自定义模型不区分思考档位'
      : hasModel && supportedEfforts.length <= 1
        ? `该模型思考强度固定为「${EFFORT_LABELS[effectiveEffort].zh}」`
        : '选择思考强度';

    const familySelect = (
      <select
        className={selectClassName}
        value={split ? split.family.id : ''}
        onChange={(e) => handleFamilyChange(e.target.value)}
      >
        {allowInherit && <option value="">{inheritModelLabel}</option>}
        {groupedFamilies.map(({ group, items }) => (
          <optgroup key={group} label={group}>
            {items.map((f) => (
              <option key={f.id} value={f.id}>
                {f.displayName}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    );

    const effortSelect = (
      <select
        className={`${selectClassName} ${layout === 'row' ? 'model-effort-select' : ''}`}
        value={effortValue}
        disabled={effortDisabled}
        title={effortTitle}
        onChange={(e) => handleEffortChange(e.target.value)}
      >
        {customNoThinking ? (
          <option value={effectiveEffort}>不区分思考档位</option>
        ) : (
          <>
            {!hasModel && allowInherit && <option value="">{inheritThoughtLabel}</option>}
            {(hasModel ? supportedEfforts : EFFORT_ORDER).map((tier) => (
              <option key={tier} value={tier}>
                {hasModel && supportedEfforts.length <= 1
                  ? `${EFFORT_LABELS[tier].zh} · 固定`
                  : EFFORT_LABELS[tier].zh}
              </option>
            ))}
          </>
        )}
      </select>
    );

    if (layout === 'grid') {
      return (
        <>
          <label className="form-label capy-compact-field-label">
            <span>{familyLabel}</span>
            {familySelect}
          </label>
          <label className="form-label capy-compact-field-label">
            <span>{thoughtLabel}</span>
            {effortSelect}
          </label>
        </>
      );
    }

    return (
      <div className="form-label">
        {label && <span>{label}</span>}
        <div className="model-split-row">
          {familySelect}
          {effortSelect}
        </div>
      </div>
    );
  },
);
