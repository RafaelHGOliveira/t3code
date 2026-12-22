import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as FollowLatestModels from "./FollowLatestModels.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const effort = [{ id: "effort", value: "high" }];
const select = (model: string) => ({ instanceId, model, options: effort });

const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed"),
};

const offer = (...slugs: ReadonlyArray<string>) =>
  [
    {
      instanceId,
      driver: "claudeAgent",
      enabled: true,
      status: "ready",
      models: slugs.map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ReadonlyArray<ServerProvider>;

it.effect("follows each release once, waits for busy threads, and keeps later picks", () => {
  let providers = offer("claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5");
  let commands = 0;
  const commandId = () => CommandId.make(`command-${++commands}`);
  const [idle, busy, sonnet] = ["idle", "busy", "sonnet"].map((id) => ThreadId.make(id)) as [
    ThreadId,
    ThreadId,
    ThreadId,
  ];

  return Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const create = (threadId: ThreadId, model: string) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId,
        projectId: ProjectId.make("project"),
        title: threadId,
        modelSelection: select(model),
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    const selection = (threadId: ThreadId) =>
      orchestrator.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection));
    const defaultModel = settings.getSettings.pipe(
      Effect.map(({ defaultModelSelection }) => defaultModelSelection),
    );

    yield* create(idle, "claude-opus-5-5");
    yield* create(busy, "claude-opus-5-5");
    yield* create(sonnet, "claude-sonnet-5-5");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId: busy,
      messageId: MessageId.make("message"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const runId = (yield* orchestrator.getThreadShell(busy))?.activeRunId;
    assert(runId);

    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(idle), select("claude-opus-5-5"));

    yield* settings.updateSettings({ followLatestModels: true });
    // An unchecked list can hold models the installed CLI cannot run.
    const checked = providers;
    for (const unchecked of [{ modelsIncomplete: true }, { status: "error" as const }]) {
      providers = checked.map((provider) => ({ ...provider, ...unchecked }));
      yield* FollowLatestModels.sweep();
      assert.deepStrictEqual(yield* selection(idle), select("claude-opus-5-5"));
    }
    providers = checked;
    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(idle), select("claude-opus-5-6"));
    assert.deepStrictEqual(yield* selection(busy), select("claude-opus-5-5"));
    assert.deepStrictEqual(yield* selection(sonnet), select("claude-sonnet-5-5"));
    assert.deepStrictEqual(yield* defaultModel, select("claude-opus-5-6"));

    // An older model picked after the release stays; the busy thread moves once it is idle.
    yield* settings.updateSettings({ defaultModelSelection: select("claude-opus-5-5") });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: commandId(),
      threadId: idle,
      modelSelection: select("claude-opus-5-5"),
    });
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: commandId(),
      threadId: busy,
      runId,
    });
    // A provider that offers nothing for a moment does not lose the waiting thread.
    const signedIn = providers;
    providers = offer();
    yield* FollowLatestModels.sweep();
    providers = signedIn;
    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(idle), select("claude-opus-5-5"));
    assert.deepStrictEqual(yield* selection(busy), select("claude-opus-5-6"));
    assert.deepStrictEqual(yield* defaultModel, select("claude-opus-5-5"));

    providers = offer("claude-opus-6", "claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5");
    const hideModels = (hiddenModels: ReadonlyArray<string>) =>
      settings.updateSettings({
        providerModelPreferences: { [instanceId]: { hiddenModels, modelOrder: [] } },
      });
    yield* hideModels(["claude-opus-6"]);
    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(busy), select("claude-opus-5-6"));

    yield* hideModels([]);
    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(idle), select("claude-opus-6"));
    assert.deepStrictEqual(yield* selection(busy), select("claude-opus-6"));
    assert.deepStrictEqual(yield* defaultModel, select("claude-opus-6"));

    // A thread waiting for one line's release is not moved in a line picked meanwhile.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId: busy,
      messageId: MessageId.make("message-2"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const secondRunId = (yield* orchestrator.getThreadShell(busy))?.activeRunId;
    assert(secondRunId);
    providers = offer("claude-opus-6-1", "claude-sonnet-5-5", "claude-sonnet-5-4");
    yield* FollowLatestModels.sweep();
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: commandId(),
      threadId: busy,
      runId: secondRunId,
    });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: commandId(),
      threadId: busy,
      modelSelection: select("claude-sonnet-5-4"),
    });
    yield* FollowLatestModels.sweep();
    assert.deepStrictEqual(yield* selection(busy), select("claude-sonnet-5-4"));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "follow-latest-models" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
        Settings.ServerSettingsService.layerTest({
          defaultModelSelection: select("claude-opus-5-5"),
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(() => providers),
        } as ProviderRegistry.ProviderRegistry["Service"]),
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-follow-latest-" }),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
  );
});
