const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const path=require('path');
const app=express();
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:'*'}});
app.use(express.static(path.join(__dirname,'public')));
app.get('/health',(req,res)=>res.json({ok:true,online:io.engine.clientsCount}));

let queue=[]; // socket ids waiting
const partner=new Map(); // id -> partner id
const blocked=new Map(); // id -> Set(ids)
const reports=[];

function online(){io.emit('online',io.engine.clientsCount);}
function cleanQueue(){queue=queue.filter(id=>io.sockets.sockets.has(id)&&!partner.has(id));}
function tryMatch(socket){
  cleanQueue();
  const myBlocked=blocked.get(socket.id)||new Set();
  const idx=queue.findIndex(id=>id!==socket.id && !myBlocked.has(id) && !(blocked.get(id)||new Set()).has(socket.id));
  if(idx===-1){ if(!queue.includes(socket.id)) queue.push(socket.id); socket.emit('waiting'); return; }
  const otherId=queue.splice(idx,1)[0];
  const other=io.sockets.sockets.get(otherId);
  if(!other){ tryMatch(socket); return; }
  partner.set(socket.id,otherId); partner.set(otherId,socket.id);
  socket.emit('matched'); other.emit('matched');
}
function endChat(socket,notify=true){
  const pid=partner.get(socket.id);
  queue=queue.filter(id=>id!==socket.id);
  if(pid){
    partner.delete(socket.id); partner.delete(pid);
    if(notify){ const p=io.sockets.sockets.get(pid); if(p) p.emit('partner_left'); }
  }
}

io.on('connection',socket=>{
  online();
  socket.on('start',()=>{ endChat(socket); tryMatch(socket); });
  socket.on('next',()=>{ endChat(socket); tryMatch(socket); });
  socket.on('leave',()=>{ endChat(socket); socket.emit('left'); });
  socket.on('message',text=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const msg=String(text||'').slice(0,1000).trim(); if(!msg) return;
    const p=io.sockets.sockets.get(pid); if(p) p.emit('message',msg);
  });
  socket.on('typing',isTyping=>{
    const pid=partner.get(socket.id); if(!pid) return;
    const p=io.sockets.sockets.get(pid); if(p) p.emit('typing',!!isTyping);
  });
  socket.on('report',()=>{
    const pid=partner.get(socket.id);
    if(pid){
      reports.push({from:socket.id,against:pid,at:new Date().toISOString()});
      if(!blocked.has(socket.id)) blocked.set(socket.id,new Set());
      blocked.get(socket.id).add(pid);
      // also block reverse so they never rematch
      if(!blocked.has(pid)) blocked.set(pid,new Set());
      blocked.get(pid).add(socket.id);
    }
    endChat(socket);
    socket.emit('reported');
  });
  socket.on('disconnect',()=>{ endChat(socket); blocked.delete(socket.id); online(); });
});

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log('DIU_ADDA running on '+PORT));
