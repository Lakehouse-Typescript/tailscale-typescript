import { TailscaleClient, type Device, type Inputs } from "../src/index.js";
const api = new TailscaleClient({ token: "type-check" });
const devices: Promise<{ devices?: Device[] }> = api.listTailnetDevices();
const get: Promise<Device> = api.call("getDevice", { deviceId: "d1" });
const input: Inputs["authorizeDevice"] = {
  deviceId: "d1",
  body: { authorized: true },
};
const change: Promise<void> = api.authorizeDevice(input);
void [devices, get, change];
// @ts-expect-error A device lookup requires its identifier.
api.getDevice();
// @ts-expect-error Setting the authorization flag requires a boolean.
api.authorizeDevice({ deviceId: "d1", body: { authorized: "yes" } });
// @ts-expect-error Both boundaries are required for network logs.
api.listNetworkFlowLogs({ start: "2026-01-01" });
// @ts-expect-error Choose one authentication scheme.
new TailscaleClient({
  token: "x",
  oauth: { clientId: "id", clientSecret: "secret" },
});
