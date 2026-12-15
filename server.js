const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");
const { Pool } = require("pg");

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
      full.endsWith(".js") ? "text/javascript; charset=utf-8" : full.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
    res.writeHead(200, {"Content-Type": type, "X-Content-Type-Options":"nosniff"});
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const rooms = new Map();
const users = new Map();
const tournaments = new Map();
const rounds = 10;
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
async function initDatabase() {
  if (!pool) return;
  await pool.query("CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
  await pool.query("CREATE TABLE IF NOT EXISTS friendships (user_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, friend_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, status TEXT NOT NULL, PRIMARY KEY (user_id, friend_id))");
  await pool.query("CREATE TABLE IF NOT EXISTS player_stats (user_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE, matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, draws INTEGER NOT NULL DEFAULT 0, marathon_best INTEGER NOT NULL DEFAULT 0, time_best INTEGER NOT NULL DEFAULT 0, tournament_wins INTEGER NOT NULL DEFAULT 0, equipped_achievement TEXT NOT NULL DEFAULT '')");
  await pool.query("ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS equipped_achievement TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS character_id INTEGER NOT NULL DEFAULT 1");
  await pool.query("CREATE TABLE IF NOT EXISTS match_history (id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, opponent_name TEXT NOT NULL, result TEXT NOT NULL, my_score INTEGER NOT NULL, opponent_score INTEGER NOT NULL, played_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS match_history_user_date_idx ON match_history(user_id, played_at DESC)");
}
async function loadRelations(user) {
  if (!pool) return;
  const a = await pool.query("SELECT friend_id FROM friendships WHERE user_id=$1 AND status='accepted'", [user.id]);
  const i = await pool.query("SELECT user_id FROM friendships WHERE friend_id=$1 AND status='pending'", [user.id]);
  const o = await pool.query("SELECT friend_id FROM friendships WHERE user_id=$1 AND status='pending'", [user.id]);
  user.friends = new Set(a.rows.map(x => x.friend_id));
  user.incoming = new Set(i.rows.map(x => x.user_id));
  user.outgoing = new Set(o.rows.map(x => x.friend_id));
}
async function saveFriendPair(a,b,status) { if (pool) await pool.query("INSERT INTO friendships (user_id,friend_id,status) VALUES ($1,$2,$3) ON CONFLICT (user_id,friend_id) DO UPDATE SET status=EXCLUDED.status", [a,b,status]); }
function achievementCatalog(st){return [
{id:"first_match",name:"初対戦",description:"はじめての試合を完了",requirement:"対戦を1回完了",unlocked:st.matches>=1},
{id:"first_win",name:"初勝利",description:"はじめて勝った",requirement:"バトルで1勝",unlocked:st.wins>=1},
{id:"five_wins",name:"勝利コレクター",description:"5勝達成",requirement:"バトルで5勝",unlocked:st.wins>=5},
{id:"ten_matches",name:"バトル好き",description:"10試合達成",requirement:"対戦を10回完了",unlocked:st.matches>=10},
{id:"marathon_20",name:"マラソンランナー",description:"マラソンで20問正解",requirement:"マラソンで20問正解",unlocked:st.marathon_best>=20},
{id:"time_30",name:"スピードスター",description:"タイムアタックで5問正解",requirement:"タイムアタックで5問正解",unlocked:st.time_best>=5},
{id:"tournament_champ",name:"チャンピオン",description:"大会で優勝",requirement:"大会で1回優勝",unlocked:st.tournament_wins>=1}
];}
function profileAchievements(st){return achievementCatalog(st).filter(a=>a.unlocked);}
function profileTitle(st){return st.tournament_wins>=1?"大会チャンピオン":st.wins>=10?"そろばんマスター":st.wins>=5?"勝利コレクター":st.wins>=1?"チャレンジャー":"見習いプレイヤー";}
function titleCatalog(st){return [{name:"見習いプレイヤー",requirement:"最初から",unlocked:true},{name:"チャレンジャー",requirement:"バトルで1勝",unlocked:st.wins>=1},{name:"勝利コレクター",requirement:"バトルで5勝",unlocked:st.wins>=5},{name:"そろばんマスター",requirement:"バトルで10勝",unlocked:st.wins>=10},{name:"大会チャンピオン",requirement:"大会で1回優勝",unlocked:st.tournament_wins>=1}];}
async function recordMatch(room,winnerIndex){if(room.statsRecorded)return;room.statsRecorded=true;if(!pool)return;for(let i=0;i<room.players.length;i++){const id=room.players[i].ws?.userId;if(!id)continue;const r=winnerIndex<0?"draw":winnerIndex===i?"win":"loss";await pool.query("INSERT INTO player_stats (user_id,matches,wins,losses,draws) VALUES ($1,1,$2,$3,$4) ON CONFLICT (user_id) DO UPDATE SET matches=player_stats.matches+1,wins=player_stats.wins+EXCLUDED.wins,losses=player_stats.losses+EXCLUDED.losses,draws=player_stats.draws+EXCLUDED.draws",[id,r==="win"?1:0,r==="loss"?1:0,r==="draw"?1:0]);const opponents=room.players.filter((_,j)=>j!==i);const opponentName=opponents.map(p=>p.name).join("・")||"相手";const opponentScore=Math.max(0,...opponents.map(p=>p.score));await pool.query("INSERT INTO match_history(user_id,opponent_name,result,my_score,opponent_score) VALUES($1,$2,$3,$4,$5)",[id,opponentName,r,room.players[i].score,opponentScore]);}}
async function recordTournamentWin(id){if(pool&&id)await pool.query("INSERT INTO player_stats (user_id,tournament_wins) VALUES ($1,1) ON CONFLICT (user_id) DO UPDATE SET tournament_wins=player_stats.tournament_wins+1",[id]);}

function send(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function cleanName(value) {
  const name = String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 16);
  return name || "プレイヤー";
}
function publicUser(user) {
  return { id:user.id, name:user.name, online:!!(user.ws && user.ws.readyState === WebSocket.OPEN) };
}
async function sendFriends(user) {
  if (pool) {
    const f = await pool.query("SELECT p.id, p.name FROM friendships x JOIN players p ON p.id=x.friend_id WHERE x.user_id=$1 AND x.status='accepted' ORDER BY p.name", [user.id]);
    const i = await pool.query("SELECT p.id, p.name FROM friendships x JOIN players p ON p.id=x.user_id WHERE x.friend_id=$1 AND x.status='pending' ORDER BY p.name", [user.id]);
    const online = row => { const u = users.get(row.id); return !!(u && u.ws && u.ws.readyState === WebSocket.OPEN); };
    send(user.ws, {type:'friends', friends:f.rows.map(row => ({...row, online:online(row)})), incoming:i.rows.map(row => ({...row, online:online(row)}))});
    return;
  }
  const friends = [...user.friends].map(id => users.get(id)).filter(Boolean).map(publicUser);
  const incoming = [...user.incoming].map(id => users.get(id)).filter(Boolean).map(publicUser);
  send(user.ws, {type:'friends', friends, incoming});
}
function makeQuestion(mode = "beginner") {
  if (mode === "intermediate") {
    const a = Math.floor(Math.random() * 90) + 10;
    const b = Math.floor(Math.random() * 90) + 10;
    const c = Math.floor(Math.random() * 9) + 1;
    const subtract = Math.random() < 0.5;
    const answer = subtract ? a + b - c : a + b + c;
    return { text: subtract ? `${a} + ${b} - ${c}` : `${a} + ${b} + ${c}`, answer };
  }
  if (mode === "reading") {
    const numbers = Array.from({length: 5}, () => Math.floor(Math.random() * 90) + 10);
    return { text: "読み上げ算を聞いて答えよう", answer: numbers.reduce((sum, n) => sum + n, 0), speechNumbers: numbers };
  }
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
    roundWinner: room.roundWinner ?? null,
    round: room.round,
    totalRounds: room.totalRounds || rounds,
    overtime: !!room.overtime,
    deuceStarted: !!room.deuceStarted,
    mode: room.mode || "beginner",
    speechNumbers: room.question?.speechNumbers || null,
    question: room.question ? room.question.text : null,
    status: room.status,
    questionSeconds: room.questionSeconds ?? null,
    playerMistakes: room.players.map(p => p.mistakes || 0),
    playerTimeLeft: room.players.map(p => p.timeLeft ?? 60),
    playerDone: room.players.map(p => !!p.done),
    playerAnswered: room.players.map(p => !!p.answeredThisQuestion),
    playerCards: room.players.map(p => ({name:p.name,achievement:users.get(p.ws?.userId)?.equippedAchievement||"",title:users.get(p.ws?.userId)?.title||"見習いプレイヤー",characterId:users.get(p.ws?.userId)?.characterId||1}))
  };
}
function broadcast(room) {
  const state = publicRoom(room);
  room.players.forEach(p => send(p.ws, state));
}
function startBattle(room) {
  room.status = "playing";
  room.round = 1;
  room.question = makeQuestion("intermediate");
  room.questionSeconds = 30;
  room.players.forEach(p => { p.score=0; p.mistakes=0; p.timeLeft=60; p.done=false; p.answeredThisQuestion=false; });
  broadcast(room);
  if (room.battleTimer) clearInterval(room.battleTimer);
  room.battleTimer = setInterval(() => {
    if (rooms.get(room.code) !== room || room.status !== "playing") { clearInterval(room.battleTimer); return; }
    if (room.mode === "marathonBattle") {
      room.questionSeconds = Math.max(0, room.questionSeconds - 1);
      if (room.questionSeconds <= 0) {
        room.players.forEach(p => {
          if (!p.done && !p.answeredThisQuestion) {
            p.mistakes = (p.mistakes || 0) + 1;
            if (p.mistakes >= 3) p.done = true;
            p.answeredThisQuestion = true;
          }
        });
        if (room.players.every(p => p.done)) { finishBattle(room); return; }
        advanceBattleQuestion(room);
        return;
      }
    } else {
      room.players.forEach(p => {
        if (!p.done) {
          p.timeLeft = Math.max(0, (p.timeLeft ?? 60) - 1);
          if (p.timeLeft <= 0) p.done = true;
        }
      });
      if (room.players.every(p => p.done)) { finishBattle(room); return; }
      if (room.players.filter(p => !p.done).every(p => p.answeredThisQuestion)) advanceBattleQuestion(room);
    }
    broadcast(room);
  }, 1000);
}
function advanceBattleQuestion(room) {
  if (room.players.every(p => p.done)) { finishBattle(room); return; }
  room.round = (room.round || 0) + 1;
  room.question = makeQuestion("intermediate");
  room.questionSeconds = 30;
  room.players.forEach(p => { if (!p.done) p.answeredThisQuestion=false; });
  broadcast(room);
}
function finishBattle(room) {
  room.status = "finished";
  if (room.battleTimer) { clearInterval(room.battleTimer); room.battleTimer=null; }
  const high = Math.max(...room.players.map(p => p.score));
  const leaders = room.players.map((p,i) => p.score===high?i:-1).filter(i=>i>=0);
  const winner = leaders.length===1?leaders[0]:-1;
  recordMatch(room,winner).catch(error=>console.error("Could not save match stats:",error));
  room.players.forEach(p => send(p.ws, {type:"finished",names:room.players.map(x=>x.name),scores:room.players.map(x=>x.score),winner}));
}
function startRound(room) {
  room.round++;
  room.deuceStarted = room.round === (room.totalRounds || rounds) + 1 && !!room.overtime;
  room.question = makeQuestion(room.mode);
  room.answered = new Set();
  room.roundWinner = null;
  room.status = "playing";
  broadcast(room);
}
function finishRoom(room) {
  room.status = "finished";
  const highest = Math.max(...room.players.map(p => p.score));
  const leaders = room.players.map((p, i) => p.score === highest ? i : -1).filter(i => i >= 0);
  const winner = leaders.length === 1 ? leaders[0] : -1;
  room.players.forEach(p => send(p.ws, {
    type:"finished", names:room.players.map(x => x.name),
    scores:room.players.map(x => x.score), winner
  }));
  recordMatch(room,winner).catch(error=>console.error("Could not save match stats:",error));
  if (room.tournamentId) finishTournamentMatch(room, winner);
}
function leaveRoom(ws) {
  if (!ws.roomCode) return;
  const room = rooms.get(ws.roomCode);
  ws.roomCode = null;
  if (!room) return;
  if (room.battleTimer) { clearInterval(room.battleTimer); room.battleTimer=null; }
  room.players.forEach(p => { if (p.ws !== ws) send(p.ws, {type:"opponent_left"}); });
  rooms.delete(room.code);
}
function getUser(ws) { return ws.userId ? users.get(ws.userId) : null; }
function refreshFriends(user) {
  sendFriends(user);
  for (const id of user.friends) {
    const friend = users.get(id);
    if (friend) sendFriends(friend);
  }
}

