import { publicSchedule } from "./t9000-settings.mjs";
import { inventoryEvidence, inventoryRow } from "./inventory-evidence.mjs";
import { deviceEvidence, evidenceRuntime, stateEvidence } from "./state-evidence.mjs";
/** Modified for genomez S1 experimental source preview, 2026-10-18. */
import { createMediaTopology } from "./media-topology.mjs";
import { pilotLog, publicError } from "./pilot-log.mjs";
import { ordinaryPropertyValue } from "./property-value.mjs";
import { onBatteryPower } from "./power.mjs";
import { commandHealth } from "./command-health.mjs";
import { cameraHealth } from "./camera-health.mjs";
import { createDeviceListEvidence } from "./device-list-evidence.mjs";
import { setImmediate } from "node:timers/promises";
import {
  cachedPropertyParamTypes,
  cachedPropertyRowLimit,
  emptyCachedPropertyEvidence,
  formatCachedPropertyEvidence,
  formatCachedParameterShape,
  cachedShapeAllowsProjection,
} from "./cached-property-evidence.mjs";

const listSliceMs = 4;
const hostReplyWaitMs = 8000;
const hostListMaxAgeMs = 120_000;
const inventoryRefreshFailureLogMs = 60_000;
// The host-facing view of a device: identity + capabilities + live property values + a stream path for
// cameras. This is the shape the WS `devices.list` / `device.state` / `device.properties` commands and
// the go2rtc camera registration both read, so a camera is "a device describeDevice gave a `stream`",
// not `deviceClass === "camera"` (the SDK downgrades a camera behind a HomeBase to "other").

