import { createT9000Settings } from "./t9000-settings.mjs";
import { guardConfirmationCapability, guardConfirmation, guardRuntimeAdvertisement } from "./guard-confirmation.mjs";
import { stateEvidenceCapability } from "./state-evidence.mjs";
/** Modified for genomez S1 experimental source preview, 2026-10-18. */
import { redactSecrets } from "./redact.mjs";
import { pilotLog, publicError, commandFailureEvent } from "./pilot-log.mjs";
// The WebSocket control plane: state, events, and auth over one socket. Attaches to the shared HTTP
// server so a client can reach /ws to drive 2FA/captcha before the bridge is authenticated. Owns the
// client set and the two fan-out helpers (`send`, `broadcast`) that the rest of the bridge publishes
// through — returned so server.mjs can hang them on ctx for auth.mjs / boot.mjs / http-routes.mjs.
import { WebSocketServer } from "ws";
import { CompositeWriteSupersededError, listLightEffects } from "@mega-yfue/eufy-sdk";
import { SOLIX_CONTROLS, SOLIX_DISABLED } from "./solix.mjs";
import { WEBRTC_ERRORS } from "./webrtc-relay.mjs";
import { createBoundedStateWrites, boundedStateWritesCapability } from "./bounded-state-writes.mjs";
import { createLightConfirmations, lateContraryEffectsCapability } from "./late-contrary-effects.mjs";
import { createRequestEvidence } from "./request-evidence.mjs";
import { failure as recordingsFailure } from "./recordings-policy.mjs";

const LENS_ZOOM_MODELS = new Set(["T8425", "T8416", "T8170"]);

// Commands that require an authenticated eufy session — gated in one place before dispatch. (auth.* and
// solix.* run before this gate, so a client can drive 2FA/captcha and Solix while eufy is still pending.)
const AUTHED_COMMANDS = new Set([
  "devices.list",
  "device.state",
  "device.query",
  "light.setSchedule",
  "doorbell.quickResponses",
  "doorbell.playQuickResponse",
  "device.properties",
  "device.set",
  "device.action",
  "device.reboot",
  "event.refresh",
  "light.effects",
  "config.get",
  "config.set",
  "stream.start",
  "stream.stop",
]);

