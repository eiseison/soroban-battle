const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
  const file = req.url === "/" ? "index.html" : req.url.replace(/^\/+/, "");
  const full = path.join(__dirname, "public", file);
  if (!full.startsWith(path.join(__dirname, "public"))) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, {"Content-Type": full.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream"});
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();
const rounds = 10;

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function makeQuestion() {
  const a = Math.floor(Math.random() * 90) + 10;
  const b = Math.floor(Math.random() * 90) + 10;
  const c = Math.floor(Math.random() * 9) + 1;
  return { text: `${a} + ${b} × ${c}`, answer: a + b * c };
}
function publicRoom(room) {
  return {
    type: "state",
    players: room.players.length,
    scores: room.players.map(p => p.score),
    round: room.round,
    totalRounds: rounds,
    question: room.question ? room.question.text : null,
    status: room.status
  };
}
function broadcast(room) {
  const state = publicRoom(room);
  room.players.forEach(p => send(p.ws, state));
}
function startRound(room) {
  room.round++;
  room.question = makeQuestion();
  room.answered = new Set();
  room.status = "playing";
  broadcast(room);
}
function finishRoom(room) {
  room.status = "finished";
  room.players.forEach(p => send(p.ws, {
    type: "finished",
    scores: room.players.map(x => x.score),
    winner: room.players.length < 2 ? -1 :
      room.players[0].score === room.players[1].score ? -1 :
      room.players[0].score > room.players[1].score ? 0 : 1
  }));
}
wss.on("connection", ws => {
  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === "create") {
      let code;
      do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(code));
      const room = { code, players: [{ws, score: 0}], round: 0, question: null, answered: new Set(), status: "waiting" };
      rooms.set(code, room); ws.roomCode = code;
      send(ws, {type:"joined", code, playerIndex:0});
      broadcast(room);
    } else if (msg.type === "join") {
      const room = rooms.get(String(msg.code || ""));
      if (!room || room.players.length >= 2 || room.status !== "waiting") {
        send(ws, {type:"error", message:"そのルームには参加できません。コードを確認してね。"}); return;
      }
      room.players.push({ws, score:0}); ws.roomCode = room.code;
      send(ws, {type:"joined", code:room.code, playerIndex:1});
      startRound(room);
    } else if (msg.type === "answer") {
      const room = rooms.get(ws.roomCode);
      if (!room || room.status !== "playing") return;
      const idx = room.players.findIndex(p => p.ws === ws);
      if (idx < 0 || room.answered.has(idx)) return;
      room.answered.add(idx);
      if (Number(msg.answer) === room.question.answer) room.players[idx].score++;
      if (room.answered.size === 2) {
        broadcast(room);
        if (room.round >= rounds) finishRoom(room);
        else setTimeout(() => startRound(room), 1200);
      } else {
        broadcast(room);
      }
    }
  });
  ws.on("close", () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    room.players.forEach(p => send(p.ws, {type:"opponent_left"}));
    rooms.delete(room.code);
  });
});
server.listen(PORT, () => console.log(`Soroban Battle server listening on ${PORT}`));
