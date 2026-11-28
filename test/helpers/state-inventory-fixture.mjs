import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function createStateInventoryFixture({ EufyMega, buildPortalHeader, parsePortalHeader }, count = 20) {
  const eufy = new EufyMega({
    email: "fixture",
    password: "fixture",
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
  });
  const station = "station";
  const parameterIds = [
    1047, 1151, 1170, 1224, 1230, 1241, 1250, 1252, 1272, 1291, 1322, 1360, 1400, 1514, 1550, 1609, 1705, 1966, 1980,
    2111, 2600,
  ];
  const fixtures = Array.from({ length: count + 1 }, (_, channel) => ({
    device_sn: channel === 0 ? station : `camera-${channel}`,
    device_model: channel === 0 ? "T9000" : channel % 4 === 0 ? "T8213" : "T8425",
    device_type: channel === 0 ? 18 : channel % 4 === 0 ? 16 : 47,
    station_sn: station,
    category: "eufy_security",
    device_channel: channel,
    params: parameterIds.map((id) => ({ param_type: id, param_value: "1" })),
  }));
  eufy.api.post = async (_module, path) => {
    if (path.endsWith("/get_house_list")) return { house_infos: [] };
    assert.ok(path.endsWith("/get_devs_list"));
    return { devices: fixtures };
  };
  eufy.api.getDeviceParamList = async () => ({ params: [] });
  const packet = (command, body, channel = 255, segment = 0, response = 0) =>
    Buffer.concat([buildPortalHeader(command, body.length, channel, segment, response), body]);
  let value = 0;
  class Session extends EventEmitter {
    isConnected = false;
    async connect() {
      this.isConnected = true;
      this.emit("connected");
    }
    close() {
      this.isConnected = false;
      this.emit("close");
    }
    sendRaw() {
      return true;
    }
    information = (bytes) => this.emit("commandData", bytes, 3);
    sendCommand(bytes) {
      const { commandId, channel, segment } = parsePortalHeader(bytes);
      this.emit("commandData", packet(commandId, Buffer.alloc(4), channel, segment, 1), 1);
      if (commandId === 1103) {
        const body = Buffer.from(
          JSON.stringify({
            params: fixtures
              .slice(1)
              .flatMap(({ device_channel: channel }) =>
                parameterIds.map((id) => ({ channel, param_type: id, param_value: value })),
              ),
          }),
        );
        this.information(packet(1103, body));
      }
      return true;
    }
    keyframe() {
      const idr = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x00]);
      const prefix = Buffer.alloc(22);
      prefix.writeUInt32LE(idr.length, 0);
      prefix.set([1, 1], 4);
      prefix.writeUInt16LE(1920, 10);
      prefix.writeUInt16LE(1080, 12);
      this.emit("mediaData", packet(1300, Buffer.concat([prefix, idr]), 101), 5);
    }
  }
  const session = new Session();
  eufy.rtc.deps.identity = () => ({ authToken: "fixture", userId: "fixture" });
  eufy.rtc.deps.shard = () => "us-pr";
  eufy.rtc.deps.createSession = () => session;
  return {
    eufy,
    fixtures,
    station,
    session,
    parameterCount: count * parameterIds.length,
    reportValue(next) {
      value = next;
    },
  };
}
