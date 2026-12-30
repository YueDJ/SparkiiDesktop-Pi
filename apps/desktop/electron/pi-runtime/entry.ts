import {
  createPiSdkSessionHost,
  createPiRuntime,
  type PiRuntimeChildTransport,
  type PiRuntimeEnvelope,
} from "@sparkii/agent-host";

/**
 * Unified Pi runtime child entry (P1-1).
 *
 * Electron `utilityProcess.fork` exposes `process.parentPort` (MessageEvent.data);
 * Node child_process.fork uses process.send / process.on('message') (direct envelope).
 * Both transports run the exact same bundle entry to avoid a duplicate ~15 MB bundle.
 */
type UtilityParentPort = {
  postMessage(envelope: PiRuntimeEnvelope): void;
  on(event: "message", listener: (messageEvent: { data?: unknown }) => void): void;
  removeListener(event: "message", listener: (messageEvent: { data?: unknown }) => void): void;
};

const parentPort = (process as unknown as { parentPort?: UtilityParentPort }).parentPort;

const transport: PiRuntimeChildTransport = parentPort
  ? {
    postMessage: (envelope) => parentPort.postMessage(envelope),
    onMessage: (callback) => {
      const listener = (messageEvent: { data?: unknown }) => {
        callback(messageEvent.data as PiRuntimeEnvelope);
      };
      parentPort.on("message", listener);
      return () => parentPort.removeListener("message", listener);
    },
  }
  : {
    postMessage: (envelope) => { process.send?.(envelope); },
    onMessage: (callback) => {
      const listener = (envelope: PiRuntimeEnvelope) => callback(envelope);
      process.on("message", listener);
      return () => process.removeListener("message", listener);
    },
  };

const host = await createPiSdkSessionHost({ transport });
createPiRuntime({ host, transport });
