
const net = require("net");
const PORT = Number(process.env.TANK_PORT || 12321);
const POLICY = '<?xml version="1.0"?><cross-domain-policy><allow-access-from domain="*" to-ports="*"/></cross-domain-policy>';
function attr(msg, n) { const m = msg.match(new RegExp(n + '\\s*=\\s*"([^"]*)"')); return m ? m[1] : ""; }
function tag(msg, n) { const m = msg.match(new RegExp("<" + n + ">([\\s\\S]*?)</" + n + ">")); return m ? m[1] : ""; }
function send(sock, xml) { if (!sock.destroyed) sock.write(xml + "\0"); }

// 每个接收者独立确认进度。客户端处理不过来时，每个运动对象只保留最新坐标。
// 按键边沿、首次出现及击杀等事件不排队合并。
function resetFlow(sock) {
  sock.motion = { pending: new Map(), last: new Map(), sent: 0, seen: 0, epoch: (sock.motion?.epoch || 0) + 1 };
}
function deliver(sock, msg) {
  const flow = sock.motion;
  send(sock, msg);
  if (++flow.sent % 6 === 0) {
    send(sock, '<message type="mark" epoch="'+flow.epoch+'" seq="'+flow.sent+'"/>');
  }
}
function saturated(sock) {
  return sock.writableNeedDrain || sock.motion.sent - sock.motion.seen >= 24;
}
function flush(sock) {
  if (sock.destroyed) return;
  for (const [key, value] of sock.motion.pending) {
    if (saturated(sock)) break;
    sock.motion.pending.delete(key);
    deliver(sock, value);
  }
}
function relayMotion(ctx, msg) {
  const room = ctx.room;
  if (!room?.started) return;
  const kind = attr(msg, "kind"), name = attr(msg, "user");
  if (kind === "h") {
    if (room.players[0].sock !== ctx.sock) return;
  } else if ((kind !== "p" && kind !== "r") || name !== ctx.name) return;
  const key = kind + ":" + name;
  const change = kind === "p" ? attr(msg, "keys") : attr(msg, "uid");
  for (const {sock} of room.players) {
    if (sock === ctx.sock || sock.destroyed) continue;
    const flow = sock.motion;
    const edge = flow.last.get(key) !== change;
    flow.last.set(key, change);
    if (edge || !saturated(sock)) {
      flow.pending.delete(key);
      deliver(sock, msg);
    } else {
      flow.pending.set(key, msg);
    }
  }
}

// 每个位置一种颜色（tc=炮塔色, kc=车体色），第 2、3 人原来共用一个粉色，现在分开
const PALETTE = [
  { tc: 0x666666, kc: 0x262626 }, // 1 号 深灰
  { tc: 0xFC63C4, kc: 0xFF3377 }, // 2 号 粉
  { tc: 0x33CCFF, kc: 0x0077AA }, // 3 号 青蓝
  { tc: 0xFF9933, kc: 0xB34700 }, // 4 号 橙
  { tc: 0x73DA52, kc: 0x28892B }, // 5 号 绿
  { tc: 0xB58AFF, kc: 0x6936C4 }, // 6 号 紫
];

const rooms = new Map();
let nextRoom = 1000;

function pXml(p) {
  return '<player><id>' + p.name + '</id><tc>' + p.tc + '</tc><bc>' + p.kc + '</bc>'
       + '<a3>0</a3><a4>0</a4><a5>0</a5><a6>0</a6><a7>0</a7><exp>0</exp></player>';
}
function gameStateXml(room) {
  let act = '';
  for (const p of room.players) act += pXml(p);
  return '<message type="gamestate"><active>' + act + '</active><queued></queued></message>';
}
function roomItemXml(r) {
  let act = '';
  for (const p of r.players) act += pXml(p);
  return '<game><id>' + r.id + '</id><name>' + r.name + '</name>'
       + '<players><active>' + act + '</active><queued></queued></players></game>';
}
function listGamesXml(id) {
  let list = '';
  for (const r of rooms.values()) list += roomItemXml(r);
  return '<message type="result" id="' + id + '"><e></e><v>true</v>'
       + '<games><current>' + rooms.size + '</current><random>false</random><max>20</max>'
       + '<list>' + list + '</list></games></message>';
}
const READY_FALLBACK_MS = 60000;
function tryStart(room) {
  if (room.started) return;
  const alive = room.players.filter((p) => p.sock && !p.sock.destroyed);
  if (alive.length >= 2 && alive.every((p) => p.ready)) startRoom(room);
}
function armFallback(room) {
  if (room.fallback) return;
  room.fallback = setTimeout(() => {
    room.fallback = null;
    if (room.players.length >= 2 && !room.started) {
      console.log("等待准备超时，开始对局", room.id);
      startRoom(room);
    }
  }, READY_FALLBACK_MS);
}
function startRoom(room) {
  if (room.started) return;
  room.started = true;
  if (room.fallback) { clearTimeout(room.fallback); room.fallback = null; }
  console.log("房间", room.id, "开局，人数", room.players.length);
  for (const p of room.players) send(p.sock, '<message type="masterelected"><p>' + room.players[0].name + '</p></message>');
  for (const p of room.players) send(p.sock, gameStateXml(room));
}