export function createWsServer(ctx, httpServer, { allowCommand, requestClocks } = {}) {
  const { cfg, eufy, SCHEMA_VERSION, dbg } = ctx;
  const { flags, clients } = ctx.state;
  const requests = createRequestEvidence(requestClocks);
  const settings = createT9000Settings({
    getDevice: (sn) => ctx.getDevice?.(sn) ?? eufy.getDevice(sn),
  });
  const bounded = createBoundedStateWrites({
    eufy,
    available: () => flags.ready && !flags.sessionLost && !flags.stopping && !ctx.authPolicy?.blocked,
  });
  const confirmations = createLightConfirmations({
    eufy,
    available: () => flags.ready && !flags.sessionLost && !flags.stopping && !ctx.authPolicy?.blocked,
  });

  const send = (ws, obj, rawPayload = false) => {
    if (ws.readyState === ws.OPEN) ws.send(rawPayload ? JSON.stringify(obj) : redactSecrets(JSON.stringify(obj)));
  };
  const broadcast = (obj) => {
    if (ctx.filterBroadcast && !ctx.filterBroadcast(obj)) return;
    const s = redactSecrets(JSON.stringify(obj));
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(s);
  };

  // The smart-light effect gallery is account-wide and costs several HTTP round-trips to enumerate,
  // so fetch it once and cache it (a client can force a refresh with `{ refresh: true }`).
  let effectsCache = null;

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  let connectionOrdinal = 0;
  const requestSources = new WeakMap();
  wss.on("connection", (ws, request) => {
    const address = request?.socket?.remoteAddress ?? "";
    const source = Object.freeze({
      connection: (connectionOrdinal = (connectionOrdinal % Number.MAX_SAFE_INTEGER) + 1),
      locality: address === "::1" || /^(?:::ffff:)?127\./.test(address) ? "local" : "remote",
      client: request?.headers?.["x-eufy-client"] === "ha-integration" ? "ha-integration" : "unknown",
    });
    requestSources.set(ws, source);
    clients.add(ws);
    // On connect, tell the client the schema AND the current auth state, so a frontend knows immediately
    // whether it must drive a 2FA/captcha step before anything else works.
    send(ws, {
      event: "hello",
      schemaVersion: SCHEMA_VERSION,
      ...guardRuntimeAdvertisement(eufy),
      ...(typeof eufy.setGuardModeWithReceipt === "function" ? { guardConfirmation: guardConfirmationCapability } : {}),
      ...(typeof eufy.getStateEvidenceScope === "function" ? { stateEvidence: stateEvidenceCapability } : {}),
      auth: ctx.authStatus(),
      webrtcRelay: Boolean(ctx.webrtcRelay),
      ...(ctx.recordings ? { recordings: ctx.recordings.capability() } : {}),
      ...(typeof eufy.setPropertyWithReceipt === "function"
        ? { boundedStateWrites: boundedStateWritesCapability }
        : {}),
      ...(typeof eufy.confirmLateContraryEffect === "function"
        ? { lateContraryEffects: lateContraryEffectsCapability }
        : {}),
    });
    ws.on("close", () => {
      bounded.ownerLost(ws);
      confirmations.ownerLost(ws);
      ctx.webrtcRelay?.ownerLost(ws);
      ctx.recordings?.ownerLost(ws);
      clients.delete(ws);
    });
    ws.on("message", (raw) => handleMessage(ws, raw).catch((e) => pilotLog("ws_server_1")));
  });

  async function handleMessage(ws, raw) {
    const finish = requests.begin();
    let method = "other";
    let outcome = "handler_failed";
    let socketOpenAtReply = null;
    let replyFailed = false;
    const replySend = (socket, response, rawPayload = false) => {
      socketOpenAtReply = socket.readyState === socket.OPEN;
      outcome = response.ok === false ? "failed" : "success";
      if (
        response.receipt &&
        !["acknowledged", "pending_accepted"].includes(response.receipt.status) &&
        !(response.receipt.status === "superseded_before_send" && response.receipt.sendAttempted === false)
      )
        outcome = "failed";
      try {
        return send(socket, response, rawPayload);
      } catch (error) {
        replyFailed = true;
        throw error;
      }
    };
    try {
      return await dispatchMessage(ws, raw, replySend, (cmd) => {
        method = cmd;
      });
    } finally {
      finish(method, replyFailed ? "reply_failed" : outcome, socketOpenAtReply);
    }
  }

  async function dispatchMessage(ws, raw, send, observeMethod) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { ok: false, error: "bad json" });
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return send(ws, { ok: false, error: "bad json" });
    const { id, cmd } = msg;
    observeMethod(cmd);
    if (typeof cmd === "string" && cmd.startsWith("recordings.") && cmd !== "recordings.test_playback_models") {
      const safeId =
        Number.isSafeInteger(id) || (typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ? id : null;
      try {
        if (allowCommand && !allowCommand(msg)) throw recordingsFailure("invalid");
        if (!ctx.recordings) throw recordingsFailure("unsupported");
        let recordings;
        switch (cmd) {
          case "recordings.set_pacing":
            recordings = ctx.recordings.setPacing(msg);
            break;
          case "recordings.test_reread":
            recordings = ctx.recordings.testReread(msg);
            break;
          case "recordings.diagnostics":
            recordings = ctx.recordings.diagnostics(msg);
            break;
          case "recordings.cameras":
            recordings = ctx.recordings.cameras(msg);
            break;
          case "recordings.catalog":
            recordings = ctx.recordings.catalog(ws, msg);
            break;
          case "recordings.clip_prepare":
            recordings = ctx.recordings.clipPrepare(msg, requestSources.get(ws));
            break;
          case "recordings.playback_open":
            recordings = ctx.recordings.playbackOpen(ws, msg, requestSources.get(ws));
            break;
          case "recordings.playback_status":
            recordings = ctx.recordings.playbackStatus(ws, msg);
            break;
          case "recordings.playback_renew":
            recordings = ctx.recordings.playbackStatus(ws, msg, true);
            break;
          case "recordings.playback_release":
            recordings = ctx.recordings.playbackRelease(ws, msg);
            break;
          case "recordings.clip_status":
            recordings = ctx.recordings.clipStatus(msg);
            break;
          case "recordings.clip_cancel":
            recordings = await ctx.recordings.clipCancel(msg);
            break;
          case "recordings.cover":
            recordings = await ctx.recordings.cover(ws, msg);
            break;
          default:
            throw recordingsFailure("invalid");
        }
        return send(ws, { id: safeId, ok: true, recordings, ...(recordings.clip ? { clip: recordings.clip } : {}) });
      } catch (error) {
        const code = [
          "recordings_disabled",
          "recordings_unsupported",
          "recordings_invalid",
          "recordings_not_found",
          "recordings_scope_invalid",
          "recordings_store_unavailable",
        ].includes(error?.code)
          ? error.code
          : "recordings_store_unavailable";
        return send(ws, { id: safeId, ok: false, code, error: "Recordings unavailable" });
      }
    }
    if (
      [
        "light.setSchedule",
        "doorbell.playQuickResponse",
        "device.set",
        "device.action",
        "device.reboot",
        "device.confirmLight",
        "stream.start",
        "webrtc.open",
        "event.refresh",
      ].includes(cmd)
    )
      ctx.recordings?.preempt();
    if (cmd === "device.confirmLight") {
      const safeId =
        Number.isSafeInteger(id) || (typeof id === "string" && id.length > 0 && id.length <= 128) ? id : undefined;
      try {
        if (allowCommand && !allowCommand(msg)) throw { code: "light_confirmation_invalid" };
        let reason;
        const confirmation = await confirmations.execute(ws, msg, (failureReason) => (reason = failureReason));
        ctx.recordLightConfirmation?.("completed", reason);
        pilotLog("light_confirmation_completed", reason);
        return send(ws, { id: safeId, ok: true, confirmation });
      } catch (error) {
        const allowed = new Set([
          "light_confirmation_invalid",
          "light_confirmation_closed",
          "light_confirmation_unsupported",
          "light_confirmation_busy",
          "light_confirmation_failed",
        ]);
        const code = allowed.has(error?.code) ? error.code : "light_confirmation_failed";
        const reason =
          code === "light_confirmation_failed" ? "request_failed" : code.slice("light_confirmation_".length);
        ctx.recordLightConfirmation?.("failed", reason);
        pilotLog(code, reason);
        return send(ws, { id: safeId, ok: false, error: "Light confirmation failed", code });
      }
    }
    if (
      cmd === "boundedStateClock" ||
      cmd === "boundedStateCancel" ||
      (cmd === "device.set" && msg.execution !== undefined)
    ) {
      const boundedId =
        Number.isSafeInteger(id) || (typeof id === "string" && id.length > 0 && id.length <= 128) ? id : undefined;
      const startedAtMs = Date.now();
      try {
        if (allowCommand && !allowCommand(msg)) throw { code: "command_validation_failed" };
        if (cmd === "boundedStateClock") return send(ws, { id: boundedId, ok: true, ...bounded.clock(ws, msg) });
        if (cmd === "boundedStateCancel") return send(ws, { id: boundedId, ok: true, ...bounded.cancel(ws, msg) });
        pilotLog("command_started");
        ctx.recordCommand?.("started");
        const receipt = await bounded.execute(ws, msg);
        const accepted = ["acknowledged", "pending_accepted"].includes(receipt.status);
        ctx.recordCommand?.(
          accepted ? "completed" : "failed",
          { code: `command_${receipt.status}` },
          { property: msg.name, elapsedMs: Math.max(0, Date.now() - startedAtMs) },
        );
        pilotLog(accepted ? "command_completed" : `command_${receipt.status}`);
        return send(ws, { id: boundedId, ok: true, receipt });
      } catch (error) {
        const code = commandFailureEvent(error);
        if (cmd === "device.set") {
          ctx.recordCommand?.("failed", error, {
            property: msg.name,
            elapsedMs: Math.max(0, Date.now() - startedAtMs),
          });
          pilotLog(code);
        }
        return send(ws, {
          id: boundedId,
          ok: false,
          error: "Bounded command failed",
          code,
          ...(cmd === "device.set" && error?.sendAttempted === false ? { sendAttempted: false } : {}),
        });
      }
    }
    const isWebRtc = typeof cmd === "string" && cmd.startsWith("webrtc.");
    // Closed-schema errors and no debug interpolation of signaling/private payloads.
    if (isWebRtc) {
      try {
        if (allowCommand && !allowCommand(msg)) throw { code: "webrtc_failed" };
        const relay = ctx.webrtcRelay;
        if (!relay) throw { code: "webrtc_unsupported" };
        if (cmd === "webrtc.open" && (!flags.ready || flags.sessionLost || flags.stopping || ctx.authPolicy?.blocked))
          throw { code: "webrtc_closed" };
        let result;
        switch (cmd) {
          case "webrtc.open": {
            const release = await ctx.recordings?.liveStart();
            try {
              result = await relay.open(ws, msg);
            } finally {
              release?.();
            }
            break;
          }
          case "webrtc.candidate":
            result = relay.candidate(ws, msg);
            break;
          case "webrtc.close":
            result = relay.close(ws, msg);
            break;
          default:
            throw { code: "webrtc_failed" };
        }
        return send(ws, { id, ok: true, ...result });
      } catch (error) {
        const code = WEBRTC_ERRORS.has(error?.code) ? error.code : "webrtc_failed";
        return send(ws, { id, ok: false, error: "WebRTC operation failed", code });
      }
    }
    if (allowCommand && !allowCommand(msg)) return send(ws, { id, ok: false, error: "command denied" });
    if (ctx.logging?.effective("debug") ?? ctx.DEBUG) dbg("ws recv");
    const reply = (extra, rawPayload = false) => send(ws, { id, ok: true, ...extra }, rawPayload);
    const fail = (error, code) =>
      send(ws, {
        id,
        ok: false,
        error: publicError(error),
        ...(code ? { code } : {}),
        ...(cmd === "device.set" && error?.sendAttempted === false ? { sendAttempted: false } : {}),
      });
    let commandErrorCode;
    // Reject a bad request by throwing — the outer catch renders it as { ok:false, error }, the same
    // client-visible result as `return fail(...)`, so the shared guards below don't thread a return.
    const reject = (message) => {
      throw new Error(message);
    };
    try {
      // Anker Solix control commands (table above) all share the same enable + target-device guards, so
      // dispatch them here instead of repeating those two lines in ~10 near-identical switch cases.
      const control = SOLIX_CONTROLS[cmd];
      if (control) {
        const fn = ctx[control.fn] ?? reject(SOLIX_DISABLED);
        if (!msg.deviceSn) reject(`${cmd} needs ${control.needs}`);
        for (const field of control.req ?? []) if (msg[field] == null) reject(`${cmd} needs ${control.needs}`);
        if (control.check && !control.check(msg)) reject(`${cmd} needs ${control.needs}`);
        return reply(control.out(msg, await control.run(fn, msg)));
      }

      // Everything else that isn't auth/Solix-status needs an authenticated eufy session.
      if (AUTHED_COMMANDS.has(cmd) && (!flags.ready || flags.sessionLost || ctx.authPolicy?.blocked)) {
        return fail(
          "not authenticated — query auth.status and complete 2FA/captcha first",
          cmd === "device.properties" ? "session_not_ready" : undefined,
        );
      }

      switch (cmd) {
        // ── auth ──
        case "auth.status":
          return reply({ auth: ctx.authStatus() });
        case "auth.submit": {
          // A 2FA code (`code`) or a captcha answer (`captcha`). The pending id/token is held in the SDK.
          if (msg.captcha != null) await ctx.applyLogin(await eufy.solveCaptcha(String(msg.captcha)));
          else if (msg.code != null) await ctx.applyLogin(await eufy.submitVerifyCode(String(msg.code)));
          else return fail("auth.submit needs { code } (2FA) or { captcha } (captcha answer)");
          return reply({ auth: ctx.authStatus() });
        }
        case "auth.retrigger":
          // Re-request a fresh challenge (new captcha image / new 2FA code).
          await ctx.requestLogin();
          return reply({ auth: ctx.authStatus() });

        // ── Anker Solix status / challenge (not device controls — no target device / graceful when off) ──
        case "solix.status":
          return reply({
            solix: ctx.solixStatus?.() ?? {
              enabled: false,
              state: "disabled",
              deviceCount: 0,
            },
          });
        case "solix.devices":
          return reply({ devices: ctx.solixDeviceList?.() ?? [] });
        case "solix.submitCode": {
          if (!ctx.solixSubmitCode) return fail(SOLIX_DISABLED);
          await ctx.solixSubmitCode(msg.code); // NB: the 2FA code (msg.code) is never logged
          return reply({ solix: ctx.solixStatus() });
        }

        // ── device control (require auth — gated above) ──
        case "devices.list": {
          const devices = await ctx.deviceList({ host: true });
          const inventoryEvidence = ctx.getInventoryEvidence?.(devices);
          return reply({ devices, ...(inventoryEvidence ? { inventoryEvidence } : {}) });
        }
        case "guard.confirmation.get": {
          if (
            typeof msg.handle !== "string" ||
            !/^[a-f0-9-]{36}$/.test(msg.handle) ||
            typeof eufy.getGuardConfirmation !== "function"
          )
            return fail("guard_confirmation_unavailable");
          return reply({ guardConfirmation: guardConfirmation(eufy.getGuardConfirmation(msg.handle)) });
        }
        case "device.state":
          return reply({ device: await ctx.describeDevice(msg.sn) });
        case "device.query": {
          if (msg.queryCmd !== 6482) return reply({ ok: false, error: "Diagnostic command is not allowed" });
          if (typeof msg.sn !== "string" || !msg.sn.trim())
            return reply({ ok: false, error: "Diagnostic query requires a device" });
          if (typeof eufy.diagnosticQuery !== "function")
            return reply({ ok: false, error: "Diagnostic query is unavailable" });
          try {
            return reply(await eufy.diagnosticQuery(msg.sn, msg.queryCmd), true);
          } catch {
            return reply({ ok: false, error: "Diagnostic query failed" });
          }
        }
        case "device.properties": {
          const project = (dev) => ({
            sn: msg.sn,
            properties: ctx.propertySpecs(dev),
            decodedProperties: ctx.decodedProperties(dev),
          });
          if (ctx.readDeviceProperties) return reply(await ctx.readDeviceProperties(msg.sn, project));
          return reply(project(await (ctx.getDevice?.(msg.sn) ?? eufy.getDevice(msg.sn))));
        }
        case "light.setSchedule":
        case "doorbell.quickResponses":
        case "doorbell.playQuickResponse": {
          try {
            if (cmd === "light.setSchedule") await settings.schedule(msg.sn, msg.entries);
            else if (cmd === "doorbell.playQuickResponse") await settings.play(msg.sn, msg.voiceId);
            else return reply({ responses: await settings.responses(msg.sn) });
            return reply({});
          } catch {
            return fail("Settings operation failed", "command_rejected");
          }
        }
        case "device.set": {
          if (msg.name === "zoom") return fail("Requested action is unavailable", "command_unsupported");
          const t0 = Date.now();
          pilotLog("command_started");
          ctx.recordCommand?.("started");
          dbg("device.set started");
          let guardReceipt;
          try {
            if (msg.name === "armingMode" && typeof eufy.setGuardModeWithReceipt === "function") {
              guardReceipt = guardConfirmation(
                await eufy.setGuardModeWithReceipt(msg.sn, msg.value, msg.intentGeneration),
              );
            } else if (
              [
                "motionLightEnabled",
                "motionLightDuration",
                "motionLightBrightness",
                "motionLightMode",
                "lightSchedule",
              ].includes(msg.name)
            ) {
              await settings.serialize(msg.sn, () => eufy.setProperty(msg.sn, msg.name, msg.value));
            } else await eufy.setProperty(msg.sn, msg.name, msg.value);
            pilotLog("command_completed");
            ctx.recordCommand?.("completed");
            dbg("device.set completed");
          } catch (e) {
            if (e instanceof CompositeWriteSupersededError) {
              pilotLog("command_superseded_before_send");
              return reply({
                receipt: { status: "superseded_before_send", sendAttempted: false, effect: "unconfirmed" },
              });
            }
            pilotLog("ws_server_2");
            commandErrorCode =
              msg.name === "privacy" && e?.name === "StateConvergenceError" && e?.property === "privacy"
                ? "privacy_unconfirmed"
                : e?.code === "guard_dispatch_rejected"
                  ? "guard_dispatch_rejected"
                  : commandFailureEvent(e);
            ctx.recordCommand?.("failed", e, { property: msg.name, elapsedMs: Math.max(0, Date.now() - t0) });
            pilotLog(commandErrorCode);
            throw e; // outer catch surfaces it to the frontend (+ triggers session recovery if kicked)
          }
          return reply(guardReceipt ? { guardConfirmation: guardReceipt } : {});
        }
        case "device.action": {
          // Invoke a capability ACTION — a typed method that isn't a scalar writable property, so
          // `device.set` can't reach it (e.g. smart_light setColor({red,green,blue}) / setEffect(id)).
          // `{ sn, action, args? }`; args is the positional argument list. Only capability-surface
          // methods are reachable — the same controls the SDK intends a caller to invoke.
          const action = String(msg.action ?? "");
          if (action === "zoom" || action.endsWith(".zoom"))
            return fail("Requested action is unavailable", "command_unsupported");
          if (
            action === "lensZoom" &&
            (!Array.isArray(msg.args) || msg.args.length !== 1 || ![1, 2, 3].includes(msg.args[0]))
          )
            return fail("Invalid zoom level", "command_rejected");
          const args = Array.isArray(msg.args) ? msg.args : [];
          const dev = await (ctx.getDevice?.(msg.sn) ?? eufy.getDevice(msg.sn));
          if (action === "lensZoom") {
            const topology = eufy.getCachedDeviceContext?.(dev);
            const conflicts = eufy.getInventoryConflicts?.() ?? [];
            const ptz = dev.ptz?.();
            if (
              dev.sn !== msg.sn ||
              !LENS_ZOOM_MODELS.has(dev.model?.toUpperCase()) ||
              topology?.parentLink !== "consistent" ||
              topology.rtcMedia !== true ||
              conflicts.includes(dev.sn) ||
              conflicts.includes(dev.stationSn) ||
              (dev.hasProperty("privacy") && dev.getPropertyValue("privacy") !== false) ||
              typeof ptz?.zoom !== "function"
            )
              return fail("Lens zoom is unavailable", "command_unsupported");
            const [level] = args;
            const epoch = eufy.getInventoryScope?.().epoch;
            const t0 = Date.now();
            pilotLog("command_started");
            ctx.recordCommand?.("started");
            dbg("device.action lensZoom started");
            try {
              await ptz.zoom(level, undefined, { requireAcknowledgement: true });
            } catch (error) {
              pilotLog("ws_server_3");
              commandErrorCode = commandFailureEvent(error);
              ctx.recordCommand?.("failed", error, { elapsedMs: Math.max(0, Date.now() - t0) });
              pilotLog(commandErrorCode);
              throw error;
            }
            pilotLog("command_completed");
            ctx.recordCommand?.("completed");
            dbg("device.action lensZoom completed");
            if (flags.ready && !flags.sessionLost && !flags.stopping && epoch === eufy.getInventoryScope?.().epoch)
              broadcast({ event: "lensZoomChanged", deviceSn: dev.sn, level });
            return reply({ result: null });
          }
          // Capability surfaces that expose actions. Add more accessors here as needed.
          const surfaces = [dev.smartLight?.(), dev.camera?.(), dev.lock?.(), dev.siren?.(), dev.ptz?.()].filter(
            Boolean,
          );
          // A dotted action walks a sub-API namespace; only the leaf receives arguments.
          const path = action.split(".");
          const leaf = path.pop();
          let target = surfaces.find((s) => typeof s?.[path[0] ?? leaf] === "function");
          for (const seg of path) target = typeof target?.[seg] === "function" ? target[seg]() : undefined;
          if (typeof target?.[leaf] !== "function") {
            commandErrorCode = "command_unsupported";
            return fail("Requested action is unavailable", commandErrorCode);
          }
          const t0 = Date.now();
          dbg("device.action started");
          try {
            const result = await target[leaf](...args);
            dbg("device.action completed");
            return reply({ result: result ?? null });
          } catch (e) {
            pilotLog("ws_server_3");
            commandErrorCode = commandFailureEvent(e);
            pilotLog(commandErrorCode);
            throw e;
          }
        }
        case "device.reboot": {
          // HomeBase-only; SDK throws for a non-hub serial. The hub drops offline for a minute or two.
          await eufy.reboot(msg.sn);
          return reply({});
        }
        case "event.refresh": {
          // Manual "Last event" image refresh (debug/force button): pull the newest cover NOW and nudge
          // HA. Answers { changed } — true when a genuinely newer image landed.
          const changed = ctx.forceRefreshEventImage ? await ctx.forceRefreshEventImage(msg.sn) : false;
          return reply({ changed });
        }
        case "light.effects": {
          // The smart-light effect gallery (id + display name) for HA's effect_list. Cached; pass
          // { refresh:true } to rebuild. Only the entries the SDK can actually drive over the wire.
          if (!effectsCache || msg.refresh) {
            // The SDK exposes the gallery as a barrel export over the public `eufy.api` (MegaHttpClient)
            // — no facade forwarder needed. Widen the scan past the default 10001-10999: devices also
            // carry effects in the 20000 band (e.g. 20006 on a T8L02), and batchget returns only ids
            // that exist, so a wider window just enumerates more. NB: this is ~110 sequential batchget
            // round-trips + discover/list on a cold cache — hence the module-level cache above.
            const all = await listLightEffects(eufy.api, {
              idRange: [10001, 20999],
            });
            effectsCache = all
              .filter((e) => e.buildable)
              .map((e) => ({
                id: e.lightId,
                name: e.name || `Effect ${e.lightId}`,
                colors: e.colors,
              }));
            dbg(`light.effects → ${effectsCache.length} buildable effect(s)`);
          }
          return reply({ effects: effectsCache });
        }
        case "config.get":
          // Current effective cloud poll interval (ms). 0 means polling is disabled.
          return reply({
            pollMs: eufy.pollIntervalMs,
            ...(ctx.logging && { logging: ctx.logging.snapshot() }),
            ...(ctx.recordings && {
              recordings: {
                playbackModelPolicy: ctx.recordings.playbackModelPolicy(),
                skipCameraPolicy: ctx.recordings.skipCameraPolicy(),
                catalogSettings: ctx.recordings.catalogSettings(),
              },
            }),
          });
        case "config.set": {
          const loggingFields = ["debug", "event_log", "expires_ms"];
          const hasLogging = loggingFields.some((key) => Object.hasOwn(msg, key));
          if (hasLogging) {
            if (!ctx.logging || Object.keys(msg).some((key) => !["id", "cmd", ...loggingFields].includes(key))) {
              ctx.logging?.reject();
              return fail("invalid logging request");
            }
            try {
              return reply({
                logging: ctx.logging.set(
                  Object.fromEntries(Object.entries(msg).filter(([key]) => loggingFields.includes(key))),
                ),
              });
            } catch {
              return fail("invalid logging request");
            }
          }
          // Change the cloud poll interval live. Expect a non-negative integer (ms); 0 disables.
          const ms = Number(msg.pollMs);
          if (!Number.isFinite(ms) || ms < 0) return fail("pollMs must be a non-negative number (ms)");
          eufy.setPollInterval(ms);
          return reply({ pollMs: eufy.pollIntervalMs });
        }
        case "stream.start":
          (await ctx.recordings?.liveStart())?.();
          // Returns URLs; does NOT open the camera — the media connection does that.
          return reply({
            path: `/stream/${msg.sn}`,
            http: `http://${cfg.selfHost}:${cfg.port}/stream/${msg.sn}`,
            rtsp: `rtsp://${cfg.selfHost}:8554/${msg.sn}`,
          });
        case "stream.stop":
          return reply({}); // advisory; the media connection is the real signal

        default:
          return fail(`unknown cmd: ${cmd}`);
      }
    } catch (e) {
      if (e?.name === "SessionExpiredError") {
        ctx.maybeRecoverSession(e);
        if (cmd === "device.properties") return fail(e, "session_not_ready");
      }
      // A lookup superseded by a session reset fails without SessionExpiredError; report it as session loss.
      if (cmd === "device.properties" && (!flags.ready || flags.sessionLost || ctx.authPolicy?.blocked))
        return fail(e, "session_not_ready");
      return fail(e, commandErrorCode);
    }
  }

  let closing;
  function closeWebSocketServer() {
    bounded.stop();
    confirmations.stop();
    for (const ws of clients) {
      ctx.webrtcRelay?.ownerLost(ws);
      ws.terminate();
    }
    closing ??= new Promise((resolve, reject) => wss.close((error) => (error ? reject(error) : resolve())));
    return closing;
  }

  return {
    wss,
    send,
    broadcast,
    handleMessage,
    getRequestEvidence: requests.snapshot,
    closeWebSocketServer,
    stopBoundedStateWrites() {
      bounded.stop();
      confirmations.stop();
    },
  };
}
