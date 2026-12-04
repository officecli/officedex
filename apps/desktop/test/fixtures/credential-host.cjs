process.once("message", boot => {
  if (boot?.type !== "host:bootstrap") process.exit(1);
  process.on("message", message => {
    if (message?.type === "test:credential") {
      process.send({ ...message.request, type: "host:credential" });
    } else if (message?.type === "desktop:credential") {
      process.send({ ...message, type: "test:result" });
    }
  });
  process.send({ type: "host:ready", port: 1 });
});
