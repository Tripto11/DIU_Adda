const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const path=require('path');
const app=express();
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:'*'},
  // Keep-alive tuning: ping often so mobile networks / proxies don't silently
  // drop an idle chat after a few minutes; allow a generous pong window.
  pingInterval:15000,pingTimeout:60000,
  // Socket.io's own short-window recovery (restores missed packets), plus our
  // longer session grace below for real network drops.
  connectionStateRecovery:{maxDisconnectionDuration:2*60*1000,skipMiddlewares:true}});
app.use(express.json({limit:'16kb'}));
app.use(express.static(path.join(__dirname,'public')));

// ---------- Fun anonymous aliases (fresh every chat / room join) ----------
const ADJ=['Cha','Library','Campus','Midnight','Monsoon','Golden','Curious','Sleepy','Brave','Mellow','Cosmic','Velvet','Amber','Silent','Jolly','Witty','Dreamy','Peppy','Rustic','Neon','Misty','Solar','Lunar','Crimson','Azure','Emerald','Cozy','Swift','Gentle','Bold'];
const NOUN=['Owl','Fox','Tiger','Panda','Falcon','Lotus','Comet','River','Banyan','Sparrow','Dolphin','Phoenix','Koala','Heron','Mango','Lantern','Voyager','Scholar','Nomad','Poet','Sailor','Falconer','Firefly','Monsoon','Palm','Starling','Otter','Lynx','Crane','Willow'];
const COLORS=['#f97316','#a855f7','#2dd4bf','#f43f5e','#38bdf8','#facc15','#34d399','#fb7185','#818cf8','#fbbf24'];
function makeAlias(exclude){
  for(let i=0;i<40;i++){
    const name=ADJ[Math.floor(Math.random()*ADJ.length)]+' '+NOUN[Math.floor(Math.random()*NOUN.length)];
    if(name!==exclude) return {name,initials:name.split(' ').map(w=>w[0]).join(''),color:COLORS[Math.floor(Math.random()*COLORS.length)]};
  }
  const name='Cha Owl';return{name,initials:'CO',color:COLORS[0]};
}

// ---------- State ----------
let queue=[]; // {id,tags,mode,at}
const tagsOf=new Map();
const prefsOf=new Map(); // id -> {mode}
const partner=new Map(); // id -> partner id
const aliasOf=new Map(); // id -> alias in current 1-1 chat
const msgOwner=new Map();
const msgStore=new Map();
const blocked=new Map();
const reports=[]; // in-memory: {id,at,reason,room,reportedAlias,reporterAlias,reportedHash,status}
const manualBans=new Map(); // ipHash -> until timestamp
let reportSeq=0;
// ---------- Sessions: a chat survives temporary disconnects ----------
// Identity is a client-generated session id (sessionStorage), not socket.id,
// so a dropped/reconnected socket resumes the same chat instead of ending it.
const GRACE_MS=4*60*1000; // partner waits this long for a reconnect
const sessions=new Map(); // sid -> {sid,socketId,hash,timer,pending[]}
function sockOf(sid){const sess=sessions.get(sid);return sess&&sess.socketId?io.sockets.sockets.get(sess.socketId):null;}
function destroySession(sid){
  const sess=sessions.get(sid); if(!sess) return;
  clearTimeout(sess.timer); sessions.delete(sid);
  endChat({data:{sid}}); // notifies partner only now, after grace expired
  queue=queue.filter(q=>q.id!==sid);
  openMembers.delete(sid);
  blocked.delete(sid); tagsOf.delete(sid); prefsOf.delete(sid); aliasOf.delete(sid); msgTimes.delete(sid);
  for(const [mid,owner] of msgOwner) if(owner===sid) msgOwner.delete(mid);
  for(const [mid,m] of msgStore) if(m.sender===sid||m.recipient===sid) msgStore.delete(mid);
  emitStats();
}
// Bro Cafe group room (in-memory only, messages vanish after 6 hours)
const OPEN_TTL=6*60*60*1000;
let openHistory=[]; // {id,alias,text,at}
const openMembers=new Map(); // socket id -> alias
function pruneOpen(){const cut=Date.now()-OPEN_TTL;openHistory=openHistory.filter(m=>m.at>cut);}
setInterval(pruneOpen,10*60*1000).unref();

