const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const path=require('path');
const app=express();
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:'*'}});
app.use(express.static(path.join(__dirname,'public')));
app.get('/health',(req,res)=>res.json({ok:true,online:io.engine.clientsCount}));

let queue=[]; // {id,tags,at}
const tagsOf=new Map();
const partner=new Map(); // id -> partner id
const msgOwner=new Map(); // message id -> sender socket id (for seen ticks, no identity)
const msgStore=new Map(); // message id -> {sender,recipient,text} for quote replies (anonymous, in-memory only)
const blocked=new Map(); // id -> Set(ids)
const reports=[];
// --- Anti-harassment (anonymous: only hashed IP + socket, no identity stored) ---
const crypto=require('crypto');
const BAD=['fuck','shit','bitch','bastard','asshole','dick','pussy','whore','slut','rape','kill you','kys','nude','sex chat','send pic','khanki','magi','chudi','chod','bal','sala','harami','kutta','shuar','bokachoda','madarchod','bhenchod','randi','lund','gaand','chutiya','behenchod','tor ma','tui sala','fucker','motherfucker'];
const offences=new Map(); // ipHash -> {count,until}
const msgTimes=new Map(); // socket -> [timestamps]
function ipHash(socket){const ip=(socket.handshake.headers['x-forwarded-for']||socket.handshake.address||'').split(',')[0].trim();return crypto.createHash('sha256').update(ip).digest('hex').slice(0,16);}
function isBanned(socket){const o=offences.get(ipHash(socket));return o&&o.until>Date.now();}
function addOffence(socket){const h=ipHash(socket);const o=offences.get(h)||{count:0,until:0};o.count++;if(o.count>=3)o.until=Date.now()+10*60*1000;offences.set(h,o);return o;}
function maskBad(text){let hit=false;let out=text;for(const w of BAD){const re=new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi');if(re.test(out)){hit=true;out=out.replace(re,'***');}}return{out,hit};}


function online(){io.emit('online',io.engine.clientsCount);}
function cleanQueue(){queue=queue.filter(q=>io.sockets.sockets.has(q.id)&&!partner.has(q.id));}
function tryMatch(socket){
  cleanQueue();
  const myBlocked=blocked.get(socket.id)||new Set();
  const myTags=tagsOf.get(socket.id)||[];
  const ok=q=>q.id!==socket.id && !myBlocked.has(q.id) && !(blocked.get(q.id)||new Set()).has(socket.id);
  // prefer shared interest, else fallback to first available (anonymous, no identity)
  let idx=queue.findIndex(q=>ok(q)&&myTags.length&&q.tags.some(t=>myTags.includes(t)));
  if(idx===-1) idx=queue.findIndex(ok);
  if(idx===-1){ if(!queue.some(q=>q.id===socket.id)) queue.push({id:socket.id,tags:myTags,at:Date.now()}); socket.emit('waiting'); return; }
  const otherId=queue.splice(idx,1)[0].id;
  const other=io.sockets.sockets.get(otherId);
  if(!other){ tryMatch(socket); return; }
  partner.set(socket.id,otherId); partner.set(otherId,socket.id);
  const shared=(tagsOf.get(socket.id)||[]).filter(t=>(tagsOf.get(otherId)||[]).includes(t)); socket.emit('matched',{shared}); other.emit('matched',{shared});
}
function endChat(socket,notify=true){
  const pid=partner.get(socket.id);
  queue=queue.filter(q=>q.id!==socket.id);
  if(pid){
    partner.delete(socket.id); partner.delete(pid);
    if(notify){ const p=io.sockets.sockets.get(pid); if(p) p.emit('partner_left'); }
  }
}

io.on('connection',socket=>{
  online();
  const setTags=d=>{const t=Array.isArray(d&&d.tags)?d.tags:[];tagsOf.set(socket.id,[...new Set(t.map(x=>String(x).slice(0,24)))].slice(0,5));};
  socket.on('start',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setTags(d); endChat(socket); tryMatch(socket); });
  socket.on('next',d=>{ if(isBanned(socket)){socket.emit('banned');return;} setTags(d); endChat(socket); tryMatch(socket); });
  socket.on('leave',()=>{ endChat(socket); socket.emit('left'); });
  socket.on('message',data=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const rawText=(data&&typeof data==='object')?data.text:data;
    const quoteId=(data&&typeof data==='object'&&data.quoteId)?String(data.quoteId).slice(0,32):null;
    let msg=String(rawText||'').slice(0,1000).trim(); if(!msg) return;
    if(isBanned(socket)){socket.emit('banned');return;}
    const now=Date.now();const times=(msgTimes.get(socket.id)||[]).filter(t=>now-t<10000);times.push(now);msgTimes.set(socket.id,times);
    if(times.length>12){socket.emit('warning','Slow down — too many messages. Spam is not allowed.');return;}
    const {out,hit}=maskBad(msg);
    if(hit){const o=addOffence(socket);socket.emit('warning',o.until>now?'Repeated abusive language — you are temporarily banned for 10 minutes.':'Abusive words are not allowed on DIU_ADDA. Warning '+o.count+'/3 — repeat and you will be banned.');if(o.until>now){endChat(socket);socket.emit('banned');return;}msg=out;}
    const payload={id:Date.now().toString(36)+Math.random().toString(36).slice(2,7),text:msg,at:Date.now()};
    // Quote reply: only quote a message exchanged in this exact conversation
    let quote=null;
    if(quoteId){const q=msgStore.get(quoteId);if(q&&((q.sender===socket.id&&q.recipient===pid)||(q.sender===pid&&q.recipient===socket.id)))quote={id:quoteId,text:String(q.text).slice(0,160),sender:q.sender};}
    msgOwner.set(payload.id,socket.id);
    msgStore.set(payload.id,{sender:socket.id,recipient:pid,text:msg});
    if(msgOwner.size>1000) msgOwner.delete(msgOwner.keys().next().value); // bound memory
    if(msgStore.size>1000) msgStore.delete(msgStore.keys().next().value);
    const mine=p=>quote?{id:quote.id,text:quote.text,mine:quote.sender===p}:null;
    socket.emit('sent',{...payload,quote:mine(socket.id)});
    const p=io.sockets.sockets.get(pid); if(p) p.emit('message',{...payload,quote:mine(pid)});
  });
  socket.on('seen',d=>{
    const pid=partner.get(socket.id); if(!pid||!d) return;
    const raw=Array.isArray(d.ids)?d.ids:(d.id?[d.id]:[]);
    // only confirm messages the current partner actually sent to this viewer
    const ids=[...new Set(raw.map(x=>String(x).slice(0,32)))].filter(id=>msgOwner.get(id)===pid).slice(0,100);
    if(!ids.length) return;
    ids.forEach(id=>msgOwner.delete(id));
    const p=io.sockets.sockets.get(pid); if(p) p.emit('seen',{ids});
  });
  socket.on('typing',isTyping=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const p=io.sockets.sockets.get(pid); if(p) p.emit('typing',!!isTyping);
  });
  socket.on('reaction',d=>{
    const pid=partner.get(socket.id); if(!pid||!d) return;
    const emoji=String(d.emoji||'').slice(0,8); const id=String(d.id||'').slice(0,32);
    if(!emoji||!id) return;
    const p=io.sockets.sockets.get(pid); if(p) p.emit('reaction',{id,emoji});
  });
  socket.on('report',()=>{
    const pid=partner.get(socket.id);
    if(pid){
      reports.push({at:new Date().toISOString()}); const rp=io.sockets.sockets.get(pid); if(rp)addOffence(rp);
      if(!blocked.has(socket.id)) blocked.set(socket.id,new Set());
      blocked.get(socket.id).add(pid);
      // also block reverse so they never rematch
      if(!blocked.has(pid)) blocked.set(pid,new Set());
      blocked.get(pid).add(socket.id);
    }
    endChat(socket);
    socket.emit('reported');
  });
  socket.on('disconnect',()=>{ endChat(socket); blocked.delete(socket.id); tagsOf.delete(socket.id); msgTimes.delete(socket.id); for(const [mid,owner] of msgOwner) if(owner===socket.id) msgOwner.delete(mid); for(const [mid,m] of msgStore) if(m.sender===socket.id||m.recipient===socket.id) msgStore.delete(mid); online(); });
});

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log('DIU_ADDA running on '+PORT));