export function createDeviceView(ctx, { hostWaitMs = hostReplyWaitMs } = {}) {
  const { eufy } = ctx;
  const { flags, streaming } = ctx.state;
  const retained = new Map();
  const retainedSdkEpochs = new WeakMap();
  const resolving = new Map();
  const projections = new WeakMap();
  const inventoryByRoster = new WeakMap();
  const inventoryBySummary = new WeakMap();
  const recoveredSessionErrors = new WeakSet();
  const deviceListObservations = createDeviceListEvidence();
  let account = eufy.api?.auth?.userId;
  let epoch = 0;
  let listing;
  let hostOperation;
  let rosterSequence = 0;
  let settledRosterSequence = 0;
  let describedRoster;
  let rejectedRoster;
  let mediaScope;
  let mediaGeneration;
  let listSequence = 0;
  let publishedList;
  let inventoryRefresh;
  let nextInventoryRefreshFailureLog = 0;
  const topology = createMediaTopology({
    scope: topologyScope,
    generation: topologyGeneration,
    available: mediaAvailable,
    refresh: () => ctx.deviceList(),
    fallback: legacyMediaTopology,
    conflicts: () => eufy.getInventoryConflicts?.() ?? [],
  });

  function mediaAvailable() {
    return typeof eufy.getInventoryScope === "function" && !flags.stopping && !flags.sessionLost && !flags.recovering;
  }

  /** Raw-roster live-view classification when the validated snapshot cannot bind a camera. */
  async function legacyMediaTopology(sn) {
    const rows = await eufy.getDevices();
    checkAccount();
    if (!mediaAvailable()) return null;
    const cameras = rows.filter((row) => row.sn === sn);
    if (cameras.length !== 1) return null;
    const station = cameras[0].stationSn;
    if (!station || station === sn) return { station: sn, onT9000: false };
    const parents = rows.filter((row) => row.sn === station);
    if (parents.length !== 1) return null;
    return { station, onT9000: /^T9000/i.test(parents[0].model ?? "") };
  }

  /** Drop account-owned model references without letting late lookups repopulate them. */
  function clearDeviceModels() {
    epoch++;
    retained.clear();
    topology.invalidate();
    ctx.clearStorageTelemetry?.();
    ctx.clearCameraHealth?.();
    ctx.recordings?.preempt();
  }

  function checkAccount() {
    const current = eufy.api?.auth?.userId;
    if (current !== account) {
      account = current;
      clearDeviceModels();
    }
  }

  /** Retain the latest live model; overlapping reads share one SDK lookup, later reads still refresh. */
  async function getDevice(sn, reuseModel = false) {
    checkAccount();
    const sdkEpoch = eufy.getInventoryScope?.().epoch;
    const prior = resolving.get(sn);
    if (prior) {
      if (prior.epoch === epoch && prior.sdkEpoch === sdkEpoch && !prior.removed && (reuseModel || !prior.reuseModel))
        return prior.promise;
      await prior.promise.catch(() => {});
      return getDevice(sn, reuseModel);
    }
    const entry = { epoch, sdkEpoch, started: performance.now(), removed: false, reuseModel };
    entry.promise = Promise.resolve()
      .then(() => (reuseModel ? eufy.getDevice(sn, { reuseModel: true }) : eufy.getDevice(sn)))
      .then((dev) => {
        checkAccount();
        if (entry.epoch !== epoch || entry.sdkEpoch !== eufy.getInventoryScope?.().epoch || entry.removed)
          throw new Error("Device lookup superseded");
        retained.set(sn, dev);
        retainedSdkEpochs.set(dev, entry.sdkEpoch);
        return dev;
      })
      .finally(() => {
        if (resolving.get(sn) === entry) resolving.delete(sn);
      });
    resolving.set(sn, entry);
    return entry.promise;
  }

  async function readDeviceProperties(sn, project) {
    const generation = topologyGeneration();
    const pending = resolving.get(sn);
    // Both SDK lookup modes reconcile fresh parameters. A manifest read can share the list's lookup.
    const shared = pending?.epoch === epoch && pending.sdkEpoch === generation.sdkEpoch && !pending.removed;
    const started = shared ? pending.started : performance.now();
    const lookup = shared ? pending.promise : getDevice(sn);
    if (canUseRetained(generation) && currentModel(sn, generation)?.readWithoutRefresh) {
      const dev = await waitForHost(lookup, started);
      if (dev) return project(dev);
      const cached = canUseRetained(generation) && currentModel(sn, generation);
      if (cached?.readWithoutRefresh) {
        const result = cached.readWithoutRefresh(() => project(cached));
        void lookup.catch((error) => recoverLateSession(error, generation));
        return result;
      }
    }
    return project(await lookup);
  }

  /** Share one current roster across a list operation and retire models no longer present. */
  function listDevices(observation, maxAgeMs = Infinity) {
    const generation = topologyGeneration();
    const started = performance.now();
    if (listing?.generation === generation && started - listing.started <= maxAgeMs) {
      observation?.rosterSource("shared_listing");
      return listing;
    }
    observation?.rosterSource("fresh_sdk");
    const entry = { generation, started, sequence: ++rosterSequence };
    entry.promise = Promise.resolve()
      .then(async () => {
        if (typeof eufy.getDevicesWithInventory !== "function") return eufy.getDevices();
        const snapshot = await eufy.getDevicesWithInventory();
        inventoryByRoster.set(snapshot.devices, inventoryEvidence(snapshot.inventoryEvidence, snapshot.devices));
        return snapshot.devices;
      })
      .then((devices) => {
        if (generation !== topologyGeneration() || entry.sequence < settledRosterSequence)
          throw new Error("Device list superseded");
        const present = new Set(devices.map((dev) => dev.sn));
        ctx.syncStorageTelemetryDevices?.(devices);
        ctx.syncCameraHealthDevices?.(devices);
        for (const sn of retained.keys()) if (!present.has(sn)) retained.delete(sn);
        for (const [sn, pending] of resolving) if (!present.has(sn)) pending.removed = true;
        settledRosterSequence = entry.sequence;
        rejectedRoster = undefined;
        return devices;
      })
      .catch((error) => {
        if (generation === topologyGeneration() && entry.sequence >= settledRosterSequence) {
          settledRosterSequence = entry.sequence;
          rejectedRoster = generation;
        }
        throw error;
      })
      .finally(() => {
        if (listing === entry) listing = undefined;
      });
    listing = entry;
    return entry;
  }

  /**
   * Build the host-facing summary of one device: identity + capabilities + a stream path for a camera.
   *
   * `name` is the owner's device name (falling back to the product name when unnamed), `model` is the
   * T-code, `modelName` is the product. A host shows `name` as the device name and `model`/`modelName`
   * as its model — no cross-referencing the device list.
   */
  /** The camera's channel on its station, from the same roster used for this description. */
  function channelOf(record) {
    const raw = record?.raw?.device_channel;
    const n = Number(raw);
    return raw !== undefined && raw !== null && Number.isInteger(n) ? n : null;
  }

  async function describeDevice(sn) {
    const devices = await listDevices().promise;
    const record = devices.find((dev) => dev.sn === sn);
    if (!record) throw new Error("Device is not listed");
    return projectRecord(record, await getDevice(record.sn));
  }

  function modelProjection(dev) {
    const revision = dev.projectionRevision;
    const cached = projections.get(dev);
    if (revision !== undefined && cached?.revision === revision) return cached;
    const projection = { revision, manifest: dev.describe() };
    if (revision !== undefined) projections.set(dev, projection);
    return projection;
  }

  function projectRecord(record, dev, cachedOnly = false) {
    const projection = modelProjection(dev);
    const m = projection.manifest;
    const isCamera = m.capabilities.includes("camera") || m.capabilities.includes("video");
    const storageTelemetry = cachedOnly
      ? ctx.storageTelemetryFor?.(record, dev, { cachedOnly })
      : ctx.storageTelemetryFor?.(record, dev);
    const lastSeenMs = lastSeen(m.sn);
    let health;
    let connectivity;
    try {
      health = commandHealth(eufy.propertyCommandHealth?.(m.sn, "light"));
    } catch {
      // Optional cached health must not break the ordinary device snapshot.
    }
    if (isCamera) {
      try {
        connectivity = cameraHealth(eufy.cameraHealth?.(m.sn));
        if (connectivity && !cachedOnly) ctx.recordCameraHealth?.(m.sn, connectivity);
      } catch {
        // Optional cached health must not break the ordinary device snapshot.
      }
    }
    let values = projection.values;
    if (values) {
      dev.refreshPropertiesIfStale?.();
    } else {
      values = {
        state: propertyState(dev),
        decoded: decodedReadings(dev, m),
        properties: decodedProperties(dev, m),
      };
      projection.values = values;
    }
    const { state } = values;
    return {
      sn: m.sn,
      // The station this device hangs off and its channel there (null for a station itself / unknown).
      stationSn: dev.stationSn ?? m.stationSn ?? null,
      channel: channelOf(record),
      name: m.name, // owner's device name (e.g. "Dining room"), from device_name
      model: m.model || m.modelName, // T-code (e.g. "T8410"); product name as fallback
      modelName: m.modelName, // product display name (e.g. "Indoor Cam Pan & Tilt")
      codec: m.codec,
      firmwareVersion: firmwareVersion(dev),
      ...(storageTelemetry ? { storageTelemetry } : {}),
      ...(health ? { commandHealth: health } : {}),
      ...(connectivity ? { cameraHealth: connectivity } : {}),
      ...(lastSeenMs === undefined ? {} : { lastSeenMs }),
      capabilities: m.capabilities,
      ...(typeof eufy.getStateEvidence === "function"
        ? {
            stateEvidence: deviceEvidence(eufy, m.sn, state),
          }
        : {}),
      state, // stored SDK values retained for existing consumers
      ...values.decoded,
      decodedProperties: values.properties,
      stream: isCamera ? `/stream/${m.sn}` : undefined,
      streaming: isCamera ? streaming.has(m.sn) : undefined, // live P2P feed active right now?
      // Share the SDK media budget's hardware classification, independent of a level/charging reading.
      power: isCamera ? (onBatteryPower(m.model, m.capabilities) ? "battery" : "wired") : undefined,
      canReboot:
        m.codec === "station" &&
        dev.canReboot !== false &&
        !String(m.model ?? "")
          .toUpperCase()
          .startsWith("T9000"), // HomeBase-only; drives a Reboot button in HA
    };
  }

  /** Cached device-report time only; never infer reachability or command admission from its age. */
  function lastSeen(sn) {
    try {
      const value = eufy.deviceState?.(sn)?.lastSeenMs;
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    } catch {
      // Optional cached liveness cannot break ordinary state or expose exception payloads.
      return undefined;
    }
  }

  /** SDK Info is resolved roster metadata, not a wire read or an action. */
  function firmwareVersion(dev) {
    try {
      const value = dev.info?.()?.firmwareVersion;
      if (typeof value !== "string") return null;
      const version = value.trim();
      return version.length <= 64 && /^[A-Za-z0-9._+-]+$/.test(version) && /[0-9]/.test(version) ? version : null;
    } catch {
      // Optional metadata cannot break ordinary state; never expose exception payloads.
      return null;
    }
  }

  /** Live property values as a flat `{ name: value }` map (reading schedules a background refresh). */
  function propertyState(dev) {
    const out = {};
    for (const [name, { value }] of Object.entries(dev.getProperties())) addPropertyState(out, name, value);
    return out;
  }

  function addPropertyState(out, name, value) {
    if (["lightScheduleConfig", "motionActivateLight", "unknown_1421", "unknown_1422"].includes(name)) return;
    out[name] =
      name === "lightSchedule"
        ? JSON.stringify(publicSchedule(value))
        : name === "motionLightEnabled" && typeof value !== "boolean"
          ? null
          : value;
  }

  /** Read only the getters named by the SDK manifest; never invoke an action or setter. */
  function decodedReadings(dev, manifest) {
    const errors = [];
    const decodedState = Object.fromEntries(
      (manifest.details ?? []).map((cap) => {
        const surface = dev[cap.accessor]?.();
        return [
          cap.accessor,
          Object.fromEntries(
            cap.reads.map((read) => {
              let value;
              try {
                value = surface?.[read.accessor];
                if (cap.accessor === "light" && read.accessor === "lightSchedule") {
                  const entries = publicSchedule(value);
                  value = entries === null ? null : JSON.stringify(entries);
                }
                if (
                  value != null &&
                  typeof value !== "string" &&
                  typeof value !== "boolean" &&
                  !(typeof value === "number" && Number.isFinite(value))
                ) {
                  errors.push({
                    capability: cap.accessor,
                    accessor: read.accessor,
                    error: "non_scalar",
                  });
                  value = undefined;
                }
              } catch {
                // Keep raw state available if an optional decoder fails. Never expose exception data.
                errors.push({
                  capability: cap.accessor,
                  accessor: read.accessor,
                  error: "read_failed",
                });
              }
              return [read.accessor, value ?? null];
            }),
          ),
        ];
      }),
    );
    return {
      decodedState,
      ...(errors.length ? { decodedErrors: errors } : {}),
    };
  }

  /** Keep the SDK's read metadata and capability namespaces, without re-deriving a second schema. */
  function decodedProperties(dev, manifest = dev.describe()) {
    const reportedByName = new Map();
    for (const spec of dev.properties ?? []) if (!reportedByName.has(spec.name)) reportedByName.set(spec.name, spec);
    const writeOnly = new Map();
    for (const spec of dev.writeOnlySettings ?? []) {
      if (!Number.isInteger(spec.paramType)) continue;
      const type = reportedByName.get(spec.name)?.paramType;
      if (type === spec.paramType) writeOnly.set(spec.name, type);
    }
    return {
      bound: manifest.bound,
      details: (manifest.details ?? []).map(({ capability, accessor, reads, actions, undescribedActions }) => ({
        capability,
        accessor,
        reads: (reads ?? []).map((read) => {
          return writeOnly.has(read.property) ? { ...read, writable: true } : read;
        }),
        actions,
        undescribedActions,
      })),
    };
  }

  /** Validate typed event values against retained schemas, without substituting cached model state. */
  function propertyEvent(payload) {
    checkAccount();
    const dev = retained.get(payload?.deviceSn);
    if (!dev) return undefined;
    const property = payload?.property;
    const projection = modelProjection(dev);
    if (!projection.events) {
      const events = new Map();
      for (const spec of dev.properties ?? []) {
        if (!events.has(spec.name)) events.set(spec.name, { raw: spec, reads: [] });
      }
      for (const cap of projection.manifest.details ?? []) {
        for (const read of cap.reads ?? []) {
          if (!events.has(read.property)) events.set(read.property, { reads: [] });
          events.get(read.property).reads.push(read);
        }
      }
      projection.events = events;
    }
    const schema = projection.events.get(property);
    if (!schema) return undefined;
    const { raw, reads } = schema;
    if (!raw && !reads.length) return undefined;
    // Announcements are already decoded by the SDK. Consult metadata only: a bound getter
    // here could schedule a refresh or substitute an older retained model's value.
    let value = null;
    if (reads.length === 1 && !raw?.unexposed) {
      const read = reads[0];
      if (read.kind === "enum" && Array.isArray(read.values)) {
        value = read.values.includes(payload.value) ? payload.value : null;
      } else {
        value = ordinaryPropertyValue({ type: read.type }, payload.value);
      }
    } else if (!reads.length) {
      value = ordinaryPropertyValue(raw, payload.value);
    }
    // A flat event cannot identify one of multiple capability reads for the same property.
    // Invalidate ambiguity instead of choosing a capability by iteration order.
    if (["lightScheduleConfig", "motionActivateLight", "unknown_1421", "unknown_1422"].includes(property)) value = null;
    if (property === "lightSchedule") {
      const entries = publicSchedule(value);
      value = entries === null ? null : JSON.stringify(entries);
    }
    const evidence = payload.evidence ? stateEvidence(payload.evidence, evidenceRuntime(eufy)) : null;
    // An unprojectable event invalidates the snapshot. Omitting value makes HA
    // refresh all decoded reads, including the sibling motion-light settings.
    return {
      deviceSn: payload.deviceSn,
      property,
      ...(value !== null || property === "viewMode" ? { value } : {}),
      ...(evidence ? { evidence } : {}),
    };
  }

  /** Anonymous cache-only snapshot of already retained camera models; never warm or await a cache. */
  function cachedPropertyEvidence() {
    checkAccount();
    const flags = ctx.state.flags;
    if (!account) return emptyCachedPropertyEvidence("account-unavailable");
    if (flags.sessionLost) return emptyCachedPropertyEvidence("session-unavailable");
    if (flags.stopping || flags.ready !== true) return emptyCachedPropertyEvidence("not-ready");
    if (typeof eufy.getCachedDeviceContext !== "function") return emptyCachedPropertyEvidence("api-unavailable");
    const snapshotEpoch = epoch;
    const out = emptyCachedPropertyEvidence("cached");
    out.retained = retained.size;
    for (const [sn, dev] of retained) {
      const pending = resolving.get(sn);
      if (pending) {
        out.pending++;
        continue;
      }
      try {
        const manifest = dev.describe();
        if (!(manifest.capabilities ?? []).some((cap) => cap === "camera" || cap === "video")) {
          out.nonCamera++;
          continue;
        }
        if (typeof dev.getCachedParameterShape !== "function") {
          out.skipped++;
          if (out.returned < cachedPropertyRowLimit) {
            out.rows.push({
              ordinal: out.returned + 1,
              status: "api-unavailable",
            });
            out.returned++;
          } else out.truncated++;
          continue;
        }
        const structure = formatCachedParameterShape(dev.getCachedParameterShape(2731));
        if (!structure) {
          out.skipped++;
          continue;
        }
        if (structure.status === "unsupported-binding") {
          out.nonSecurity++;
          continue;
        }
        if (!cachedShapeAllowsProjection(structure)) {
          if (out.returned === cachedPropertyRowLimit) {
            out.truncated++;
          } else {
            out.rows.push({
              ordinal: out.returned + 1,
              status: "shape-only",
              structure,
            });
            out.returned++;
          }
          continue;
        }
        if (typeof dev.getCachedEvidence !== "function") {
          out.skipped++;
          if (out.returned < cachedPropertyRowLimit) {
            out.rows.push({
              ordinal: out.returned + 1,
              status: "api-unavailable",
            });
            out.returned++;
          } else out.truncated++;
          continue;
        }
        const evidence = dev.getCachedEvidence(cachedPropertyParamTypes);
        if (evidence.namespace !== "security") {
          out.nonSecurity++;
          continue;
        }
        if (out.returned === cachedPropertyRowLimit) {
          out.truncated++;
          continue;
        }
        const context = eufy.getCachedDeviceContext({
          sn: dev.sn,
          stationSn: dev.stationSn,
        });
        out.rows.push(formatCachedPropertyEvidence(evidence, context, out.returned + 1, structure));
        out.returned++;
      } catch {
        out.skipped++;
      }
    }
    checkAccount();
    if (epoch !== snapshotEpoch) return emptyCachedPropertyEvidence("scope-changed");
    if (!account) return emptyCachedPropertyEvidence("account-unavailable");
    if (flags.sessionLost) return emptyCachedPropertyEvidence("session-unavailable");
    if (flags.stopping || flags.ready !== true) return emptyCachedPropertyEvidence("not-ready");
    return out;
  }

  /**
   * The device's property manifest — the host-relevant half of each PropertySpec, so a frontend can
   * build the right entity (writable bool → switch, enum → select, number → number, else sensor)
   * without knowing eufy wire ids. Wire-only fields (paramType, decode, aliases) are omitted.
   */
  function propertySpecs(dev) {
    const reported = (dev.properties ?? []).map((p) => ({
      name: p.name,
      type: p.type, // "bool" | "number" | "string" | "enum"
      unit: p.unit, // "%", "°C", "dBm", …
      kind: p.kind, // percent | celsius | dbm | seconds | …
      min: p.min,
      max: p.max,
      step: p.step,
      writable: p.writable, // a setter exists (device.set accepts it)
      ...(p.boundedStateWrites === true ? { boundedStateWrites: true } : {}),
      enumValues: p.enumValues, // { raw: label } for enums
      description: p.description,
      // Keep diagnostics identifiable to consumers without publishing their payloads as state.
      raw: p.raw,
      unexposed: p.unexposed,
    }));
    // Write-only settings a device ACCEPTS but never reports back (e.g. a HomeBase's alarm volume). They
    // are not in `dev.properties` — that manifest is what the device reports — so a host would otherwise
    // never learn the control exists. Marked `writeOnly` so a frontend shows an optimistic control
    // (the device won't confirm the value) and drives it through the same `device.set` path.
    // A device can declare a write-only setting whose name a reported property already carries (a
    // doorbell reports `ringtoneVolume` AND accepts a write-only one). The reported spec wins — it has a
    // live value — so a write-only is added only when the name is new, or a host builds two entities
    // with the same unique id.
    const reportedNames = new Set(reported.map((p) => p.name));
    const writeOnly = (dev.writeOnlySettings ?? [])
      .filter((p) => !reportedNames.has(p.name))
      .map((p) => ({
        name: p.name,
        type: p.type,
        unit: p.unit,
        kind: p.kind,
        writable: true,
        writeOnly: true,
        min: p.min,
        max: p.max,
        step: p.step,
        enumValues: p.enumValues,
        description: p.description,
      }));
    return [...reported, ...writeOnly];
  }

  /** Refresh skipped recordings enrollment once for the current roster in this connection. */
  function queueInventoryRefresh(previous, current) {
    if (
      !ctx.recordings ||
      ctx.state.flags.stopping ||
      previous.epoch !== current.epoch ||
      previous.sdkScope?.epoch !== current.sdkScope?.epoch ||
      current === publishedList?.scope ||
      current === inventoryRefresh?.scope
    )
      return;
    const refresh = { scope: current };
    inventoryRefresh = refresh;
    void setImmediate()
      .then(() => {
        if (inventoryRefresh !== refresh || ctx.state.flags.stopping) return;
        const latest = topologyScope();
        if (
          latest === publishedList?.scope ||
          latest.epoch !== current.epoch ||
          latest.sdkScope?.epoch !== current.sdkScope?.epoch
        )
          return;
        refresh.scope = latest;
        return deviceList({ followup: refresh });
      })
      .catch(() => {
        if (flags.stopping || inventoryRefresh !== refresh) return;
        const latest = topologyScope();
        const now = performance.now();
        if (
          now >= nextInventoryRefreshFailureLog &&
          refresh.scope.epoch === latest.epoch &&
          refresh.scope.sdkScope?.epoch === latest.sdkScope?.epoch &&
          (!refresh.capturedScope || refresh.capturedScope === latest) &&
          (refresh.sequence ?? listSequence) >= (publishedList?.sequence ?? 0)
        ) {
          nextInventoryRefreshFailureLog = now + inventoryRefreshFailureLogMs;
          pilotLog("recordings_inventory_refresh_failed");
        }
      })
      .finally(() => {
        if (inventoryRefresh === refresh) inventoryRefresh = undefined;
      });
  }

  function canUseRetained(generation) {
    return mediaAvailable() && generation === topologyGeneration() && generation !== rejectedRoster && !!account;
  }

  function currentModel(sn, generation) {
    const dev = retained.get(sn);
    return dev && retainedSdkEpochs.get(dev) === generation.sdkEpoch ? dev : undefined;
  }

  function projectRetained(record, generation) {
    const dev = currentModel(record.sn, generation);
    return dev?.readWithoutRefresh?.(() => projectRecord(record, dev, true));
  }

  function canUseRetainedRoster(generation) {
    return (
      canUseRetained(generation) &&
      generation === describedRoster?.generation &&
      typeof eufy.getInventorySnapshot === "function"
    );
  }

  function retainedRoster(generation) {
    const snapshot = eufy.getInventorySnapshot();
    const evidence = inventoryEvidence(snapshot.inventoryEvidence, snapshot.devices);
    if (!evidence || !snapshot.devices.length) return undefined;
    const summaries = [];
    const rows = [];
    for (const record of snapshot.devices) {
      const error = describedRoster.rows.get(record.sn);
      if (error === undefined) return undefined;
      try {
        let summary;
        try {
          summary = projectRetained(record, generation);
        } catch (projectionError) {
          // Keep serving the saved error row when the live projection fails.
          if (!error) throw projectionError;
        }
        summary ??= error ? { sn: record.sn, error } : undefined;
        if (!summary) return undefined;
        const observedAt = evidence.rows[summary.sn]?.lastSuccessfulObservationMs ?? null;
        summaries.push(summary);
        rows.push([summary.sn, { quality: "retained", lastSuccessfulObservationMs: observedAt }]);
      } catch {
        return undefined;
      }
    }
    return attachInventoryEvidence(summaries, { ...evidence, quality: "retained", rows: Object.fromEntries(rows) });
  }

  function recoverLateSession(error, generation) {
    if (
      error?.name === "SessionExpiredError" &&
      generation === topologyGeneration() &&
      !flags.stopping &&
      !recoveredSessionErrors.has(error)
    ) {
      recoveredSessionErrors.add(error);
      ctx.maybeRecoverSession?.(error);
    }
  }

  async function waitForHost(result, started) {
    const remaining = hostWaitMs - (performance.now() - started);
    let timer;
    const deadline =
      remaining <= 0
        ? Promise.resolve()
        : new Promise((resolve) => {
            timer = setTimeout(resolve, Math.ceil(remaining));
            timer.unref?.();
          });
    try {
      return await Promise.race([result, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** A websocket deadline leaves the shared authoritative list running through publication. */
  function getHostOperation() {
    const generation = topologyGeneration();
    if (hostOperation?.generation === generation && performance.now() - hostOperation.started <= hostListMaxAgeMs)
      return hostOperation;

    const observation = deviceListObservations.start();
    const entry = listDevices(observation, hostListMaxAgeMs);
    const operation = { generation, entry, started: entry.started };
    hostOperation = operation;
    const noteSessionError = (error) => {
      if (error?.name !== "SessionExpiredError" || operation.sessionError) return;
      operation.sessionError = error;
      if (operation.fallbackLogged) recoverLateSession(error, generation);
    };
    operation.result = completeDeviceList(entry, observation, undefined, noteSessionError)
      .catch((error) => {
        noteSessionError(error);
        throw error;
      })
      .finally(() => {
        if (hostOperation === operation) hostOperation = undefined;
      });
    return operation;
  }

  async function hostDeviceList() {
    const previous = hostOperation;
    const operation = getHostOperation();
    const { generation, result, started } = operation;
    let summaries;
    if (canUseRetainedRoster(generation)) {
      summaries = await waitForHost(result, started);
      if (!summaries && hostOperation === operation && canUseRetainedRoster(generation)) {
        const cached = retainedRoster(generation);
        if (cached) {
          deviceListObservations.retainedFallback();
          if (!operation.fallbackLogged) {
            operation.fallbackLogged = true;
            pilotLog("devices_list_retained_fallback");
            recoverLateSession(operation.sessionError, generation);
          }
          return cached;
        }
      }
    }
    summaries ??= await result;
    if (previous !== operation) return summaries;
    const devices = await operation.entry.promise;
    if (generation !== topologyGeneration()) throw new Error("Device list superseded");
    const current = devices.map((record, index) => {
      const summary = summaries[index];
      const dev = currentModel(record.sn, generation);
      if (!dev) return summary.error ? { ...summary } : { sn: record.sn, error: "Operation failed" };
      try {
        const read = () => projectRecord(record, dev, true);
        return dev.readWithoutRefresh ? dev.readWithoutRefresh(read) : read();
      } catch (error) {
        return summary.error ? { ...summary } : { sn: record.sn, error: publicError(error) };
      }
    });
    return attachInventoryEvidence(current, inventoryBySummary.get(summaries));
  }

  async function deviceList({ host = false, followup } = {}) {
    if (host) return hostDeviceList();
    const observation = deviceListObservations.start();
    return completeDeviceList(listDevices(observation), observation, followup);
  }

  function attachInventoryEvidence(summaries, evidence) {
    if (!evidence) return summaries;
    inventoryBySummary.set(summaries, evidence);
    for (const summary of summaries) {
      const row = inventoryRow(evidence.rows[summary.sn]);
      if (row) summary.inventoryEvidence = row;
    }
    return summaries;
  }

  async function completeDeviceList(entry, observation, followup, onDescriptionError) {
    const sequence = ++listSequence;
    if (followup) followup.sequence = sequence;
    try {
      const devices = await entry.promise;
      observation.rosterSettled();
      const capturedScope = topologyScope();
      if (followup) followup.capturedScope = capturedScope;
      observation.beginDescriptions(devices.length);
      let projectionMs = 0;
      let nextSlice;
      const summaries = await Promise.all(
        devices.map(async (record) => {
          const finishDescription = observation.startDescription();
          try {
            const dev = await getDevice(record.sn, true);
            while (projectionMs >= listSliceMs) {
              nextSlice ??= setImmediate().then(() => {
                projectionMs = 0;
                nextSlice = undefined;
              });
              await nextSlice;
            }
            const started = performance.now();
            try {
              const summary = projectRecord(record, dev);
              finishDescription(false);
              return summary;
            } finally {
              projectionMs += performance.now() - started;
            }
          } catch (error) {
            finishDescription(true);
            onDescriptionError?.(error);
            return { sn: record.sn, error: publicError(error) };
          }
        }),
      );
      const evidence = inventoryByRoster.get(devices);
      attachInventoryEvidence(summaries, evidence);
      observation.descriptionsSettled();
      let currentScope = topologyScope();
      if (currentScope === capturedScope && sequence >= (publishedList?.sequence ?? 0)) {
        publishedList = { sequence, scope: capturedScope };
        const records = devices.map((record, index) => ({
          sn: record.sn,
          stationSn: record.stationSn ?? record.sn,
          model: record.model,
          name: summaries[index].name,
          isCamera: !!summaries[index].stream,
          channel: record.raw?.device_channel,
        }));
        if (ctx.recordings) {
          await ctx.recordings.syncInventory(records);
          currentScope = topologyScope();
        }
        if (currentScope === capturedScope && sequence === publishedList.sequence) {
          topology.publish(
            summaries.map((summary, index) => ({
              sn: summary.sn,
              stationSn: summary.stationSn,
              stream: summary.stream,
              error: !!summary.error,
              capabilities: summary.capabilities,
              inventoryStationSn: records[index].stationSn,
              inventoryModel: records[index].model,
              channel: records[index].channel,
            })),
            retained,
            capturedScope,
          );
        }
      }
      if (currentScope !== capturedScope) queueInventoryRefresh(capturedScope, currentScope);
      if (
        entry.sequence === settledRosterSequence &&
        entry.generation === topologyGeneration() &&
        evidence &&
        evidence.quality !== "retained"
      ) {
        describedRoster = {
          generation: entry.generation,
          rows: new Map(summaries.map(({ sn, error }) => [sn, error ?? null])),
        };
      }
      observation.finish();
      return summaries;
    } catch (error) {
      observation.finish(true);
      throw error;
    }
  }

  function topologyScope() {
    checkAccount();
    const sdkScope = eufy.getInventoryScope?.();
    if (!mediaScope || mediaScope.epoch !== epoch || mediaScope.sdkScope !== sdkScope) mediaScope = { epoch, sdkScope };
    return mediaScope;
  }

  function topologyGeneration() {
    checkAccount();
    const sdkEpoch = eufy.getInventoryScope?.().epoch;
    if (!mediaGeneration || mediaGeneration.epoch !== epoch || mediaGeneration.sdkEpoch !== sdkEpoch) {
      mediaGeneration = { epoch, sdkEpoch };
      describedRoster = undefined;
    }
    return mediaGeneration;
  }

  return {
    getDevice,
    readDeviceProperties,
    getCachedStationSn(sn) {
      checkAccount();
      return retained.get(sn)?.stationSn;
    },
    clearDeviceModels,
    describeDevice,
    propertyState,
    propertyEvent,
    cachedPropertyEvidence,
    propertySpecs,
    decodedProperties,
    deviceList,
    getInventoryEvidence: (devices) => inventoryBySummary.get(devices) ?? null,
    getDeviceListEvidence: deviceListObservations.getEvidence,
    resolveMediaTopology: topology.resolve,
    topologySnapshotDiagnostics: topology.diagnostics,
  };
}
