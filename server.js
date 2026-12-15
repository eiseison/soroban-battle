const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const publicDir = path.resolve(__dirname, "public");
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent((req.url || "/").split("?")[0]);
  const requested = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const full = path.resolve(publicDir, requested);
  if (full !== publicDir && !full.startsWith(publicDir + path.sep)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    const type = full.endsWith(".html") ? "text/html; charset=utf-8" :
      full.endsWith(".css") ? "text/css; charset=utf-8" :
      full.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, {"Content-Type": type, "X-Content-Type-Options":"nosniff"});
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();
const rounds = 10;

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function cleanName(value) {
  const name = String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 16);
  return name || "プレイヤー";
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
    names: room.players.map(p => p.name),
    scores: room.players.map(p => p.score),
    answered: room.players.map((p, i) => room.answered.has(i)),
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
  const winner = room.players.length < 2 ? -1 :
    room.players[0].score === room.players[1].score ? -1 :
    room.players[0].score > room.players[1].score ? 0 : 1;
  room.players.forEach(p => send(p.ws, {
    type:"finished",
    names:room.players.map(x => x.name),
    scores:room.players.map(x => x.score),
    winner
  }));
}
wss.on("connection", ws => {
  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "create") {
      if (ws.roomCode && rooms.has(ws.roomCode)) {
        const oldRoom = rooms.get(ws.roomCode);
        oldRoom.players.forEach(p => send(p.ws, {type:"opponent_left"}));
        rooms.delete(oldRoom.code);
      }
      let code;
      do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(code));
      const room = {
        code,
        players: [{ws, name:cleanName(msg.name), score:0}],
        round:0, question:null, answered:new Set(), status:"waiting"
      };
      rooms.set(code, room); ws.roomCode = code;
      send(ws, {type:"joined", code, playerIndex:0});
      broadcast(room);
    } else if (msg.type === "join") {
      const room = rooms.get(String(msg.code || ""));
      if (!room || room.players.length >= 2 || room.status !== "waiting") {
        send(ws, {type:"error", message:"そのルームには参加できません。コードを確認してね。"}); return;
      }
      room.players.push({ws, name:cleanName(msg.name), score:0});
      ws.roomCode = room.code;
      send(ws, {type:"joined", code:room.code, playerIndex:1});
      startRound(room);
    } else if (msg.type === "answer") {
      const room = rooms.get(ws.roomCode);
      if (!room || room.status !== "playing" || !room.question) return;
      const idx = room.players.findIndex(p => p.ws === ws);
      if (idx < 0 || room.answered.has(idx)) return;
      room.answered.add(idx);
      if (Number(msg.answer) === room.question.answer) room.players[idx].score++;
      broadcast(room);
      if (room.answered.size === 2) {
        if (room.round >= rounds) finishRoom(room);
        else setTimeout(() => {
          if (rooms.get(room.code) === room && room.status === "playing") startRound(room);
        }, 1200);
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
