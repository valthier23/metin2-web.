const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const DATA_DIR = path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, "{}");

function readUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); }
  catch { return {}; }
}
function writeUsers(users) {
  const tmp = USERS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2));
  fs.renameSync(tmp, USERS_FILE);
}
function cleanName(value) {
  return String(value || "").trim().replace(/[^a-zA-Z0-9_]/g, "").slice(0, 16);
}
function publicCharacter(user) {
  return { name: user.character.name, kingdom: user.character.kingdom, level: user.character.level, x: user.character.x, z: user.character.z, hp: user.character.hp, xp: user.character.xp };
}

app.post("/api/register", async (req, res) => {
  const username = cleanName(req.body.username).toLowerCase();
  const password = String(req.body.password || "");
  const characterName = cleanName(req.body.characterName);
  const kingdom = ["Shinsoo", "Chunjo", "Jinno"].includes(req.body.kingdom) ? req.body.kingdom : "Shinsoo";
  if (username.length < 3 || password.length < 8 || characterName.length < 3) {
    return res.status(400).json({ error: "Usuario y personaje: mínimo 3 caracteres. Contraseña: mínimo 8." });
  }
  const users = readUsers();
  if (users[username]) return res.status(409).json({ error: "Ese usuario ya existe." });
  const passwordHash = await bcrypt.hash(password, 12);
  users[username] = {
    passwordHash,
    character: { name: characterName, kingdom, level: 1, xp: 0, hp: 100, x: 0, z: 7 }
  };
  writeUsers(users);
  res.json({ ok: true, message: "Cuenta creada. Ya podés entrar." });
});

app.post("/api/login", async (req, res) => {
  const username = cleanName(req.body.username).toLowerCase();
  const password = String(req.body.password || "");
  const users = readUsers();
  const user = users[username];
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
  }
  // Token de sesión temporal en memoria: se invalida al reiniciar el servidor.
  const token = require("crypto").randomBytes(32).toString("hex");
  sessions.set(token, username);
  res.json({ ok: true, token, character: publicCharacter(user) });
});

const sessions = new Map();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/world" });
const clients = new Map();
const worldMonsters = [
  { id: "wolf-1", type: "Lobo", x: 5, z: -3, hp: 50, alive: true },
  { id: "wolf-2", type: "Lobo", x: -5, z: -12, hp: 50, alive: true },
  { id: "wolf-3", type: "Lobo", x: 9, z: 5, hp: 50, alive: true },
  { id: "boar-1", type: "Jabalí", x: -10, z: -2, hp: 70, alive: true },
  { id: "boar-2", type: "Jabalí", x: 3, z: -19, hp: 70, alive: true }
];
const MAX_PLAYERS = 100;

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}
function snapshot() {
  return {
    type: "snapshot",
    players: [...clients.values()].map(p => ({ id: p.id, name: p.character.name, kingdom: p.character.kingdom, level: p.character.level, x: p.character.x, z: p.character.z })),
    monsters: worldMonsters
  };
}
function broadcast(payload, except) {
  const data = JSON.stringify(payload);
  for (const ws of wss.clients) if (ws !== except && ws.readyState === WebSocket.OPEN) ws.send(data);
}
function saveCharacter(username, character) {
  const users = readUsers();
  if (!users[username]) return;
  users[username].character = { ...users[username].character, ...character };
  writeUsers(users);
}

wss.on("connection", (ws, req) => {
  if (clients.size >= MAX_PLAYERS) {
    send(ws, { type: "error", message: "El mundo está lleno. Intentá más tarde." });
    return ws.close();
  }
  const url = new URL(req.url, "http://localhost");
  const token = url.searchParams.get("token");
  const username = sessions.get(token);
  const users = readUsers();
  if (!username || !users[username]) {
    send(ws, { type: "error", message: "Sesión inválida. Volvé a iniciar sesión." });
    return ws.close();
  }
  if ([...clients.values()].some(p => p.username === username)) {
    send(ws, { type: "error", message: "Esta cuenta ya está conectada." });
    return ws.close();
  }
  const user = users[username];
  const player = { id: username, username, character: { ...user.character }, lastMove: 0, lastSave: Date.now() };
  clients.set(ws, player);
  send(ws, { type: "welcome", id: player.id, character: publicCharacter(user), world: snapshot() });
  broadcast({ type: "player_join", player: { id: player.id, name: player.character.name, kingdom: player.character.kingdom, level: player.character.level, x: player.character.x, z: player.character.z } }, ws);

  ws.on("message", raw => {
    if (raw.length > 2048) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === "move") {
      const now = Date.now();
      if (now - player.lastMove < 45) return;
      player.lastMove = now;
      const x = Number(msg.x), z = Number(msg.z);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return;
      player.character.x = Math.max(-38, Math.min(38, x));
      player.character.z = Math.max(-38, Math.min(38, z));
      broadcast({ type: "player_move", id: player.id, x: player.character.x, z: player.character.z });
      if (now - player.lastSave > 15000) {
        saveCharacter(username, player.character);
        player.lastSave = now;
      }
    } else if (msg.type === "attack") {
      const monster = worldMonsters.find(m => m.id === msg.monsterId && m.alive);
      if (!monster) return;
      const distance = Math.hypot(player.character.x - monster.x, player.character.z - monster.z);
      if (distance > 4) return;
      monster.hp -= 25;
      let reward = 0;
      if (monster.hp <= 0) {
        monster.hp = 0; monster.alive = false; reward = 35;
        player.character.xp += reward;
        if (player.character.xp >= 100) {
          player.character.xp -= 100;
          player.character.level += 1;
        }
        saveCharacter(username, player.character);
      }
      const event = { type: "monster_update", monster, reward, playerId: player.id, character: publicCharacter({ character: player.character }) };
      broadcast(event);
    } else if (msg.type === "chat") {
      const text = String(msg.text || "").trim().slice(0, 120);
      if (text) broadcast({ type: "chat", name: player.character.name, text, kingdom: player.character.kingdom });
    }
  });

  ws.on("close", () => {
    const current = clients.get(ws);
    if (!current) return;
    saveCharacter(username, current.character);
    clients.delete(ws);
    broadcast({ type: "player_leave", id: current.id });
  });
});

setInterval(() => {
  for (const [ws, p] of clients) saveCharacter(p.username, p.character);
}, 30000);

server.listen(PORT, "0.0.0.0", () => console.log(`METIN2 WEB online en http://localhost:${PORT}`));
