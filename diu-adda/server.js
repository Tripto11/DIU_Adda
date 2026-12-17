const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const path=require('path');
const app=express();
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:'*'}});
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
let queue=[]; // {id,tags,mode,verifiedOnly,at}
const tagsOf=new Map();
const prefsOf=new Map(); // id -> {mode,verifiedOnly}
const partner=new Map(); // id -> partner id
const aliasOf=new Map(); // id -> alias in current 1-1 chat
const msgOwner=new Map();
const msgStore=new Map();
const blocked=new Map();
const reports=[];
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
function isBanned(socket){const o=offences.get(ipHash(socket));return o&&o.until>Date.now();}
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

function cleanQueue(){queue=queue.filter(q=>io.sockets.sockets.has(q.id)&&!partner.has(q.id));}
function tryMatch(socket){
  cleanQueue();
  const myBlocked=blocked.get(socket.id)||new Set();
  const myTags=tagsOf.get(socket.id)||[];
  const me=prefsOf.get(socket.id)||{mode:'anyone',verifiedOnly:false};
  const ok=q=>{
    if(q.id===socket.id||myBlocked.has(q.id)||(blocked.get(q.id)||new Set()).has(socket.id)) return false;
    // mode: specific modes only meet the same mode or "Anyone"
    if(!(me.mode==='anyone'||q.mode==='anyone'||me.mode===q.mode)) return false;
    // DIU preference pool: if either side opted in, both must have opted in.
    // NOTE: preference flag only — no real email verification behind it yet.
    if(me.verifiedOnly!==q.verifiedOnly) return false;
    return true;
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
    if(!queue.some(q=>q.id===socket.id)) queue.push({id:socket.id,tags:myTags,mode:me.mode,verifiedOnly:me.verifiedOnly,at:Date.now()});
    socket.emit('waiting'); emitStats(); return;
  }
  const otherId=queue.splice(best,1)[0].id;
  const other=io.sockets.sockets.get(otherId);
  if(!other){ tryMatch(socket); return; }
  partner.set(socket.id,otherId); partner.set(otherId,socket.id);
  const myAlias=makeAlias(),theirAlias=makeAlias(myAlias.name);
  aliasOf.set(socket.id,myAlias); aliasOf.set(otherId,theirAlias);
  const shared=myTags.filter(t=>(tagsOf.get(otherId)||[]).includes(t));
  socket.emit('matched',{shared,you:myAlias,partner:theirAlias,mode:me.mode});
  other.emit('matched',{shared,you:theirAlias,partner:myAlias,mode:(prefsOf.get(otherId)||{}).mode||'anyone'});
  emitStats();
}
function endChat(socket,notify=true){
  const pid=partner.get(socket.id);
  queue=queue.filter(q=>q.id!==socket.id);
  if(pid){
    partner.delete(socket.id); partner.delete(pid);
    aliasOf.delete(socket.id); aliasOf.delete(pid);
    if(notify){ const p=io.sockets.sockets.get(pid); if(p) p.emit('partner_left'); }
  }
  emitStats();
}
// Shared guard for 1-1 and Bro Cafe messages. Returns cleaned text or null (already warned).
function guardMessage(socket,raw){
  let msg=String(raw||'').slice(0,1000).trim(); if(!msg) return null;
  if(isBanned(socket)){socket.emit('banned');return null;}
  const now=Date.now();const times=(msgTimes.get(socket.id)||[]).filter(t=>now-t<10000);times.push(now);msgTimes.set(socket.id,times);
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
  if(openMembers.delete(socket.id)){ socket.leave('bro-cafe'); emitStats(); }
}

