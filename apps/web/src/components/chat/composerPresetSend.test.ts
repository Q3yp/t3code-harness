import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelPreset,
  type ServerProviderModel,
} from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  resolveComposerPresetForSend,
  resolvePresetSwitchTurnConfig,
  validateSubagentPresetSend,
} from "./composerPresetSend";

function makeModel(
  slug: string,
  options?: ServerProviderModel["capabilities"],
): ServerProviderModel {
  return {
    slug,
    name: slug,
    isCustom: false,
    capabilities: options ?? null,
  };
}

function makeProviderEntry(overrides: Partial<ProviderInstanceEntry> = {}): ProviderInstanceEntry {
  const instanceId = overrides.instanceId ?? ProviderInstanceId.make("claude");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("claudeAgent");
  return {
    instanceId,
    driverKind,
    displayName: "Claude",
    enabled: true,
    isAvailable: true,
    status: "ready",
    installed: true,
    authStatus: "authenticated",
    models: [
      makeModel("claude-opus-4-6", {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
            currentValue: "high",
          },
        ],
      }),
    ],
    snapshot: null,
    acpRegistryAgentId: undefined,
    acpRegistryIconUrl: undefined,
    ...overrides,
  } as ProviderInstanceEntry;
}

const opusPreset: ModelPreset = {
  id: "preset-opus",
  name: "opus",
  modelSelection: {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-opus-4-6",
    options: [{ id: "effort", value: "max" }],
  },
};

describe("composerPresetSend", () => {
  it("matches leading ^preset against raw user prompt before reply prefixes", () => {
    const resolved = resolveComposerPresetForSend({
      promptAtSend: "^opus review this diff",
      promptForSend: "[@reply:1] ^opus review this diff",
      multipleModelSelections: null,
      presets: [opusPreset],
    });
    expect(resolved).toEqual({
      kind: "subagent",
      preset: opusPreset,
      taskText: "review this diff",
      source: "^opus",
    });
  });

  it("preserves the preset's effective prompt effort when switching models", () => {
    const result = resolvePresetSwitchTurnConfig({
      preset: opusPreset,
      cleanedPrompt: "explain this",
      providerInstanceEntries: [makeProviderEntry()],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.effectivePromptEffort).toBe("max");
    expect(result.config.effectivePromptForSend).toBe("explain this");
    expect(result.config.switchedPresetName).toBe("opus");
  });

  it("blocks subagent preset send when the thread has not started or has attachments", () => {
    const providerEntry = makeProviderEntry();
    expect(
      validateSubagentPresetSend({
        isServerThread: false,
        activeMessageCount: 0,
        hasNonTextContent: false,
        taskText: "do work",
        preset: opusPreset,
        providerInstanceEntries: [providerEntry],
      })?.title,
    ).toBe("Start this thread first");

    expect(
      validateSubagentPresetSend({
        isServerThread: true,
        activeMessageCount: 1,
        hasNonTextContent: true,
        taskText: "do work",
        preset: opusPreset,
        providerInstanceEntries: [providerEntry],
      })?.title,
    ).toBe("Subagent messages support text only");

    expect(
      validateSubagentPresetSend({
        isServerThread: true,
        activeMessageCount: 1,
        hasNonTextContent: false,
        taskText: "do work",
        preset: opusPreset,
        providerInstanceEntries: [providerEntry],
      }),
    ).toBeNull();
  });
});
