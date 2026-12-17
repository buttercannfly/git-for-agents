import { parentPort } from "node:worker_threads";
import { PackWorkerRequest, PackWorkerResponse, parseAndVerifyPackSync } from "./pack-core.js";

export * from "./pack-core.js";

if (parentPort) {
  parentPort.on("message", (msg: PackWorkerRequest) => {
    try {
      const res = parseAndVerifyPackSync(msg.packBytes, msg.maxDeltaDepth);
      const reply: PackWorkerResponse = {
        id: msg.id,
        ok: true,
        ...res,
      };
      parentPort!.postMessage(reply);
    } catch (err: unknown) {
      const reply: PackWorkerResponse = {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      parentPort!.postMessage(reply);
    }
  });
}
