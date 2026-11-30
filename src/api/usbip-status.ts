import { USBBackend, USBDeviceState, type USBIPServerStatus } from "@/proto/daemon/started_service_pb";
import { safeNativeText } from "./notifications";

export const USBIP_SERVER_LIMIT = 64;

export const usbipBackendLabels = {
  dynamic: "Dynamic",
  linuxSysfs: "Linux sysfs",
  darwinIOKit: "macOS IOKit",
  windowsVBoxUSB: "Windows VBoxUSB",
  unknown: "Unknown backend",
} as const;

type Backend = keyof typeof usbipBackendLabels;
type DeviceStates = {
  idleCount: number;
  attachedCount: number;
  unavailableCount: number;
  unknownStateCount: number;
};

export type USBIPServerSummary = DeviceStates & {
  tag: string;
  deviceCount: number;
  backends: Record<Backend, number>;
};

const backendKeys: Partial<Record<USBBackend, Backend>> = {
  [USBBackend.USB_BACKEND_DYNAMIC]: "dynamic",
  [USBBackend.USB_BACKEND_LINUX_SYSFS]: "linuxSysfs",
  [USBBackend.USB_BACKEND_DARWIN_IOKIT]: "darwinIOKit",
  [USBBackend.USB_BACKEND_WINDOWS_VBOXUSB]: "windowsVBoxUSB",
};

const stateKeys: Partial<Record<USBDeviceState, keyof DeviceStates>> = {
  [USBDeviceState.USB_DEVICE_STATE_IDLE]: "idleCount",
  [USBDeviceState.USB_DEVICE_STATE_ATTACHED]: "attachedCount",
  [USBDeviceState.USB_DEVICE_STATE_UNAVAILABLE]: "unavailableCount",
};

export function projectUSBIPServers(servers: readonly USBIPServerStatus[], redact: (value: string) => string): USBIPServerSummary[] {
  return servers.slice(0, USBIP_SERVER_LIMIT).map(({ serverTag, devices }) => {
    const summary: USBIPServerSummary = {
      tag: safeNativeText(serverTag, redact, 160),
      deviceCount: devices.length,
      idleCount: 0,
      attachedCount: 0,
      unavailableCount: 0,
      unknownStateCount: 0,
      backends: { dynamic: 0, linuxSysfs: 0, darwinIOKit: 0, windowsVBoxUSB: 0, unknown: 0 },
    };

    for (const { backend, state } of devices) {
      summary[stateKeys[state] ?? "unknownStateCount"]++;
      summary.backends[backendKeys[backend] ?? "unknown"]++;
    }
    return summary;
  });
}
