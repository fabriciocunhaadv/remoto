// Servidor de sinalização: serve o visualizador web, repassa mensagens SDP/ICE
// entre o agente (PC remoto) e o visualizador (navegador) e guarda a lista de
// computadores com acesso permanente.
//
// Variáveis de ambiente (configure no painel da Hostinger):
//   TECH_PASSWORD  senha do técnico (obrigatória para usar a lista de computadores)
//   ORG_KEY        código de ativação que o cliente digita para habilitar o acesso permanente
//   DATA_DIR       pasta onde a lista é salva (padrão: ~/.remotedesk-data)
//   TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL  servidor TURN opcional (relay quando a conexão direta falha)
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const TECH_PASSWORD = process.env.TECH_PASSWORD || "";
const ORG_KEY = process.env.ORG_KEY || "";
// primeira pasta gravável entre as candidatas
function pickDataDir() {
  const candidates = [process.env.DATA_DIR, path.join(os.homedir(), ".remotedesk-data"),
    path.join(__dirname, "data"), path.join(os.tmpdir(), "remotedesk-data")].filter(Boolean);
  for (const dir of candidates) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return dir; } catch {}
  }
  return null;
}
const DATA_DIR = pickDataDir();
const DB_FILE = DATA_DIR && path.join(DATA_DIR, "computers.json");
const INDEX = path.join(__dirname, "server", "static", "index.html");
const TOKEN_TTL = 5 * 365 * 24 * 3600 * 1000; // o técnico fica logado até clicar em Sair

const rooms = new Map(); // id -> { password, agent, viewer, unattended }

