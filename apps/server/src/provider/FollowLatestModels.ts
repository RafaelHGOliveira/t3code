import {
  CommandId,
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  modelSelectionsEqual,
  newestModelByLine,
  normalizeSelectionOptions,
  resolveNewerModel,
} from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/**
 * Per provider instance, each newest model already followed and the threads still waiting to move
 * to it. A release is followed once, so an older model picked afterwards stays until the next one.
 */
const FollowedModels = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ThreadId)),
);
type FollowedModels = typeof FollowedModels.Type;
const FollowedModelsFile = Schema.fromJsonString(FollowedModels);
const decodeFollowedModels = Schema.decodeUnknownEffect(FollowedModelsFile);
const encodeFollowedModels = Schema.encodeEffect(FollowedModelsFile);

const isBusy = (thread: OrchestrationV2ThreadShell) =>
  thread.activeRunId !== null ||
  thread.activityRunStatus != null ||
  thread.pendingRuntimeRequest !== null ||
  (thread.runningSubagentCount ?? 0) > 0 ||
  (thread.pendingBackgroundTasks?.length ?? 0) > 0;

/**
 * The providers whose model list is confirmed, with the models the user has not hidden. Before a
 * check succeeds, a list can hold models the installed CLI is too old to run.
 */
const visibleProviders = (
  providers: ReadonlyArray<ServerProvider>,
  { providerModelPreferences }: ServerSettings,
): ReadonlyArray<ServerProvider> =>
  providers
    .filter(
      ({ enabled, status, modelsIncomplete }) =>
        enabled && status === "ready" && modelsIncomplete !== true,
    )
    .map((provider) => {
      const hidden = providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? [];
      return {
        ...provider,
        models: provider.models.filter(({ isCustom, slug }) => isCustom || !hidden.includes(slug)),
      };
    });

function newerSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): ModelSelection | null {
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  const model = provider && resolveNewerModel(selection.model, provider.models);
  return model
    ? normalizeSelectionOptions(
        { ...selection, model: model.slug },
        provider.driver,
        model.capabilities,
      )
    : null;
}

export const sweep = Effect.fn("FollowLatestModels.sweep")(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = path.join((yield* ServerConfig).stateDir, "followed-models.json");

  const current = yield* settings.getSettings;
  if (!current.followLatestModels) {
    // Turning it on again follows every release, not only those since it was turned off.
    yield* fileSystem.remove(statePath, { force: true });
    return;
  }
  const saved = yield* fileSystem.readFileString(statePath).pipe(
    Effect.catchIf(
      ({ reason }) => reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
  );
  const followed: FollowedModels = yield* decodeFollowedModels(saved).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Followed models were unreadable, following every release again", {
        cause,
      }).pipe(Effect.as({})),
    ),
  );
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const providers = visibleProviders(yield* registry.getProviders, current);

  const next: Record<string, Record<string, Array<ThreadId>>> = {};
  const waiting = new Set<ThreadId>();
  for (const [instanceId, releases] of Object.entries(followed)) {
    const models = providers.find((provider) => provider.instanceId === instanceId)?.models ?? [];
    const kept: Record<string, Array<ThreadId>> = (next[instanceId] = {});
    for (const [slug, threadIds] of Object.entries(releases)) {
      // A signed-out, disabled or unchecked provider offers nothing yet, so its threads keep waiting.
      const offered = models.some((model) => model.slug === slug);
      kept[slug] = offered ? [] : [...threadIds];
      if (offered) threadIds.forEach((threadId) => waiting.add(threadId));
    }
  }
  const released = new Set<string>();
  for (const { instanceId, models } of providers) {
    const releases = (next[instanceId] ??= {});
    const known = Object.keys(releases).map((slug) => ({ slug, isCustom: false }));
    for (const { slug } of newestModelByLine(models).values()) {
      // When the newest model is withdrawn, the one before it is not a release.
      if (releases[slug] !== undefined || resolveNewerModel(slug, known)) continue;
      releases[slug] = [];
      released.add(`${instanceId}:${slug}`);
    }
  }
  if (released.size === 0 && waiting.size === 0) return;

  const isNewRelease = ({ instanceId, model }: ModelSelection) =>
    released.has(`${instanceId}:${model}`);
  const newRelease = (selection: ModelSelection | null | undefined) => {
    const newer = selection ? newerSelection(providers, selection) : null;
    return newer && isNewRelease(newer) ? newer : null;
  };
  // A managed policy can lock a default, which must not keep threads from moving.
  const logUnsaved = Effect.catch((cause: unknown) =>
    Effect.logWarning("Default model not moved to the latest model", { cause }),
  );

  for (const key of ["defaultModelSelection", "fallbackModelSelection"] as const) {
    const selection = current[key];
    const newer = newRelease(selection);
    if (!selection || !newer) continue;
    yield* settings
      .updateSettings({ [key]: newer }, (latest: ServerSettings) => {
        const value = latest[key];
        return value !== null && modelSelectionsEqual(value, selection);
      })
      .pipe(Effect.asVoid, logUnsaved);
  }
  for (const [projectId, overrides] of Object.entries(current.projectSettingsOverrides)) {
    const selection = overrides?.defaultModelSelection;
    const newer = newRelease(selection);
    if (!selection || !newer) continue;
    yield* settings
      .updateProjectSettingsOverrides(ProjectId.make(projectId), (latest) =>
        latest?.defaultModelSelection &&
        modelSelectionsEqual(latest.defaultModelSelection, selection)
          ? { ...latest, defaultModelSelection: newer }
          : (latest ?? {}),
      )
      .pipe(Effect.asVoid, logUnsaved);
  }

  const orchestrator = yield* OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const { threads } = yield* orchestrator.getShellSnapshot({
    location: "active",
    ...(released.size === 0 ? { threadIds: [...waiting] } : {}),
  });
  for (const listed of threads) {
    if (isDelegatedAppThread(listed)) continue;
    const newer = newerSelection(providers, listed.modelSelection);
    if (!newer) continue;
    // A waiting thread moved to another line meanwhile was not waiting for that line's release.
    const awaited = followed[newer.instanceId]?.[newer.model]?.includes(listed.id);
    if (!isNewRelease(newer) && !awaited) continue;
    const wait = Effect.sync(() => {
      next[newer.instanceId]?.[newer.model]?.push(listed.id);
    });
    yield* Effect.gen(function* () {
      // Earlier moves take time, so the thread may have started a turn or changed model since.
      const thread = yield* orchestrator.getThreadShell(listed.id);
      if (!thread || !modelSelectionsEqual(thread.modelSelection, listed.modelSelection)) return;
      if (isBusy(thread)) return yield* wait;
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(
          `server:follow-latest-model:${thread.id}:${yield* random.uuidV4()}`,
        ),
        threadId: thread.id,
        modelSelection: newer,
      });
    }).pipe(
      Effect.catchTags({ OrchestratorProviderSelectionBusyError: () => wait }),
      Effect.catch((cause) =>
        Effect.logWarning("Thread not moved to the latest model", { threadId: listed.id, cause }),
      ),
    );
  }

  const contents = yield* encodeFollowedModels(next);
  yield* writeFileStringAtomically({ filePath: statePath, contents });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    // The tick retries threads that were busy.
    yield* Stream.mergeAll(
      [
        Stream.tick("5 minutes"),
        registry.streamChanges.pipe(Stream.map(() => undefined)),
        settings.streamChanges.pipe(Stream.map(() => undefined)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.debounce("2 seconds"),
      Stream.runForEach(() =>
        sweep().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Following the latest models failed", { cause }),
          ),
        ),
      ),
      forkParked,
    );
  }),
);