// --- Anti-harassment (anonymous: only hashed IP + socket, no identity stored) ---
const crypto=require('crypto');
const BAD=['fuck','shit','bitch','bastard','asshole','dick','pussy','whore','slut','rape','kill you','kys','nude','sex chat','send pic','khanki','magi','chudi','chod','bal','sala','harami','kutta','shuar','bokachoda','madarchod','bhenchod','randi','lund','gaand','chutiya','behenchod','tor ma','tui sala','fucker','motherfucker'];
const offences=new Map();
const msgTimes=new Map();
function ipHash(socket){const ip=(socket.handshake.headers['x-forwarded-for']||socket.handshake.address||'').split(',')[0].trim();return crypto.createHash('sha256').update(ip).digest('hex').slice(0,16);}
function isBanned(socket){const h=ipHash(socket);const o=offences.get(h);return (o&&o.until>Date.now())||(manualBans.get(h)||0)>Date.now();}
function isHashBanned(h){const o=offences.get(h);return !!((o&&o.until>Date.now())||(manualBans.get(h)||0)>Date.now());}
function addOffence(socket){const h=ipHash(socket);const o=offences.get(h)||{count:0,until:0};o.count++;if(o.count>=3)o.until=Date.now()+10*60*1000;offences.set(h,o);return o;}
function maskBad(text){let hit=false;let out=text;for(const w of BAD){const re=new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi');if(re.test(out)){hit=true;out=out.replace(re,'***');}}return{out,hit};}

// --- No numbers / links (keep chats anonymous & on-platform) ---
function hasLinkOrNumber(text){
  const t=String(text);
  if(/https?:\/\/|www\./i.test(t)) return true;
  if(/\b[a-z0-9][a-z0-9-]*\.(com|net|org|io|me|bd|edu|info|xyz|link|site|online|app|co|tv|gg|ly|to)\b/i.test(t)) return true;
  if(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(t)) return true; // email
  // phone-like: 7+ digits, allowing spaces/dashes/dots/parens/+ between them
  const digitRuns=t.match(/\+?\d[\d\s().-]{5,}\d/g)||[];
  for(const run of digitRuns){ if(run.replace(/\D/g,'').length>=7) return true; }
  return false;
}
const LINK_WARNING='Links, emails and phone numbers are not allowed here — keep the adda anonymous and on DIU_ADDA.';

function stats(){return{online:io.engine.clientsCount,chats:Math.floor(partner.size/2),open:openMembers.size};}
function emitStats(){io.emit('stats',stats());io.emit('online',io.engine.clientsCount);}
app.get('/health',(req,res)=>res.json({ok:true,...stats()}));
// ---------- Admin dashboard (ADMIN_KEY env, header x-admin-key) ----------
function adminOk(req){const key=process.env.ADMIN_KEY;if(!key)return false;const given=String(req.headers['x-admin-key']||'');try{return given.length===key.length&&crypto.timingSafeEqual(Buffer.from(given),Buffer.from(key));}catch(e){return false;}}
function requireAdmin(req,res,next){if(!process.env.ADMIN_KEY)return res.status(503).json({error:'ADMIN_KEY env is not set on the server'});if(!adminOk(req))return res.status(401).json({error:'Wrong admin key'});next();}
function adminStats(){const now=Date.now();let bans=0;for(const [,u] of manualBans)if(u>now)bans++;for(const [,o] of offences)if(o.until>now)bans++;return{...stats(),queue:queue.length,reports:reports.length,openReports:reports.filter(r=>r.status==='open').length,activeBans:bans,uptimeSec:Math.floor(process.uptime())};}
app.get('/api/admin/stats',requireAdmin,(req,res)=>res.json(adminStats()));
app.get('/api/admin/reports',requireAdmin,(req,res)=>res.json({reports:[...reports].reverse().map(r=>({...r,banned:isHashBanned(r.reportedHash)}))}));
app.post('/api/admin/ban',requireAdmin,(req,res)=>{const h=String((req.body||{}).hash||'');const mins=Math.min(Math.max(Number((req.body||{}).minutes)||60,1),60*24*30);if(!/^[a-f0-9]{16}$/.test(h))return res.status(400).json({error:'Bad hash'});manualBans.set(h,Date.now()+mins*60*1000);for(const sck of io.sockets.sockets.values())if(ipHash(sck)===h){endChat(sck);leaveOpen(sck);sck.emit('banned');}res.json({ok:true,hash:h,minutes:mins});});
app.post('/api/admin/unban',requireAdmin,(req,res)=>{const h=String((req.body||{}).hash||'');manualBans.delete(h);const o=offences.get(h);if(o){o.until=0;o.count=0;}res.json({ok:true,hash:h});});
app.post('/api/admin/reports/:id/resolve',requireAdmin,(req,res)=>{const r=reports.find(x=>x.id===Number(req.params.id));if(!r)return res.status(404).json({error:'Not found'});r.status='resolved';res.json({ok:true});});
app.get('/admin',(req,res)=>{res.type('html').send(ADMIN_HTML);});
const ADMIN_HTML=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DIU_ADDA Admin</title><style>body{font-family:system-ui;background:#0a0a12;color:#e2e8f0;margin:0;padding:20px}h1{font-size:22px}.card{background:#ffffff10;border:1px solid #ffffff24;border-radius:16px;padding:16px;margin:14px 0}input,button{padding:10px 14px;border-radius:10px;border:1px solid #ffffff33;background:#111827;color:#fff}button{cursor:pointer;font-weight:700}.grid{display:flex;gap:10px;flex-wrap:wrap}.stat{background:#ffffff10;border-radius:12px;padding:12px 16px}.stat b{display:block;font-size:22px}table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:8px;border-bottom:1px solid #ffffff1a;text-align:left;vertical-align:top}.err{color:#fda4af}</style></head><body>
<h1>DIU_ADDA — Report Dashboard</h1>
<div class="card" id="login"><p>Enter the ADMIN_KEY set in Render environment variables.</p><input type="password" id="key" placeholder="Admin key"> <button onclick="login()">Open dashboard</button> <span class="err" id="err"></span></div>
<div id="dash" style="display:none"><div class="grid" id="stats"></div><div class="card"><button onclick="load()">Refresh</button> <button onclick="logout()">Logout</button><h3>Reports (in-memory, reset on restart)</h3><div id="reports"></div></div></div>
<script>
let K=sessionStorage.getItem('adminKey')||'';
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(p,m){const r=await fetch(p,{method:m||'GET',headers:{'x-admin-key':K,'content-type':'application/json'}});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||r.status);return d;}
async function login(){K=document.getElementById('key').value;try{await api('/api/admin/stats');sessionStorage.setItem('adminKey',K);show();}catch(e){document.getElementById('err').textContent=e.message;}}
function logout(){sessionStorage.removeItem('adminKey');location.reload();}
function show(){document.getElementById('login').style.display='none';document.getElementById('dash').style.display='block';load();}
async function load(){try{const s=await api('/api/admin/stats');document.getElementById('stats').innerHTML=[['Online',s.online],['Chats',s.chats],['Bro Cafe',s.open],['Queue',s.queue],['Reports',s.reports],['Open reports',s.openReports],['Active bans',s.activeBans]].map(x=>'<div class="stat"><b>'+x[1]+'</b>'+x[0]+'</div>').join('');
const d=await api('/api/admin/reports');document.getElementById('reports').innerHTML=d.reports.length?'<table><tr><th>Time</th><th>Reported</th><th>By</th><th>Reason</th><th>Status</th><th>Action</th></tr>'+d.reports.map(r=>'<tr><td>'+esc(new Date(r.at).toLocaleString())+'</td><td>'+esc(r.reportedAlias)+'<br><small>'+esc(r.reportedHash)+(r.banned?' · BANNED':'')+'</small></td><td>'+esc(r.reporterAlias)+'</td><td>'+esc(r.reason)+'</td><td>'+esc(r.status)+'</td><td>'+(r.banned?'<button onclick="act(\'/api/admin/unban\',\''+r.reportedHash+'\')">Unban</button>':'<button onclick="act(\'/api/admin/ban\',\''+r.reportedHash+'\')">Ban 60m</button>')+' <button onclick="resolveR('+r.id+')">Resolve</button></td></tr>').join('')+'</table>':'No reports yet.';}catch(e){alert(e.message);}}
async function act(p,hash){await fetch(p,{method:'POST',headers:{'x-admin-key':K,'content-type':'application/json'},body:JSON.stringify({hash,minutes:60})});load();}
async function resolveR(id){await fetch('/api/admin/reports/'+id+'/resolve',{method:'POST',headers:{'x-admin-key':K}});load();}
if(K)show();
</script></body></html>`;
function cleanQueue(){queue=queue.filter(q=>sessions.has(q.id)&&!partner.has(q.id));}
function tryMatch(socket){
  cleanQueue();
  const sid=socket.data.sid;
  const myBlocked=blocked.get(sid)||new Set();
  const myTags=tagsOf.get(sid)||[];
  const me=prefsOf.get(sid)||{mode:'anyone'};
  const ok=q=>{
    if(q.id===sid||myBlocked.has(q.id)||(blocked.get(q.id)||new Set()).has(sid)) return false;
    if(!sockOf(q.id)) return false; // don't match someone mid-reconnect
    // mode: specific modes only meet the same mode or "Anyone"
    if(!(me.mode==='anyone'||q.mode==='anyone'||me.mode===q.mode)) return false;    return true;
  };
  // rank: exact mode match first, then shared interests, then longest waiting
  let best=-1,bestScore=-1;
  queue.forEach((q,i)=>{
    if(!ok(q)) return;
    let score=0;
    if(me.mode!=='anyone'&&q.mode===me.mode) score+=4;
    score+=q.tags.filter(t=>myTags.includes(t)).length*2;
    if(score>bestScore){bestScore=score;best=i;}
  });
  if(best===-1){
    if(!queue.some(q=>q.id===sid)) queue.push({id:sid,tags:myTags,mode:me.mode,at:Date.now()});
    socket.emit('waiting'); emitStats(); return;
  }
  const otherId=queue.splice(best,1)[0].id;
  const other=sockOf(otherId);
  if(!other){ tryMatch(socket); return; }
  partner.set(sid,otherId); partner.set(otherId,sid);
  const myAlias=makeAlias(),theirAlias=makeAlias(myAlias.name);
  aliasOf.set(sid,myAlias); aliasOf.set(otherId,theirAlias);
  const shared=myTags.filter(t=>(tagsOf.get(otherId)||[]).includes(t));
  socket.emit('matched',{shared,you:myAlias,partner:theirAlias,mode:me.mode});
  other.emit('matched',{shared,you:theirAlias,partner:myAlias,mode:(prefsOf.get(otherId)||{}).mode||'anyone'});
  emitStats();
}
function endChat(socket,notify=true){
  const sid=socket.data.sid;
  const pid=partner.get(sid);
  queue=queue.filter(q=>q.id!==sid);
  if(pid){
    partner.delete(sid); partner.delete(pid);
    aliasOf.delete(sid); aliasOf.delete(pid);
    if(notify){ const p=sockOf(pid); if(p) p.emit('partner_left'); }
  }
  emitStats();
}
// Shared guard for 1-1 and Bro Cafe messages. Returns cleaned text or null (already warned).
function guardMessage(socket,raw){
  let msg=String(raw||'').slice(0,1000).trim(); if(!msg) return null;
  if(isBanned(socket)){socket.emit('banned');return null;}
  const now=Date.now();const times=(msgTimes.get(socket.data.sid)||[]).filter(t=>now-t<10000);times.push(now);msgTimes.set(socket.data.sid,times);
  if(times.length>12){socket.emit('warning','Slow down — too many messages. Spam is not allowed.');socket.emit('message_blocked');return null;}
  if(hasLinkOrNumber(msg)){socket.emit('warning',LINK_WARNING);socket.emit('message_blocked');return null;}
  const {out,hit}=maskBad(msg);
  if(hit){
    const o=addOffence(socket);
    socket.emit('warning',o.until>now?'Repeated abusive language — you are temporarily banned for 10 minutes.':'Abusive words are not allowed on DIU_ADDA. Warning '+o.count+'/3 — repeat and you will be banned.');
    if(o.until>now){endChat(socket);leaveOpen(socket);socket.emit('banned');socket.emit('message_blocked');return null;}
    msg=out;
  }
  return msg;
}
function leaveOpen(socket){
  if(openMembers.delete(socket.data.sid)){ socket.leave('bro-cafe'); emitStats(); }
}

io.on('connection',socket=>{
  const sid=String((socket.handshake.auth&&socket.handshake.auth.sessionId)||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64)||socket.id;
  socket.data.sid=sid;
  let sess=sessions.get(sid);
  const isResume=!!sess;
  if(!sess){ sess={sid,socketId:socket.id,hash:ipHash(socket),timer:null,pending:[]}; sessions.set(sid,sess); }
  else{
    clearTimeout(sess.timer); sess.timer=null;
    const old=io.sockets.sockets.get(sess.socketId);
    if(old&&old.id!==socket.id) old.disconnect(true); // same session, newer socket wins
    sess.socketId=socket.id; sess.hash=ipHash(socket);
  }
  emitStats();
  socket.emit('stats',stats());
  if(isResume){
    const pid=partner.get(sid);
    if(pid&&aliasOf.get(sid)){
      socket.emit('resumed',{you:aliasOf.get(sid),partner:aliasOf.get(pid)});
      const p=sockOf(pid); if(p) p.emit('partner_back');
    }else if(openMembers.has(sid)){
      socket.join('bro-cafe');
      socket.emit('open_resumed',{you:openMembers.get(sid),count:openMembers.size});
    }else if(queue.some(q=>q.id===sid)){
      socket.emit('waiting'); tryMatch(socket);
    }else{
      socket.emit('session_lost'); // server restarted / grace expired
    }
    if(sess.pending.length){ const pend=sess.pending.splice(0); pend.forEach(m=>socket.emit('message',m)); }
  }
  socket.on('ping_alive',()=>{}); // client heartbeat keeps proxies awake
  const setPrefs=d=>{
    const t=Array.isArray(d&&d.tags)?d.tags:[];
    tagsOf.set(sid,[...new Set(t.map(x=>String(x).slice(0,24)))].slice(0,5));
    const mode=['anyone','just','study'].includes(d&&d.mode)?d.mode:'anyone';
    prefsOf.set(sid,{mode});
  };  socket.on('start',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setPrefs(d); endChat(socket); tryMatch(socket); });
  socket.on('next',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setPrefs(d); endChat(socket); tryMatch(socket); });
  socket.on('leave',()=>{ endChat(socket); socket.emit('left'); });
  socket.on('message',data=>{
    const pid=partner.get(sid); if(!pid) return;
    const rawText=(data&&typeof data==='object')?data.text:data;
    const quoteId=(data&&typeof data==='object'&&data.quoteId)?String(data.quoteId).slice(0,32):null;
    const msg=guardMessage(socket,rawText); if(msg===null) return;
    const payload={id:Date.now().toString(36)+Math.random().toString(36).slice(2,7),text:msg,at:Date.now()};
    let quote=null;
    if(quoteId){const q=msgStore.get(quoteId);if(q&&((q.sender===sid&&q.recipient===pid)||(q.sender===pid&&q.recipient===sid)))quote={id:quoteId,text:String(q.text).slice(0,160),sender:q.sender};}
    msgOwner.set(payload.id,sid);
    msgStore.set(payload.id,{sender:sid,recipient:pid,text:msg});
    if(msgOwner.size>1000) msgOwner.delete(msgOwner.keys().next().value);
    if(msgStore.size>1000) msgStore.delete(msgStore.keys().next().value);
    const mine=p=>quote?{id:quote.id,text:quote.text,mine:quote.sender===p}:null;
    socket.emit('sent',{...payload,quote:mine(sid)});
    const p=sockOf(pid);
    if(p) p.emit('message',{...payload,quote:mine(pid)});
    else{ const ps=sessions.get(pid); if(ps&&ps.pending.length<50) ps.pending.push({...payload,quote:mine(pid)}); } // delivered on reconnect
  });
  socket.on('seen',d=>{
    const pid=partner.get(sid); if(!pid||!d) return;
    const raw=Array.isArray(d.ids)?d.ids:(d.id?[d.id]:[]);
    const ids=[...new Set(raw.map(x=>String(x).slice(0,32)))].filter(id=>msgOwner.get(id)===pid).slice(0,100);
    if(!ids.length) return;
    ids.forEach(id=>msgOwner.delete(id));
    const p=sockOf(pid); if(p) p.emit('seen',{ids});
  });
  socket.on('typing',isTyping=>{
    const pid=partner.get(sid); if(!pid) return;
    const p=sockOf(pid); if(p) p.emit('typing',!!isTyping);
  });
  socket.on('report',d=>{
    const pid=partner.get(sid);
    if(pid){
      const reason=String((d&&d.reason)||'No reason given').slice(0,200);
      reports.push({id:++reportSeq,at:new Date().toISOString(),reason,room:'1-to-1',reportedAlias:(aliasOf.get(pid)||{}).name||'Stranger',reporterAlias:(aliasOf.get(sid)||{}).name||'Stranger',reportedHash:(sessions.get(pid)||{}).hash||ipHash(socket),status:'open'});
      if(reports.length>500)reports.splice(0,reports.length-500);
      const rp=sockOf(pid); if(rp)addOffence(rp);
      if(!blocked.has(sid)) blocked.set(sid,new Set());
      blocked.get(sid).add(pid);
      if(!blocked.has(pid)) blocked.set(pid,new Set());
      blocked.get(pid).add(sid);
    }
    endChat(socket);
    socket.emit('reported');
  });
  // ---------- Bro Cafe group room ----------
  socket.on('open_join',()=>{
    if(isBanned(socket)){socket.emit('banned');return;}
    pruneOpen();
    if(!openMembers.has(sid)){
      const a=makeAlias();openMembers.set(sid,a);
      socket.join('bro-cafe');
    }
    socket.emit('open_joined',{you:openMembers.get(sid),history:openHistory,count:openMembers.size});
    emitStats();
  });
  socket.on('open_message',data=>{
    const alias=openMembers.get(sid); if(!alias) return;
    const rawText=(data&&typeof data==='object')?data.text:data;
    const quoteId=(data&&typeof data==='object'&&data.quoteId)?String(data.quoteId).slice(0,32):null;
    const msg=guardMessage(socket,rawText); if(msg===null) return;
    pruneOpen();
    let quote=null;
    if(quoteId){const q=openHistory.find(m=>m.id===quoteId);if(q)quote={id:quoteId,text:String(q.text).slice(0,160),aliasName:q.alias&&q.alias.name?q.alias.name:'Stranger'};}
    const entry={id:Date.now().toString(36)+Math.random().toString(36).slice(2,7),alias,text:msg,at:Date.now(),quote};
    openHistory.push(entry);
    if(openHistory.length>500) openHistory=openHistory.slice(-500);
    io.to('bro-cafe').emit('open_message',entry);
  });
  socket.on('open_leave',()=>{ leaveOpen(socket); socket.emit('open_left'); });
  socket.on('disconnect',()=>{
    const sess=sessions.get(sid);
    if(!sess||sess.socketId!==socket.id) return; // replaced by a newer socket
    sess.socketId=null;
    // Don't end the chat yet: the partner sees "reconnecting" and the session
    // (chat, queue spot, Bro Cafe alias) is held for GRACE_MS.
    const pid=partner.get(sid);
    if(pid){ const p=sockOf(pid); if(p){ p.emit('partner_reconnecting'); p.emit('typing',false); } }
    clearTimeout(sess.timer);
    sess.timer=setTimeout(()=>destroySession(sid),GRACE_MS);
    if(sess.timer.unref) sess.timer.unref();
    emitStats();
  });
});

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log('DIU_ADDA running on '+PORT));