// ---------- lista persistente de computadores ----------
// id -> { name, clientName, secretHash, lastSeen }
// O arquivo é lido a cada operação (e gravado de forma atômica), para que várias cópias do
// servidor rodando ao mesmo tempo enxerguem as mesmas alterações.
let memory = {};
function readDb() {
  if (!DB_FILE) return memory;
  try { memory = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") console.error("falha ao ler lista:", e.message); }
  return memory;
}
function writeDb(db) {
  memory = db;
  if (!DB_FILE) return false;
  try {
    const tmp = `${DB_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
    return true;
  } catch (e) { console.error("falha ao salvar lista:", e.message); return false; }
}

// ---------- utilitários ----------
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const eqExact = (a, b) => crypto.timingSafeEqual(
  crypto.createHash("sha256").update(String(a)).digest(),
  crypto.createHash("sha256").update(String(b)).digest());
// senha de sessão avulsa: ignora maiúsculas e espaços
const eqPassword = (a, b) => eqExact(String(a).trim().toUpperCase(), String(b).trim().toUpperCase());
const send = (ws, obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

// token do técnico sem estado: sobrevive a reinícios do servidor
const tokenKey = () => crypto.createHash("sha256").update("tok:" + TECH_PASSWORD).digest();
const signToken = (exp) => crypto.createHmac("sha256", tokenKey()).update(String(exp)).digest("hex");
function makeToken() {
  const exp = Date.now() + TOKEN_TTL;
  return `${exp}.${signToken(exp)}`;
}
function validToken(t) {
  if (!TECH_PASSWORD || typeof t !== "string") return false;
  const [exp, sig] = t.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = signToken(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}

const attempts = new Map(); // ip -> { n, reset }
function tooManyAttempts(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) { attempts.set(ip, { n: 1, reset: now + 10 * 60 * 1000 }); return false; }
  return ++a.n > 8;
}
const clientIp = (req) => (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

function readJson(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { resolve({}); } });
  });
}
const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
};
const authed = (req) => validToken((req.headers.authorization || "").replace(/^Bearer /, ""));

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];
  try {
    if (req.method === "GET" && url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (req.method === "GET" && url === "/api/ice") {
      const servers = [{ urls: "stun:stun.l.google.com:19302" }];
      if (process.env.TURN_URLS) {
        servers.push({
          urls: process.env.TURN_URLS.split(",").map((u) => u.trim()).filter(Boolean),
          username: process.env.TURN_USERNAME || "",
          credential: process.env.TURN_CREDENTIAL || "",
        });
      }
      return json(res, 200, servers);
    }
    if (url === "/health") return res.writeHead(200).end(`ok pid=${process.pid} salas=${rooms.size} db=${DB_FILE ? "disco" : "memoria"}`);

    if (req.method === "POST" && url === "/api/login") {
      if (!TECH_PASSWORD) return json(res, 503, { error: "TECH_PASSWORD não configurada no servidor" });
      if (tooManyAttempts(clientIp(req))) return json(res, 429, { error: "Muitas tentativas. Aguarde alguns minutos." });
      const { password } = await readJson(req);
      if (!password || !eqExact(password, TECH_PASSWORD)) return json(res, 401, { error: "Senha incorreta" });
      return json(res, 200, { token: makeToken() });
    }

    if (url.startsWith("/api/computers")) {
      if (!authed(req)) return json(res, 401, { error: "Não autorizado" });
      const parts = url.split("/").filter(Boolean); // api, computers, :id, [rename]
      const db = readDb();
      if (req.method === "GET" && parts.length === 2) {
        const list = Object.entries(db).map(([id, c]) => ({
          id, name: c.name, online: !!rooms.get(id)?.unattended, lastSeen: c.lastSeen,
        }));
        return json(res, 200, list.sort((a, b) => a.name.localeCompare(b.name)));
      }
      const id = parts[2];
      if (id && db[id]) {
        if (req.method === "DELETE" && parts.length === 3) {
          delete db[id];
          return writeDb(db) ? json(res, 200, { ok: true }) : json(res, 500, { error: "Não foi possível salvar no servidor" });
        }
        if (req.method === "POST" && parts[3] === "rename") {
          const { name } = await readJson(req);
          if (!name || !String(name).trim()) return json(res, 400, { error: "Nome vazio" });
          db[id].name = String(name).trim().slice(0, 60);
          return writeDb(db) ? json(res, 200, { ok: true, name: db[id].name })
                             : json(res, 500, { error: "Não foi possível salvar no servidor" });
        }
      }
      return json(res, 404, { error: "Não encontrado" });
    }
    res.writeHead(404).end("not found");
  } catch (e) {
    console.error(e);
    json(res, 500, { error: "Erro interno" });
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = req.url.split("?")[0];
  if (url !== "/ws/agent" && url !== "/ws/viewer") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => (url === "/ws/agent" ? onAgent : onViewer)(ws));
});

function heartbeat(ws) {
  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
}
const fail = (ws, message) => { send(ws, { type: "error", message }); ws.close(); };

function register(ws, data) {
  const id = String(data.id).replace(/\D/g, "");
  if (!id) return fail(ws, "ID inválido"), null;
  const db = readDb();
  const known = db[id];
  const secret = typeof data.deviceSecret === "string" ? data.deviceSecret : "";
  const owner = known && secret.length >= 16 && eqExact(sha(secret), known.secretHash);

  if (data.unattended) {
    if (!ORG_KEY || !eqExact(data.orgKey || "", ORG_KEY)) return fail(ws, "Código de ativação inválido"), null;
    if (secret.length < 16) return fail(ws, "Registro inválido"), null;
    if (known && !owner) return fail(ws, "Este ID já pertence a outro computador"), null;
    // O nome dado pelo técnico prevalece: o cliente só o altera se mudar o nome no próprio programa.
    const clientName = String(data.name || "").trim().slice(0, 60);
    let name;
    if (!known) name = clientName || id;
    else if (known.clientName === undefined) name = known.name;                     // lista antiga: mantém
    else if (clientName && clientName !== known.clientName) name = clientName;      // cliente renomeou
    else name = known.name;                                                         // técnico renomeou: mantém
    db[id] = { name, clientName: clientName || known?.clientName || "", secretHash: sha(secret), lastSeen: Date.now() };
    writeDb(db);
  } else if (known) {
    if (!owner) return fail(ws, "Este ID já pertence a outro computador"), null;
    delete db[id]; // o próprio cliente removeu o vínculo
    writeDb(db);
  }
  rooms.set(id, { password: String(data.password), agent: ws, viewer: null, unattended: !!data.unattended });
  return id;
}

function onAgent(ws) {
  heartbeat(ws);
  let id = null;
  ws.on("message", (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.type === "register" && id === null) {
      id = register(ws, data);
    } else if (id !== null) {
      const room = rooms.get(id);
      if (room && room.viewer) send(room.viewer, data);
    }
  });
  ws.on("close", () => {
    const room = id !== null && rooms.get(id);
    if (room && room.agent === ws) {
      if (room.viewer) room.viewer.close();
      rooms.delete(id);
      const db = readDb();
      if (db[id]) { db[id].lastSeen = Date.now(); writeDb(db); }
    }
  });
}

function onViewer(ws) {
  heartbeat(ws);
  let room = null;
  ws.on("message", (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.type === "join" && room === null) {
      const r = rooms.get(String(data.id).replace(/\D/g, ""));
      const byToken = data.token !== undefined;
      if (byToken) {
        if (!validToken(data.token)) return fail(ws, "Sessão do técnico expirada. Entre novamente.");
        if (!r || !r.unattended) return fail(ws, "Computador offline");
      } else if (!r || !eqPassword(r.password, data.password ?? "")) {
        return fail(ws, "ID ou senha inválidos");
      }
      if (r.viewer) {
        // o técnico autenticado assume a sessão; o acesso avulso continua sendo recusado
        if (!byToken) return fail(ws, "Já existe uma sessão ativa");
        send(r.viewer, { type: "error", message: "Sessão assumida por outro acesso do técnico" });
        r.viewer.close();
      }
      room = r;
      room.viewer = ws;
      send(room.agent, { type: "viewer-joined", unattended: byToken });
    } else if (room !== null) {
      send(room.agent, data);
    }
  });
  ws.on("close", () => {
    if (room && room.viewer === ws) {
      room.viewer = null;
      send(room.agent, { type: "viewer-left" });
    }
  });
}

// derruba conexões mortas (proxies costumam cortar conexões ociosas)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log(`RemoteDesk na porta ${PORT}`));
