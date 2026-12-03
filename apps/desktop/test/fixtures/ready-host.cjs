const { createServer } = require("node:net");

process.once("message", boot => {
  if (boot?.type !== "host:bootstrap" || !/^[0-9a-f]{64}$/.test(boot.HOST_AUTH_TOKEN)) process.exit(1);
  const server = createServer(socket => socket.end());
  server.listen(0, "127.0.0.1", () => process.send({ type: "host:ready", port: server.address().port }));
});