// 离开房间与断开连接共用清理逻辑。换主机时重新开一局，避免继承残缺的倒计时和弹道。
function leaveRoom(ctx) {
  const room = ctx.room;
  if (!room) return;
  ctx.room = null;
  resetFlow(ctx.sock);
  for (const p of room.players) {
    for (const kind of ["p","h","r"]) {
      p.sock.motion.pending.delete(kind + ":" + ctx.name);
      p.sock.motion.last.delete(kind + ":" + ctx.name);
    }
  }
  const wasMaster = room.players[0].sock === ctx.sock;
  room.players = room.players.filter(p => p.sock !== ctx.sock);
  if (!room.players.length) {
    clearTimeout(room.fallback);
    rooms.delete(room.id);
    return;
  }
  for (const p of room.players) send(p.sock, '<message type="playerleftgame"><p>' + ctx.name + '</p></message>');
  if (room.players.length < 2 && room.fallback) {
    clearTimeout(room.fallback);
    room.fallback = null;
  }
  if (room.started && (wasMaster || room.players.length < 2)) {
    room.started = false;
    for (const p of room.players) {
      p.ready = room.players.length >= 2;
      send(p.sock, '<message type="resetlobby">' + ctx.name + '</message>');
    }
    tryStart(room);
  } else if (room.started) {
    for (const p of room.players) send(p.sock, gameStateXml(room));
  } else {
    tryStart(room);
  }
}

net.createServer((sock) => {
  resetFlow(sock);
  sock.on("drain", () => flush(sock));
  sock.setNoDelay(true);
  sock.setEncoding("utf8");
  const ctx = { name: "anon", room: null, sock };
  console.log("玩家连接", sock.remoteAddress);
  let buf = "";
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\0")) !== -1) {
      const msg = buf.slice(0, i); buf = buf.slice(i + 1);
      const type = attr(msg, "type");
      if (type === "mark") {
        const seq = Number(attr(msg, "seq"));
        const flow = sock.motion;
        if (Number(attr(msg, "epoch")) === flow.epoch && seq > flow.seen && seq <= flow.sent) {
          flow.seen = seq;
          flush(sock);
        }
        continue;
      }
      if (type === "motion") { relayMotion(ctx, msg); continue; }
      const id = attr(msg, "id");
      if (msg.indexOf("policy-file-request") !== -1) { sock.write(POLICY + "\0"); continue; }

      if (type === "ping") send(sock, '<message type="ping" id="' + id + '"/>');
      else if (type === "authenticate") {
        ctx.name = tag(msg, "username") || "anon";
        send(sock, '<message type="result" id="' + id + '"><e></e><v>true</v></message>');
      }
      else if (type === "listgames") send(sock, listGamesXml(id));
      else if (type === "creategame" || type === "joingame") {
        let target = ctx.room;
        if (!target) {
          for (const r of rooms.values()) if (r.players.length > 0 && r.players.length < PALETTE.length) { target = r; break; }
        }
        if (target) {
          if (!target.players.some((p) => p.sock === sock)) {
            const c = PALETTE.find(color => !target.players.some(p => p.tc === color.tc));
            const wasStarted = target.started;
            target.players.push({ name: ctx.name, tc: c.tc, kc: c.kc, sock, ready: false });
            for (const p of target.players) if (p.sock !== sock) send(p.sock, '<message type="playerjoinedgame"><p>' + ctx.name + '</p></message>');
            if (wasStarted) {
              console.log("中途加入，将在下局出场", ctx.name);
              target.players[target.players.length - 1].ready = true;
              send(sock, '<message type="waitnextround"/>');
              // 已进入战场的客户端暂存名单，到换局再应用。
              for (const q of target.players) send(q.sock, gameStateXml(target));
            }
          }
          ctx.room = target;
        } else {
          const rid = String(nextRoom++);
          target = { id: rid, name: ctx.name, players: [{ name: ctx.name, tc: PALETTE[0].tc, kc: PALETTE[0].kc, sock, ready: false }] };
          rooms.set(rid, target); ctx.room = target;
          console.log("房间", rid, "创建者", ctx.name);
        }
        send(sock, '<message type="result" id="' + id + '"><e></e><v>true</v></message>');
        if (!target.started) {
          if (target.players.length >= 2) armFallback(target);
          tryStart(target);
        }
      }
      else if (type === "ready") {
        const room = ctx.room;
        const p = room && room.players.find((x) => x.sock === sock);
        if (p) {
          p.ready = true;
          console.log("玩家已准备", ctx.name, "房间", room.id);
          for (const q of room.players) send(q.sock, '<message type="readystate"><p>' + ctx.name + '</p></message>');
          tryStart(room);
        }
      }
      else if (type === "leavegame") {
        leaveRoom(ctx);
        send(sock, '<message type="result" id="' + id + '"><e></e><v>true</v></message>');
      }
      else if (type === "updateslaves" || type === "updatemaster") {
        const room = ctx.room;
        if (!room || !room.started) continue;
        const master = room.players[0].sock;
        if (type === "updatemaster" && sock !== master) send(master, msg);
        if (type === "updateslaves" && sock === master) {
          if (msg.includes("<data>maze:") || msg.includes("<data>cleanup:")) {
            for (const p of room.players) resetFlow(p.sock);
          }
          for (const p of room.players) if (p.sock !== master) send(p.sock, msg);
        }
      }
      else send(sock, '<message type="result" id="' + id + '"><e></e><v>true</v></message>');
    }
  });
  sock.on("close", () => leaveRoom(ctx));
  sock.on("error", () => {});
}).listen(PORT, process.env.TANK_BIND || "0.0.0.0", () => console.log("联机服务已启动，端口 " + PORT));
