import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { connectHost } from "../../host-channel.mjs";
import { HostSupervisor } from "../../host-supervisor.mjs";

export async function credentialChannel(userData, storage) {
  const supervisor = new HostSupervisor();
  let child;
  let connection;
  try {
    connection = await connectHost({ launchHost(...args) {
      const launch = supervisor.launchHost(...args);
      child = launch.child;
      return launch;
    } }, fileURLToPath(new URL("./credential-host.cjs", import.meta.url)), userData, storage);
  } catch (error) {
    await supervisor.close();
    throw error;
  }
  return {
    connection,
    request(request) {
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => finish(new Error("Credential IPC timed out")), 4_000);
        const onMessage = message => {
          if (message?.type !== "test:result" || message.id !== id) return;
          const { id: _id, type: _type, ...reply } = message;
          finish(null, reply);
        };
        function finish(error, reply) {
          clearTimeout(timer);
          child.off("message", onMessage);
          if (error) reject(error);
          else resolve(reply);
        }
        child.on("message", onMessage);
        child.send({ type: "test:credential", request: { ...request, id } }, error => {
          if (error) finish(error);
        });
      });
    },
    close: () => supervisor.close(),
  };
}