function tournamentState(t, viewerId) {
  return {
    type:"tournament_state", id:t.id, status:t.status, hostId:t.hostId,
    isHost:viewerId===t.hostId, roundNo:t.roundNo||0,
    participants:t.participants.map(p=>({id:p.id,name:p.name})),
    matches:(t.matches||[]).map(m=>({a:m.a.name,b:m.b.name,done:!!m.done,winner:m.winner?.name||null})),
    champion:t.champion?.name||null
  };
}
function broadcastTournament(t) {
  for (const p of t.participants) send(p.ws, tournamentState(t,p.id));
}
function startTournamentRound(t, entrants) {
  if (entrants.length===1) {
    t.status="finished"; t.champion=entrants[0]; t.matches=[];
    broadcastTournament(t);
    for (const p of t.participants) send(p.ws,{type:"tournament_champion",name:t.champion.name});
    return;
  }
  t.status="playing";
  t.roundNo=(t.roundNo||0)+1;
  const pool=[...entrants];
  t.roundWinners=[];
  if (pool.length%2===1) t.roundWinners.push(pool.pop());
  t.matches=[];
  while(pool.length>=2) {
    const a=pool.shift(), b=pool.shift();
    const code="T"+crypto.randomBytes(6).toString("hex");
    const room={code,mode:t.mode,players:[
      {ws:a.ws,name:a.name,score:0},{ws:b.ws,name:b.name,score:0}
    ],round:0,question:null,answered:new Set(),status:"waiting",overtime:false,deuceStarted:false,totalRounds:5,tournamentId:t.id};
    rooms.set(code,room); a.ws.roomCode=code; b.ws.roomCode=code;
    t.matches.push({a,b,roomCode:code,done:false,winner:null});
    room.players.forEach((p,i)=>send(p.ws,{type:"joined",code:"大会",playerIndex:i}));
    startRound(room);
  }
  broadcastTournament(t);
}
function finishTournamentMatch(room,winnerIndex) {
  const t=tournaments.get(room.tournamentId);
  if(!t || t.status!=="playing")return;
  const match=t.matches.find(m=>m.roomCode===room.code);
  if(!match || match.done)return;
  match.done=true;
  match.winner=winnerIndex<0?null:room.players[winnerIndex];
  if(match.winner)t.roundWinners.push(match.winner);
  broadcastTournament(t);
  if(t.matches.every(m=>m.done)) {
    const winners=t.roundWinners;
    if(winners.length===1) {
      t.status="finished"; t.champion=winners[0];
      broadcastTournament(t);
      recordTournamentWin(t.champion.id).catch(error=>console.error("Could not save tournament win:",error));
      for(const p of t.participants)send(p.ws,{type:"tournament_champion",name:t.champion.name});
    } else startTournamentRound(t,winners);
  }
}

