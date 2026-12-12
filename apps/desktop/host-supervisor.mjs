import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { KitClient } from "../../packages/kit-host/src/client.mjs";

function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

async function stopTree(child, closed) {
  if (!child.pid) return closed;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve, reject) => {
        const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", reject);
        killer.once("exit", code => code === 0 || child.exitCode !== null ? resolve() : reject(new Error(`taskkill exited ${code}`)));
      });
    }
  } else if (signalGroup(child.pid, "SIGTERM")) {
    // A worker can outlive its parent and keep inherited pipes open.
    for (let i = 0; i < 30 && signalGroup(child.pid, 0); i++) await delay(25);
    if (signalGroup(child.pid, 0)) signalGroup(child.pid, "SIGKILL");
  }
  await closed;
}

export class HostSupervisor {
  #children = new Map();
  #closing;

  #launch(binary, args, options) {
    if (this.#closing) throw new Error("Desktop is shutting down");
    const child = spawn(binary, args, { ...options, detached: process.platform !== "win32", windowsHide: true });
    const closed = new Promise(resolve => child.once("close", resolve));
    let stopping;
    const stop = () => stopping ??= stopTree(child, closed);
    this.#children.set(child, stop);
    const cleanup = () => {
      stop().then(() => this.#children.delete(child), error => console.error("Child cleanup failed", error.message));
    };
    child.once("exit", cleanup);
    child.once("error", () => { if (!child.pid) this.#children.delete(child); });
    return child;
  }

  launchKit(binary, workDir) {
    const stdio = Array(process.platform === "win32" ? 5 : 4).fill("pipe");
    return new KitClient(this.#launch(binary, ["serve", "--work", workDir], { stdio }));
  }

  launchHost(entry, bootstrap, executable = process.execPath, { officeCliUserData, inheritStderr = false } = {}) {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    delete env.OFFICEDEX_PACKAGED_OFFICECLI_USER_DATA;
    if (officeCliUserData !== undefined) env.OFFICEDEX_PACKAGED_OFFICECLI_USER_DATA = officeCliUserData;
    const child = this.#launch(executable, [entry], { stdio: ["ignore", "ignore", inheritStderr ? "inherit" : "ignore", "ipc"],
      env });
    const ready = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.send({ ...bootstrap, officeCliUpdates: officeCliUserData !== undefined }, error => error ? reject(error) : resolve());
    });
    return { child, bootstrapSent: ready, stop: this.#children.get(child) };
  }

  close() {
    this.#closing ??= Promise.all(Array.from(this.#children.values(), stop => stop()));
    return this.#closing;
  }
}
