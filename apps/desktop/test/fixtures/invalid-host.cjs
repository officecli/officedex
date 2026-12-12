process.once("message", () => process.send({ type: "host:ready", port: 0 }));
setInterval(() => {}, 10000);