wss.on("connection", ws => {
  ws.on("message", async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    try {
    if (msg.type === "update_name") {
      if (!user) return;
      user.name = cleanName(msg.name);
      if (pool) await pool.query("UPDATE players SET name=$2 WHERE id=$1", [user.id, user.name]);
      send(ws, {type:"name_updated", name:user.name});
      refreshFriends(user);
      return;
    }
    if (msg.type === "register") {
      const id = String(msg.userId || "").slice(0, 80) || crypto.randomUUID();
      if (pool) await pool.query("INSERT INTO players (id,name) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name", [id, cleanName(msg.name)]);
      let user = users.get(id);
      if (!user) {
        user = {id, name:cleanName(msg.name), ws, friends:new Set(), incoming:new Set(), outgoing:new Set()};
        users.set(id, user);
      } else {
        if (user.ws && user.ws !== ws) send(user.ws, {type:"session_replaced"});
        user.name = cleanName(msg.name);
        user.ws = ws;
      }
      ws.userId = id;
      await loadRelations(user);
      if(pool){const stat=await pool.query("SELECT equipped_achievement,character_id,wins,tournament_wins FROM player_stats WHERE user_id=$1",[id]);const row=stat.rows[0]||{};user.equippedAchievement=row.equipped_achievement||"";user.characterId=row.character_id||1;user.title=profileTitle({wins:Number(row.wins)||0,tournament_wins:Number(row.tournament_wins)||0});}
      send(ws, {type:"registered", userId:id, name:user.name});
      sendFriends(user);
      return;
    }

    const user = getUser(ws);
    if (msg.type === "profile_update") {
      if (!user || !pool) return;
      const marathon=Math.max(0,Math.min(100000,Number(msg.marathonBest)||0));const time=Math.max(0,Math.min(100000,Number(msg.timeBest)||0));
      await pool.query("INSERT INTO player_stats (user_id,marathon_best,time_best) VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET marathon_best=GREATEST(player_stats.marathon_best,EXCLUDED.marathon_best),time_best=GREATEST(player_stats.time_best,EXCLUDED.time_best)",[user.id,marathon,time]);return;
    }
    if (msg.type === "equip_achievement") {
      if (!user || !pool) return;
      const id=String(msg.achievementId||"").slice(0,40);
      const q=await pool.query("SELECT matches,wins,losses,draws,marathon_best,time_best,tournament_wins FROM player_stats WHERE user_id=$1",[user.id]);
      const st=q.rows[0]||{matches:0,wins:0,losses:0,draws:0,marathon_best:0,time_best:0,tournament_wins:0};
      const allowed=id==="" || achievementCatalog(st).some(a=>a.id===id&&a.unlocked);
      if(!allowed){send(ws,{type:"notice",message:"まだ獲得していない実績は装備できないよ。"});return;}
      await pool.query("INSERT INTO player_stats (user_id,equipped_achievement) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET equipped_achievement=EXCLUDED.equipped_achievement",[user.id,id]);
      user.equippedAchievement=id;
      send(ws,{type:"achievement_equipped",achievementId:id});
      return;
    }
    if (msg.type === "equip_character") {
      if (!user || !pool) return;
      const id=Math.max(1,Math.min(8,Number(msg.characterId)||1));
      await pool.query("INSERT INTO player_stats (user_id,character_id) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET character_id=EXCLUDED.character_id",[user.id,id]);
      user.characterId=id;
      send(ws,{type:"character_equipped",characterId:id});
      return;
    }
    if (msg.type === "my_profile_request") {
      if (!user) return;
      let name=user.name;
      let st={matches:0,wins:0,losses:0,draws:0,marathon_best:0,time_best:0,tournament_wins:0,equipped_achievement:""};
      if(pool){
        const q=await pool.query("SELECT matches,wins,losses,draws,marathon_best,time_best,tournament_wins,equipped_achievement,character_id FROM player_stats WHERE user_id=$1",[user.id]);
        if(q.rowCount)st={...st,...q.rows[0]};
      }
      user.equippedAchievement=st.equipped_achievement||"";
      let recentMatches=[];if(pool){const h=await pool.query("SELECT opponent_name,result,my_score,opponent_score,played_at FROM match_history WHERE user_id=$1 ORDER BY played_at DESC LIMIT 20",[user.id]);recentMatches=h.rows.map(x=>({opponent:x.opponent_name,result:x.result,mine:x.my_score,theirs:x.opponent_score,date:new Date(x.played_at).toLocaleDateString("ja-JP")}));}
      send(ws,{type:"my_profile_data",profile:{id:user.id,name,...st,recentMatches,equippedAchievement:st.equipped_achievement||"",characterId:st.character_id||1,winRate:st.matches?Math.round(st.wins/st.matches*100):0,title:profileTitle(st),achievements:achievementCatalog(st),titles:titleCatalog(st)}});
      return;
    }
    if (msg.type === "profile_request") {
      if (!user) return;const targetId=String(msg.targetId||"").slice(0,80);
      if(targetId===user.id || !user.friends.has(targetId)){send(ws,{type:"notice",message:"フレンドのプロフィールだけ見られるよ。"});return;}
      const target=users.get(targetId);let name=target?.name||"プレイヤー";let st={matches:0,wins:0,losses:0,draws:0,marathon_best:0,time_best:0,tournament_wins:0,equipped_achievement:""};
      if(pool){const p=await pool.query("SELECT name FROM players WHERE id=$1",[targetId]);if(!p.rowCount)return;name=p.rows[0].name;const q=await pool.query("SELECT matches,wins,losses,draws,marathon_best,time_best,tournament_wins,equipped_achievement,character_id FROM player_stats WHERE user_id=$1",[targetId]);if(q.rowCount)st={...st,...q.rows[0]};}else if(target?.stats)st={...st,...target.stats};
      let recentMatches=[];if(pool){const h=await pool.query("SELECT opponent_name,result,my_score,opponent_score,played_at FROM match_history WHERE user_id=$1 ORDER BY played_at DESC LIMIT 20",[targetId]);recentMatches=h.rows.map(x=>({opponent:x.opponent_name,result:x.result,mine:x.my_score,theirs:x.opponent_score,date:new Date(x.played_at).toLocaleDateString("ja-JP")}));}
      send(ws,{type:"profile_data",profile:{id:targetId,name,online:!!(target?.ws&&target.ws.readyState===WebSocket.OPEN),...st,recentMatches,equippedAchievement:st.equipped_achievement||target?.equippedAchievement||"",characterId:st.character_id||target?.characterId||1,winRate:st.matches?Math.round(st.wins/st.matches*100):0,title:profileTitle(st),achievements:achievementCatalog(st)}});return;
    }
    if (msg.type === "search_users") {
      if (!user) return;
      const query = String(msg.query || "").trim().toLocaleLowerCase().slice(0, 16);
      let people;
      if (pool && query) {
        const found = await pool.query("SELECT id,name FROM players WHERE id<>$1 AND name ILIKE $2 ORDER BY name LIMIT 20", [user.id, "%" + query + "%"]);
        people = found.rows.map(row => { const onlineUser = users.get(row.id); return {id:row.id,name:row.name,online:!!(onlineUser && onlineUser.ws && onlineUser.ws.readyState===WebSocket.OPEN)}; });
      } else {
        people = [...users.values()].filter(other => other.id !== user.id && query && other.name.toLocaleLowerCase().includes(query)).slice(0,20).map(publicUser);
      }
      const results = people.map(other => ({...other,isFriend:user.friends.has(other.id),pending:user.outgoing.has(other.id)}));
      send(ws, {type:"search_results", results});
      return;
    }
    if (msg.type === "friend_request") {
      if (!user) return;
      const targetId = String(msg.targetId || "").slice(0,80);
      const target = users.get(targetId);
      let targetName = target ? target.name : null;
      if (pool && !targetName) { const found = await pool.query("SELECT name FROM players WHERE id=$1", [targetId]); targetName = found.rows[0]?.name || null; }
      if (!targetName || targetId === user.id || user.friends.has(targetId)) { send(ws,{type:"notice",message:"そのプレイヤーは申請できません。"}); return; }
      let reversePending = !!(target && target.outgoing.has(user.id));
      if (pool) {
        const reverse = await pool.query("SELECT 1 FROM friendships WHERE user_id=$1 AND friend_id=$2 AND status='pending'", [targetId,user.id]);
        reversePending = !!reverse.rowCount;
        if (reversePending) {
          await pool.query("DELETE FROM friendships WHERE user_id=$1 AND friend_id=$2", [targetId,user.id]);
          await saveFriendPair(user.id,targetId,"accepted");
          await saveFriendPair(targetId,user.id,"accepted");
        } else { await saveFriendPair(user.id,targetId,"pending"); }
      } else if (!target) { send(ws,{type:"notice",message:"相手がオンラインのときに申請できるよ。"}); return; }
      if (reversePending) {
        user.friends.add(targetId); user.outgoing.delete(targetId); user.incoming.delete(targetId);
        if (target) { target.friends.add(user.id); target.outgoing.delete(user.id); target.incoming.delete(user.id); send(target.ws,{type:"notice",message:user.name+"さんとフレンドになりました！"}); refreshFriends(target); }
        await loadRelations(user);
        send(ws,{type:"notice",message:targetName+"さんとフレンドになりました！"}); refreshFriends(user); return;
      }
      user.outgoing.add(targetId);
      if (target) { target.incoming.add(user.id); send(target.ws,{type:"notice",message:user.name+"さんからフレンド申請が届きました。"}); send(target.ws,{type:"friend_request_received",from:publicUser(user)}); }
      send(ws,{type:"notice",message:targetName+"さんにフレンド申請を送りました。相手の承認を待とう！"});
      sendFriends(user); return;
    }
    if (msg.type === "friend_accept") {
      if (!user) return;
      const fromId = String(msg.fromId || "").slice(0, 80);
      const from = users.get(fromId);
      let fromName = from ? from.name : "相手";
      if (pool) {
        const pending = await pool.query("SELECT p.name FROM friendships x JOIN players p ON p.id=x.user_id WHERE x.user_id=$1 AND x.friend_id=$2 AND x.status='pending'", [fromId, user.id]);
        if (!pending.rowCount) return;
        fromName = pending.rows[0].name;
        await pool.query("DELETE FROM friendships WHERE user_id=$1 AND friend_id=$2", [fromId, user.id]);
        await saveFriendPair(user.id, fromId, "accepted");
        await saveFriendPair(fromId, user.id, "accepted");
      } else if (!from || !user.incoming.has(fromId)) return;
      user.incoming.delete(fromId);
      user.friends.add(fromId);
      if (from) {
        from.outgoing.delete(user.id);
        from.friends.add(user.id);
        send(from.ws, {type:"notice", message:user.name + "さんが申請を承認しました！"});
        refreshFriends(from);
      }
      await loadRelations(user);
      send(user.ws, {type:"notice", message:fromName + "さんとフレンドになりました！"});
      refreshFriends(user); return;
    }

    if (msg.type === "create_tournament") {
      if (!user) return;
      leaveRoom(ws);
      const ids=[...new Set((Array.isArray(msg.inviteIds)?msg.inviteIds:[]).map(x=>String(x).slice(0,80)))].filter(id=>id!==user.id && user.friends.has(id)).slice(0,15);
      const invited=ids.map(id=>users.get(id)).filter(target=>target && target.ws && target.ws.readyState===WebSocket.OPEN);
      const id=crypto.randomUUID();
      const mode=msg.mode==="intermediate"?"intermediate":"beginner";
      const t={id,hostId:user.id,hostName:user.name,participants:[{id:user.id,name:user.name,ws}],invitedIds:new Set(invited.map(x=>x.id)),status:"lobby",mode,roundNo:0,matches:[],roundWinners:[],champion:null};
      tournaments.set(id,t);
      for(const target of invited)send(target.ws,{type:"tournament_invite",tournamentId:id,fromName:user.name});
      broadcastTournament(t);
      send(ws,{type:"notice",message:`大会を作成！フレンド ${invited.length}人に招待を送ったよ。`});
      return;
    }
    if (msg.type === "tournament_response") {
      if (!user) return;
      const t=tournaments.get(String(msg.tournamentId||""));
      if(!t || t.status!=="lobby" || !t.invitedIds.has(user.id))return;
      t.invitedIds.delete(user.id);
      if(msg.accept && t.participants.length<16) {
        leaveRoom(ws);
        if(!t.participants.some(p=>p.id===user.id))t.participants.push({id:user.id,name:user.name,ws});
        send(ws,{type:"notice",message:"大会に参加したよ！主催者の開始を待とう。"});
      } else send(ws,{type:"notice",message:"大会招待を辞退したよ。"});
      broadcastTournament(t);
      return;
    }
    if (msg.type === "start_tournament") {
      if (!user) return;
      const t=tournaments.get(String(msg.tournamentId||""));
      if(!t || t.hostId!==user.id || t.status!=="lobby")return;
      if(t.participants.length<2){send(ws,{type:"notice",message:"大会は2人以上で開始できるよ。"});return;}
      const entrants=[...t.participants];
      for(let i=entrants.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[entrants[i],entrants[j]]=[entrants[j],entrants[i]];}
      startTournamentRound(t,entrants);
      return;
    }
    if (msg.type === "invite_friend") {
      if (!user) return;
      const target = users.get(String(msg.targetId || ""));
      const room = ws.roomCode && rooms.get(ws.roomCode);
      const canJoinRoundOne = room && room.status === "playing" && room.round === 1 && room.roundWinner == null;
      if (!target || !user.friends.has(target.id) || !target.ws || !room || room.players.length >= 3 || !(room.status === "waiting" || canJoinRoundOne)) {
        send(ws, {type:"notice", message:"参加できるルームがないか、ルームが満員です。"}); return;
      }
      send(target.ws, {type:"game_invite", fromId:user.id, fromName:user.name, code:room.code});
      send(ws, {type:"notice", message:`${target.name}さんに対戦招待を送りました！`});
      return;
    }
    if (msg.type === "accept_invite") {
      if (!user) return;
      const room = rooms.get(String(msg.code || ""));
      const canJoinRoundOne = room && room.status === "playing" && room.round === 1 && room.roundWinner == null;
      if (!room || room.players.length >= 3 || !(room.status === "waiting" || canJoinRoundOne)) {
        send(ws, {type:"notice", message:"この招待ルームはもう参加できません。"}); return;
      }
      leaveRoom(ws);
      const playerIndex = room.players.length;
      room.players.push({ws, name:user.name, score:0, mistakes:0, timeLeft:60, done:false, answeredThisQuestion:false});
      ws.roomCode = room.code;
      send(ws, {type:"joined", code:room.code, playerIndex});
      if (room.status === "waiting" && room.players.length >= 2) {
        if (room.mode === "marathonBattle" || room.mode === "timeBattle") startBattle(room);
        else startRound(room);
      } else broadcast(room);
      return;
    }

    if (msg.type === "create_and_invite") {
      if (!user) return;
      const target = users.get(String(msg.targetId || ""));
      if (!target || !user.friends.has(target.id) || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
        send(ws, {type:"notice", message:"友達がオンラインではないみたい。オンラインになってから招待してね。"}); return;
      }
      const code = String(msg.code || "").trim();
      if (!/^(?:[1-9]|[1-9]\d)$/.test(code)) { send(ws, {type:"error", message:"ルーム番号は1〜99で決めてね。"}); return; }
      if (rooms.has(code)) { send(ws, {type:"error", message:"その番号は使用中だよ。別の番号にしてね。"}); return; }
      leaveRoom(ws);
      const mode = ["beginner","intermediate","reading","marathonBattle","timeBattle"].includes(msg.mode) ? msg.mode : "beginner";
      const room = {code, mode, players:[{ws, name:cleanName(msg.name), score:0, mistakes:0, timeLeft:60, done:false, answeredThisQuestion:false}], round:0, question:null, answered:new Set(), status:"waiting", overtime:false, deuceStarted:false};
      rooms.set(code, room); ws.roomCode = code;
      send(ws, {type:"joined", code, playerIndex:0});
      broadcast(room);
      send(target.ws, {type:"game_invite", fromId:user.id, fromName:user.name, code:room.code});
      send(ws, {type:"notice", message:target.name+"さんに"+(mode === "reading" ? "読み上げ算" : mode === "intermediate" ? "中級" : "初級")+"の招待を送りました！"});
      return;
    }
    if (msg.type === "create") {
      const code = String(msg.code || "").trim();
      if (!/^(?:[1-9]|[1-9]\d)$/.test(code)) { send(ws, {type:"error", message:"ルーム番号は1〜99で決めてね。"}); return; }
      if (rooms.has(code)) { send(ws, {type:"error", message:"その番号は使用中だよ。別の番号にしてね。"}); return; }
      leaveRoom(ws);
      const mode = ["beginner","intermediate","reading","marathonBattle","timeBattle"].includes(msg.mode) ? msg.mode : "beginner";
      const room = {code, mode, players:[{ws, name:cleanName(msg.name), score:0, mistakes:0, timeLeft:60, done:false, answeredThisQuestion:false}], round:0, question:null, answered:new Set(), status:"waiting", overtime:false, deuceStarted:false};
      rooms.set(code, room); ws.roomCode = code;
      send(ws, {type:"joined", code, playerIndex:0}); broadcast(room);
    } else if (msg.type === "join") {
      const room = rooms.get(String(msg.code || ""));
      const canJoinRoundOne = room && room.status === "playing" && room.round === 1 && room.roundWinner == null;
      if (!room || room.players.length >= 3 || !(room.status === "waiting" || canJoinRoundOne)) {
        send(ws, {type:"error", message:"そのルームには参加できません。コードを確認してね。"}); return;
      }
      leaveRoom(ws);
      const playerIndex = room.players.length;
      room.players.push({ws, name:cleanName(msg.name), score:0, mistakes:0, timeLeft:60, done:false, answeredThisQuestion:false});
      ws.roomCode = room.code;
      send(ws, {type:"joined", code:room.code, playerIndex});
      if (room.status === "waiting" && room.players.length >= 2) {
        if (room.mode === "marathonBattle" || room.mode === "timeBattle") startBattle(room);
        else startRound(room);
      } else broadcast(room);
    } else if (msg.type === "answer") {
      const room = rooms.get(ws.roomCode);
      if (!room || room.status !== "playing" || !room.question) return;
      const idx = room.players.findIndex(p => p.ws === ws);
      if (idx < 0) return;
      if (room.mode === "marathonBattle" || room.mode === "timeBattle") {
        const player = room.players[idx];
        if (player.done || player.answeredThisQuestion) return;
        if (Number(msg.answer) !== room.question.answer) {
          if (room.mode === "marathonBattle") {
            player.mistakes = (player.mistakes || 0) + 1;
            if (player.mistakes >= 3) player.done = true;
          } else {
            player.timeLeft = Math.max(0, (player.timeLeft ?? 60) - 5);
            if (player.timeLeft <= 0) player.done = true;
          }
          send(ws, {type:"answer_result",correct:false,message:room.mode==="marathonBattle"?"不正解！ミスが1回増えたよ。":"不正解！残り時間が5秒減ったよ。"});
          if (room.players.every(p => p.done)) finishBattle(room);
          else broadcast(room);
          return;
        }
        player.score += 1;
        player.answeredThisQuestion = true;
        send(ws, {type:"answer_result",correct:true,message:"正解！"});
        if (room.players.every(p => p.done || p.answeredThisQuestion)) advanceBattleQuestion(room);
        else broadcast(room);
        return;
      }
      if (room.roundWinner !== null && room.roundWinner !== undefined) return;
      if (Number(msg.answer) !== room.question.answer) {
        send(ws, {type:"answer_result", correct:false, message:"ざんねん！不正解。もう一度挑戦！"});
        return;
      }
      // The first correct answer wins the round; the first message processed by the server gets the point.
      room.roundWinner = idx;
      const points = room.mode === "intermediate" ? 2 : 1;
      room.players[idx].score += points;
      room.answered = new Set(room.players.map((_, i) => i));
      broadcast(room);
      const sortedScores = room.players.map(p => p.score).sort((a, b) => b - a);
      const scoreGap = sortedScores[0] - sortedScores[1];
      if (room.round >= (room.totalRounds || rounds)) {
        if (!room.overtime && scoreGap < 2) {
          room.overtime = true;
        } else if (room.overtime && scoreGap >= 2) {
          finishRoom(room);
          return;
        } else if (!room.overtime) {
          finishRoom(room);
          return;
        }
      }
      setTimeout(() => {
        if (rooms.get(room.code) === room && room.status === "playing" && room.roundWinner === idx) startRound(room);
      }, 1400);
    }
    } catch (error) {
      console.error("Message handler error:", error);
      send(ws, {type:"notice", message:"処理中にエラーが起きました。もう一度試してね。"});
    }
  });
  ws.on("close", () => {
    leaveRoom(ws);
    const user = getUser(ws);
    if (user && user.ws === ws) {
      user.ws = null;
      for (const id of user.friends) {
        const friend = users.get(id);
        if (friend) sendFriends(friend);
      }
    }
  });
});
initDatabase().then(() => server.listen(PORT, () => console.log('Soroban Battle server listening on ' + PORT))).catch(error => { console.error('Database initialization failed:', error); process.exit(1); });
