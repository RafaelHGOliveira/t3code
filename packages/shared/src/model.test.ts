import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, type ModelCapabilities } from "@t3tools/contracts";

import {
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionDescriptors,
  readCustomModelEntries,
  modelSelectionsEqual,
  pickModelSelection,
  resolveNewerModel,
  withImplicitFastModeDefault,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("resolveNewerModel", () => {
  it.each([
    ["claude-opus-5-5", "claude-opus-5-6"],
    ["claude-opus-5", "claude-opus-5-6"],
    ["claude-opus-5-5-20260801", "claude-opus-5-6"],
    ["claude-opus-5-6", null],
    ["claude-haiku-4-5", null],
    ["gpt-6.2-astra", "gpt-6.3-astra"],
    ["gpt-6.2-sol", null],
    ["gemini-3.7-flash-high", "gemini-3.8-flash-high"],
    ["gemini-4-neon", null],
    ["nvidia/qwen/qwen3.5-35b-a3b", "nvidia/qwen/qwen4-35b-a3b"],
    ["openrouter/qwen/qwen3.5-35b-a3b", null],
    ["opencode/gpt-oss-20b", null],
    ["mistral-small-2506", null],
    ["team-3", null],
  ])("moves %s to %s", (slug, expected) => {
    const models = [
      "claude-opus-5-6",
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-low",
      "gemini-4-carbon",
      "nvidia/qwen/qwen4-35b-a3b",
      "nvidia/qwen/qwen4-120b-a3b",
      "opencode/gpt-oss-120b",
      "mistral-small-2603",
      "team-4",
    ].map((model) => ({ slug: model, name: model, isCustom: false, capabilities: null }));
    const offered = [
      ...models,
      {
        slug: "claude-opus-5-5",
        aliases: ["claude-opus-5-5-20260801"],
        name: "Opus",
        isCustom: false,
        capabilities: null,
      },
      { slug: "claude-haiku-5", name: "Haiku", isCustom: true, capabilities: null },
      { slug: "gpt-7-sol", name: "Old", isCustom: false, isLegacy: true, capabilities: null },
      { slug: "team-3", name: "Team", isCustom: true, capabilities: null },
    ];
    expect(resolveNewerModel(slug, offered)?.slug ?? null).toBe(expected);
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});
