import websocket from "@fastify/websocket";
import Fastify from "fastify";

const app = Fastify();
await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

app.get("/echo", { websocket: true }, (socket, req) => {
	console.log(
		"ECHO ctor arg1:",
		socket?.constructor?.name,
		"| send:",
		typeof socket?.send,
	);
	console.log("ECHO ctor arg2:", req?.constructor?.name);
	socket.on("message", () => socket.send("hi from server"));
});

await app.listen({ port: 0, host: "127.0.0.1" });
const port = app.server.address().port;
console.log("listening", port, "| fastify version:", app.version);

const ws = new WebSocket(`ws://127.0.0.1:${port}/echo`);
ws.addEventListener("open", () => {
	console.log("client open");
	ws.send("ping");
});
ws.addEventListener("message", (e) => {
	console.log("client got:", String(e.data));
	process.exit(0);
});
ws.addEventListener("error", (e) => {
	console.log("client error:", e.message ?? e.type);
	process.exit(1);
});
setTimeout(() => {
	console.log("TIMEOUT");
	process.exit(1);
}, 4000);
