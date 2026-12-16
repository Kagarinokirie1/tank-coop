// 仅对本机独立测试服务验证房间协议，避免干扰正在运行的 12321 房间。
const net = require("node:net");
const path = require("node:path");
const assert = require("node:assert/strict");
const {once} = require("node:events");
const {setTimeout: wait} = require("node:timers/promises");
const port = 19532;
process.env.TANK_BIND = "127.0.0.1";
process.env.TANK_PORT = String(port);
require(path.resolve(process.argv[2] || "server.js"));

async function player(name) {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  let buffer = "";
  const log = [];
  socket.setEncoding("utf8");
  socket.on("data", text => {
    const parts = (buffer + text).split("\0");
    buffer = parts.pop();
    log.push(...parts);
  });
  const send = (type, body="") => socket.write('<message type="'+type+'" id="'+name+'">'+body+'</message>\0');
  const count = type => log.filter(msg => msg.includes('type="'+type+'"')).length;
  async function expect(type, n = 1) {
    for(let i=0; i<200 && count(type)<n; i++) await wait(10);
    assert.equal(count(type), n, name+" 的 "+type+" 数量异常");
  }
  send("authenticate","<username>"+name+"</username>");
  send("creategame");
  await expect("result",2);
  return {socket,send,count,log,expect};
}
async function test() {
  const a = await player("A"), b = await player("B");
  a.send("ready");
  b.send("ready");
  await a.expect("gamestate");
  const c = await player("C");
  await c.expect("waitnextround");
  await a.expect("gamestate",2);
  assert.equal(a.count("masterelected"), 1);
  b.send("updatemaster","<data>输入</data>");
  await a.expect("updatemaster");
  a.send("updateslaves","<data>回合</data>");
  await b.expect("updateslaves");
  await c.expect("updateslaves");
  assert.equal(c.count("updatemaster"),0);
  assert.equal(a.count("updateslaves"),0);
  // 模拟 C 暂停处理。A 正常回执，应继续收到全部运动样本。
  const move = (x, keys=2) => b.socket.write('<message type="motion" kind="p" user="B" keys="'+keys+'" x="'+x+'"/>\0');
  for (let i=0; i<120; i+=6) {
    for(let j=i;j<i+6;j++) move(j);
    await a.expect("motion",i+6);
    const mark=a.log.filter(x=>x.includes('type="mark"')).at(-1);
    a.socket.write(mark+"\0");
  }
  await c.expect("motion",24);
  assert.equal(b.count("motion"),0);
  a.send("updateslaves","<data>结算事件</data>");
  await c.expect("updateslaves",2);
  const last=c.log.filter(x=>x.includes('type="mark"')).at(-1);
  c.socket.write(last+"\0");
  await c.expect("motion",25);
  assert(c.log.at(-1).includes('x="119"'));
  for(let i=120;i<200;i++) move(i);
  move(200,16);
  move(201,0);
  await c.expect("motion",50);
  assert(c.log.filter(x=>x.includes('type="motion"')).at(-2).includes('keys="16"'));
  assert(c.log.filter(x=>x.includes('type="motion"')).at(-1).includes('keys="0"'));
  console.log("慢端恢复后只补最新位置，正常端不受阻塞，按下和松开均收到。");
  c.send("leavegame");
  await c.expect("result",3);
  await b.expect("playerleftgame");
  c.send("joingame");
  await c.expect("waitnextround",2);
  a.socket.end();
  await b.expect("resetlobby");
  await b.expect("masterelected",2);
  assert(b.log.filter(x=>x.includes("masterelected")).at(-1).includes("<p>B</p>"));
  c.socket.end();
  await b.expect("resetlobby",2);
  const d=await player("D");
  b.send("ready"); d.send("ready");
  await b.expect("masterelected",3);
  await d.expect("gamestate");
  const extra=[], before=b.count("gamestate");
  for (const name of ["E","F","G","H"]) extra.push(await player(name));
  await b.expect("gamestate",before+4);
  const state=b.log.filter(x=>x.includes('type="gamestate"')).at(-1);
  assert.equal(new Set([...state.matchAll(/<tc>(\d+)<\/tc>/g)].map(m=>m[1])).size,6);
  const seventh=await player("I");
  seventh.send("listgames");
  await seventh.expect("result",3);
  const lists=seventh.log.at(-1).split("<game>").slice(1);
  assert.deepEqual(lists.map(x=>(x.match(/<player>/g)||[]).length),[6,1]);
  assert(!lists[0].includes("<id>I</id>"));
  console.log("六人颜色互异，第七人另开房间。");
  for(const p of extra.concat(seventh)) p.socket.end();
  b.socket.end(); d.socket.end();
  console.log("通过双人开局、第三人中途加入、双向转发、主动退出重入、主机掉线与单人重新组局检查。");
}
test().then(()=>process.exit(0),err=>{ console.error(err); process.exit(1); });
