import { msg } from "gt-react";
import {
  resolveComposerPromptModelPresets,
  type ResolvedComposerPromptModelPresets,
} from "@t3tools/client-runtime/composer-model-presets";
import type {
  ModelPreset,
  ModelSelection,
  ProviderDriverKind,
  ServerProviderModel,
} from "@t3tools/contracts";

import { m } from "~/i18n/messages";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";

export interface PresetSendWarning {
  readonly title: string;
  readonly description: string;
}

export function resolveComposerPresetForSend(input: {
  readonly promptAtSend: string;
  readonly promptForSend: string;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly presets: ReadonlyArray<ModelPreset>;
}): ResolvedComposerPromptModelPresets {
  if (input.multipleModelSelections !== null) {
    return { kind: "none" };
  }
  // Match leading ^preset against the raw user prompt before reply/annotation prefixes are prepended.
  const leadingSubagent = resolveComposerPromptModelPresets(input.promptAtSend, input.presets);
  if (leadingSubagent.kind === "subagent") {
    return leadingSubagent;
  }
  return resolveComposerPromptModelPresets(input.promptForSend, input.presets);
}

function resolveReadyPresetProvider(
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>,
  preset: ModelPreset,
):
  | { readonly ok: true; readonly providerEntry: ProviderInstanceEntry }
  | { readonly ok: false; readonly warning: PresetSendWarning } {
  const providerEntry = providerInstanceEntries.find(
    (entry) => entry.instanceId === preset.modelSelection.instanceId,
  );
  if (!providerEntry || !isProviderInstancePickerReady(providerEntry)) {
    return {
      ok: false,
      warning: {
        title: m(msg("Model preset unavailable")),
        description: m(
          msg("The provider for preset {name} is currently unavailable.", {
            name: preset.name,
          }),
        ),
      },
    };
  }
  return { ok: true, providerEntry };
}

export function validateSubagentPresetSend(input: {
  readonly isServerThread: boolean;
  readonly activeMessageCount: number;
  readonly hasNonTextContent: boolean;
  readonly taskText: string;
  readonly preset: ModelPreset;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}): PresetSendWarning | null {
  if (!input.isServerThread || input.activeMessageCount === 0) {
    return {
      title: m(msg("Start this thread first")),
      description: m(msg("Send a message in this thread before starting a subagent with ^preset.")),
    };
  }
  if (input.hasNonTextContent) {
    return {
      title: m(msg("Subagent messages support text only")),
      description: m(
        msg(
          "Remove attachments, replies, or attached context before starting a subagent with ^preset.",
        ),
      ),
    };
  }
  if (input.taskText.length === 0) {
    return {
      title: m(msg("Add a message for the subagent")),
      description: m(msg("Write instructions after ^preset to send to the subagent.")),
    };
  }
  const providerCheck = resolveReadyPresetProvider(input.providerInstanceEntries, input.preset);
  return providerCheck.ok ? null : providerCheck.warning;
}

export interface PresetModelSwitchTurnConfig {
  readonly effectivePromptForSend: string;
  readonly effectiveModelSelection: ModelSelection;
  readonly effectiveProvider: ProviderDriverKind;
  readonly effectiveModel: string;
  readonly effectiveProviderModels: ReadonlyArray<ServerProviderModel>;
  readonly effectivePromptEffort: string | null;
  readonly switchedPresetName: string;
}

export function resolvePresetSwitchTurnConfig(input: {
  readonly preset: ModelPreset;
  readonly cleanedPrompt: string;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}):
  | { readonly ok: true; readonly config: PresetModelSwitchTurnConfig }
  | { readonly ok: false; readonly warning: PresetSendWarning } {
  const providerCheck = resolveReadyPresetProvider(input.providerInstanceEntries, input.preset);
  if (!providerCheck.ok) {
    return providerCheck;
  }
  const { providerEntry } = providerCheck;
  const providerState = getComposerProviderState({
    provider: providerEntry.driverKind,
    model: input.preset.modelSelection.model,
    models: providerEntry.models,
    modelOptions: input.preset.modelSelection.options,
    promptInjectionState: getComposerPromptInjectionState(input.cleanedPrompt),
  });
  return {
    ok: true,
    config: {
      effectivePromptForSend: input.cleanedPrompt,
      effectiveModelSelection: input.preset.modelSelection,
      effectiveProvider: providerEntry.driverKind,
      effectiveModel: input.preset.modelSelection.model,
      effectiveProviderModels: providerEntry.models,
      effectivePromptEffort: providerState.promptEffort,
      switchedPresetName: input.preset.name,
    },
  };
}
