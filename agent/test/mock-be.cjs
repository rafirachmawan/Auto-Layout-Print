const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");

const cdr = "C:\\Users\\User\\Downloads\\M DAN XXL POLA DESIGN.cdr";
const payload = {
  idPermintaanPola: "sock-test-1",
  lebar: 180,
  marginX: 0,
  marginY: 0,
  pola: [{ linkDesign: cdr, ukuran: ["M"] }],
};

const io = new Server(3999, { cors: { origin: "*" } });
const ns = io.of("/layout-agent");
const seen = [];

ns.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (token !== "test-token") return next(new Error("unauthorized"));
  next();
});

ns.on("connection", (socket) => {
  console.log("AGENT CONNECTED", socket.id);
  socket.on("job:status", (data) => {
    console.log("STATUS", JSON.stringify(data));
    seen.push(data);
    const isFinal =
      typeof data?.panjang === "number" || typeof data?.error === "string";
    if (isFinal) {
      fs.writeFileSync(
        path.join(__dirname, "socket-result.json"),
        JSON.stringify(seen, null, 2),
      );
      setTimeout(() => process.exit(0), 300);
    }
  });

  setTimeout(() => {
    console.log("SEND job:new");
    socket.emit("job:new", payload, (ack) => console.log("ACK", JSON.stringify(ack)));
  }, 500);
});

setTimeout(() => {
  console.log("TIMEOUT");
  process.exit(2);
}, 180000);