io.on('connection',socket=>{
  emitStats();
  socket.emit('stats',stats());
  const setPrefs=d=>{
    const t=Array.isArray(d&&d.tags)?d.tags:[];
    tagsOf.set(socket.id,[...new Set(t.map(x=>String(x).slice(0,24)))].slice(0,5));
    const mode=['anyone','just','study'].includes(d&&d.mode)?d.mode:'anyone';
    prefsOf.set(socket.id,{mode,verifiedOnly:!!(d&&d.verifiedOnly)});
  };
  socket.on('start',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setPrefs(d); endChat(socket); tryMatch(socket); });
  socket.on('next',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setPrefs(d); endChat(socket); tryMatch(socket); });
  socket.on('leave',()=>{ endChat(socket); socket.emit('left'); });
  socket.on('message',data=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const rawText=(data&&typeof data==='object')?data.text:data;
    const quoteId=(data&&typeof data==='object'&&data.quoteId)?String(data.quoteId).slice(0,32):null;
    const msg=guardMessage(socket,rawText); if(msg===null) return;
    const payload={id:Date.now().toString(36)+Math.random().toString(36).slice(2,7),text:msg,at:Date.now()};
    let quote=null;
    if(quoteId){const q=msgStore.get(quoteId);if(q&&((q.sender===socket.id&&q.recipient===pid)||(q.sender===pid&&q.recipient===socket.id)))quote={id:quoteId,text:String(q.text).slice(0,160),sender:q.sender};}
    msgOwner.set(payload.id,socket.id);
    msgStore.set(payload.id,{sender:socket.id,recipient:pid,text:msg});
    if(msgOwner.size>1000) msgOwner.delete(msgOwner.keys().next().value);
    if(msgStore.size>1000) msgStore.delete(msgStore.keys().next().value);
    const mine=p=>quote?{id:quote.id,text:quote.text,mine:quote.sender===p}:null;
    socket.emit('sent',{...payload,quote:mine(socket.id)});
    const p=io.sockets.sockets.get(pid); if(p) p.emit('message',{...payload,quote:mine(pid)});
  });
  socket.on('seen',d=>{
    const pid=partner.get(socket.id); if(!pid||!d) return;
    const raw=Array.isArray(d.ids)?d.ids:(d.id?[d.id]:[]);
    const ids=[...new Set(raw.map(x=>String(x).slice(0,32)))].filter(id=>msgOwner.get(id)===pid).slice(0,100);
    if(!ids.length) return;
    ids.forEach(id=>msgOwner.delete(id));
    const p=io.sockets.sockets.get(pid); if(p) p.emit('seen',{ids});
  });
  socket.on('typing',isTyping=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const p=io.sockets.sockets.get(pid); if(p) p.emit('typing',!!isTyping);
  });
  socket.on('report',()=>{
    const pid=partner.get(socket.id);
    if(pid){
      reports.push({at:new Date().toISOString()}); const rp=io.sockets.sockets.get(pid); if(rp)addOffence(rp);
      if(!blocked.has(socket.id)) blocked.set(socket.id,new Set());
      blocked.get(socket.id).add(pid);
      if(!blocked.has(pid)) blocked.set(pid,new Set());
      blocked.get(pid).add(socket.id);
    }
    endChat(socket);
    socket.emit('reported');
  });
  // ---------- Bro Cafe group room ----------
  socket.on('open_join',()=>{
    if(isBanned(socket)){socket.emit('banned');return;}
    pruneOpen();
    if(!openMembers.has(socket.id)){
      openMembers.set(socket.id,makeAlias());
      socket.join('bro-cafe');
    }
    socket.emit('open_joined',{you:openMembers.get(socket.id),history:openHistory,count:openMembers.size});
    emitStats();
  });
  socket.on('open_message',data=>{
    const alias=openMembers.get(socket.id); if(!alias) return;
    const rawText=(data&&typeof data==='object')?data.text:data;
    const msg=guardMessage(socket,rawText); if(msg===null) return;
    pruneOpen();
    const entry={id:Date.now().toString(36)+Math.random().toString(36).slice(2,7),alias,text:msg,at:Date.now()};
    openHistory.push(entry);
    if(openHistory.length>500) openHistory=openHistory.slice(-500);
    io.to('bro-cafe').emit('open_message',entry);
  });
  socket.on('open_leave',()=>{ leaveOpen(socket); socket.emit('open_left'); });
  socket.on('disconnect',()=>{
    endChat(socket); leaveOpen(socket);
    blocked.delete(socket.id); tagsOf.delete(socket.id); prefsOf.delete(socket.id); aliasOf.delete(socket.id); msgTimes.delete(socket.id);
    for(const [mid,owner] of msgOwner) if(owner===socket.id) msgOwner.delete(mid);
    for(const [mid,m] of msgStore) if(m.sender===socket.id||m.recipient===socket.id) msgStore.delete(mid);
    emitStats();
  });
});

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log('DIU_ADDA running on '+PORT));
