const { spawn } = require("node:child_process");

process.once("message", () => {
  const worker = spawn(process.execPath, ["-e", `
    process.on("SIGTERM", () => {});
    process.send("ready");
    setInterval(() => {}, 10000);
  `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  worker.once("message", () => process.send({ pid: worker.pid }));
});
