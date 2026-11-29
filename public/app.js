// Direct, browser-side KP2P viewer. No video is sent to this web server.
const CFG = window.CAMERAS_CONFIG.nvr;
const NVR_HOST = CFG.host;
const NVR_USER = CFG.user;
const NVR_PASSWORD = CFG.password ?? '';
const STREAM_ID = CFG.stream ?? 1;
const WS_URL = location.protocol === 'https:'
  ? `${location.origin.replace(/^http/, 'ws')}/kp2p/`
  : `ws://${NVR_HOST}:10000/`;
const KEY = new TextEncoder().encode('~!JUAN*&Vision-=');
const OPEN_PREFIX = hex('d9ffcc028c38eed2d199ac6026947fae');
const OPEN_REPLY = hex('96d5390d12fcbe8f4790d932ccd849f3');
const TRANSPORT = hex('cefaeffe');
const IOT_MAGIC = hex('abbccdde');
// Same default view for every visitor ('all' or left out: every camera); manual changes last until the page reloads.
const defaultChannels = window.CAMERAS_CONFIG.defaultNvrChannels;
const selected = new Set(Array.isArray(defaultChannels) ? defaultChannels : CFG.cameras.map(c => c.channel));
const sessions = new Map();
const grid = document.querySelector('#grid');
const buttons = [...document.querySelectorAll('[data-camera]')];
const cameraNames = Object.fromEntries(CFG.cameras.map(c => [c.channel, c.name]));
let codecSupported;
const paused=()=>document.hidden||document.documentElement.dataset.mode==='archive';

function hex(s) { return Uint8Array.from(s.match(/../g), x => parseInt(x, 16)); }
function u32(n) { const b=new Uint8Array(4);new DataView(b.buffer).setUint32(0,n,true);return b; }
function num(a,p) { return new DataView(a.buffer,a.byteOffset,a.byteLength).getUint32(p,true); }
function concat(...items) { const a=new Uint8Array(items.reduce((n,x)=>n+x.length,0));let p=0;for(const x of items){a.set(x,p);p+=x.length}return a; }
function equal(a,b) { return a.length===b.length&&a.every((v,i)=>v===b[i]); }
function annexb(bytes) {
  for(let i=0;i<Math.min(bytes.length-3,16);i++)
    if(bytes[i]===0&&bytes[i+1]===0&&(bytes[i+2]===1||(bytes[i+2]===0&&bytes[i+3]===1)))return bytes.slice(i);
  return null;
}
function nalTypes(bytes) {
  const found=[];
  for(let i=0;i<bytes.length-4;i++)
    if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===0&&bytes[i+3]===1){found.push((bytes[i+4]>>1)&63);i+=4;}
  return found;
}
// Encryption (crypto.subtle) and the H.265 decoder only exist in a secure context. A page framed by a
// Home Assistant that is opened over plain http is not one, even though this page itself uses https.
const INSECURE='Livebild braucht eine sichere Verbindung. Home Assistant bitte über https öffnen (nicht http://…:8123), dann klappt es auch im Dashboard.';
async function encryptName(value) {
  if(!window.isSecureContext||!globalThis.crypto?.subtle)throw new Error(INSECURE);
  const raw=new TextEncoder().encode(value),padded=new Uint8Array(32);padded.set(raw);
  const key=await crypto.subtle.importKey('raw',KEY,{name:'AES-CBC'},false,['encrypt']);
  const result=new Uint8Array(32);
  for(let p=0;p<32;p+=16){
    const block=await crypto.subtle.encrypt({name:'AES-CBC',iv:new Uint8Array(16)},key,padded.slice(p,p+16));
    result.set(new Uint8Array(block).slice(0,16),p);
  }
  return result;
}
async function supported() {
  if(codecSupported===undefined) {
    codecSupported=!!window.VideoDecoder&&!!window.EncodedVideoChunk&&
      (await VideoDecoder.isConfigSupported({codec:'hev1.1.6.L93.B0',codedWidth:800,codedHeight:448})).supported;
  }
  return codecSupported;
}

class CameraSession {
  constructor(channel,card) {
    this.channel=channel;this.card=card;this.canvas=card.querySelector('canvas');
    this.context=this.canvas.getContext('2d');this.overlay=card.querySelector('.overlay');
    this.status=card.querySelector('.status');this.sid=1+Math.floor(Math.random()*10000);
    this.ticket=0;this.stage='new';this.codecReady=false;this.firstTimestamp=0;
    this.stopped=false;this.serial=Promise.resolve();this.decoder=null;this.frames=0;this.lastFrameAt=0;
  }
  setStatus(message) { this.status.textContent=message;this.card.dataset.state=message==='Live'?'live':'waiting'; }
  setOverlay(message) { this.overlay.textContent=message; }
  api(cmd,payload) { return concat(u32(0x4b503250),u32(1),u32(++this.ticket),u32(cmd),u32(0),u32(payload.length),payload); }
  iot(cmd,payload) { return concat(IOT_MAGIC,u32(cmd),u32(1),u32(0),u32(this.sid),u32(0),u32(0),u32(payload.length),payload); }
  sendIot(cmd,payload) {
    if(this.ws?.readyState!==WebSocket.OPEN)return;
    const packet=this.iot(cmd,payload);this.ws.send(concat(TRANSPORT,u32(packet.length)));this.ws.send(packet);
  }
  async start() {
    this.setStatus('Verbinde …');this.setOverlay('Verbinde mit dem NVR …');
    if(!await supported())throw Error('H.265 ist in diesem Browser nicht verfügbar.');
    if(this.stopped)return;
    this.stage='arq';
    this.ws=new WebSocket(WS_URL);this.ws.binaryType='arraybuffer';
    this.ws.onopen=()=>{if(this.stopped)return;this.ws.send(concat(OPEN_PREFIX,u32(this.sid)));};
    this.ws.onmessage=e=>{
      this.serial=this.serial.then(()=>this.handle(e.data)).catch(err=>this.fail(err));
    };
    this.ws.onerror=()=>this.fail(Error('WebSocket-Verbindung fehlgeschlagen.'));
    this.ws.onclose=()=>{if(!this.stopped)this.fail(Error('Verbindung zum NVR geschlossen.'));};
    this.ping=setInterval(()=>{if(this.stage==='stream')this.sendIot(17,new Uint8Array(96));},10000);
    this.watchdog=setInterval(()=>{
      if(this.stage==='stream'&&this.lastFrameAt&&Date.now()-this.lastFrameAt>8000)
        this.setStatus('Warte auf Bild …');
    },2000);
  }
  async handle(data) {
    if(this.stopped)return;
    const a=new Uint8Array(data);
    if(this.stage==='arq'&&equal(a,OPEN_REPLY)){
      this.stage='link';this.sendIot(20,concat(u32(this.sid),u32(0)));return;
    }
    if(a.length<32||equal(a.slice(0,4),TRANSPORT)||!equal(a.slice(0,4),IOT_MAGIC))return;
    const cmd=num(a,4),error=new DataView(a.buffer).getInt32(24,true),length=num(a,28);
    const p=a.slice(32,32+length);
    if(cmd===21&&this.stage==='link'){
      if(error)throw Error(`NVR-Verbindungsfehler ${error}`);
      this.stage='auth';this.sendIot(19,this.api(10,concat(await encryptName(NVR_USER),await encryptName(NVR_PASSWORD))));return;
    }
    if(cmd!==19&&cmd!==43||p.length<4)return;
    const magic=num(p,0);
    // Frames larger than one 64 KB packet (key frames of busy or bright pictures) arrive in pieces:
    // the first carries the headers, the rest follow as bare data. Decoding only the first piece
    // breaks the decoder until the next key frame, which then fails the same way.
    if(this.partial){
      if(magic!==0x4652414e&&magic!==0x4652414d&&magic!==0x4b503250){
        this.partial.parts.push(p);this.partial.size+=p.length;
        if(this.partial.size>=this.partial.need){const frame=concat(...this.partial.parts);this.partial=null;this.video(frame.slice(40));}
        return;
      }
      this.partial=null;
    }
    if(magic===0x4652414e&&p.length>=96&&num(p,40)===0x4652414d){
      const need=40+56+num(p,52)+8;                  // packet header, frame header, data, 8 byte trailer
      if(p.length<need&&need<4_000_000){this.partial={parts:[p],size:p.length,need};return;}
    }
    if(magic===0x4b503250){
      if(p.length<24)return;
      const result=new DataView(p.buffer,p.byteOffset,p.byteLength).getInt32(16,true);
      if(result)throw Error(`NVR-Antwort ${result}`);
      if(num(p,12)===11&&this.stage==='auth'){
        this.stage='opening';this.sendIot(19,this.api(30,concat(u32(this.channel),u32(STREAM_ID),u32(2))));
      }else if(num(p,12)===31&&this.stage==='opening'){
        this.stage='stream';this.setStatus('Warte auf Bild …');this.setOverlay('Warte auf Videobild …');
      }
      return;
    }
    if(magic===0x4652414e){if(p.length>=44)this.video(p.slice(40));}
    else if(magic===0x4652414d)this.video(p);
  }
  createDecoder() {
    const decoder=new VideoDecoder({
      output:frame=>{
        if(this.stopped){frame.close();return;}
        if(this.canvas.width!==frame.displayWidth||this.canvas.height!==frame.displayHeight){this.canvas.width=frame.displayWidth;this.canvas.height=frame.displayHeight;}
        this.context.drawImage(frame,0,0);frame.close();this.lastFrameAt=Date.now();
        this.card.querySelector('.picture-wrap').classList.add('has-image');this.setStatus('Live');
      },
      error:()=>{
        if(this.decoder!==decoder||this.stopped)return;
        this.decoder=null;this.codecReady=false;this.setStatus('Synchronisiere …');
        this.setOverlay('Warte auf das nächste vollständige Bild …');
      }
    });
    this.decoder=decoder;
  }
  video(p) {
    if(p.length<56||num(p,0)!==0x4652414d||num(p,8)!==0)return;
    const type=num(p,24);if(type!==1&&type!==2)return;
    const width=num(p,44),height=num(p,48),ts=Number(new DataView(p.buffer,p.byteOffset,p.byteLength).getBigUint64(16,true));
    const bytes=annexb(p.slice(56));if(!bytes)return;
    this.frames++;
    if(!this.codecReady){
      if(type!==1)return;
      const types=nalTypes(bytes);
      if(!types.includes(32)||!types.includes(33)||!types.includes(34))return;
      if(!this.decoder||this.decoder.state==='closed')this.createDecoder();
      this.decoder.configure({codec:'hev1.1.6.L93.B0',codedWidth:width,codedHeight:height});
      this.codecReady=true;this.firstTimestamp=ts;
    }
    if(!this.decoder||this.decoder.state!=='configured'){this.codecReady=false;return;}
    if(this.decoder.decodeQueueSize>30){this.decoder.close();this.decoder=null;this.codecReady=false;this.setStatus('Synchronisiere …');return;}
    try{
      this.decoder.decode(new EncodedVideoChunk({type:type===1?'key':'delta',timestamp:Math.max(0,(ts-this.firstTimestamp)*1000),data:bytes}));
    }catch{
      this.decoder=null;this.codecReady=false;this.setStatus('Synchronisiere …');
    }
  }
  fail(error) {
    if(this.stopped)return;
    this.setStatus('Fehler');this.setOverlay(error.message||String(error));this.stop(true);
  }
  stop(keepMessage=false) {
    this.stopped=true;clearInterval(this.ping);clearInterval(this.watchdog);
    if(this.ws){this.ws.onclose=null;this.ws.onerror=null;this.ws.onmessage=null;this.ws.close();this.ws=null;}
    if(this.decoder){if(this.decoder.state!=='closed')this.decoder.close();this.decoder=null;}
    this.codecReady=false;if(!keepMessage){this.setStatus('Pausiert');this.setOverlay('Stream pausiert');}
  }
}

function cardFor(channel) {
  const card=document.createElement('article');card.className='camera-card';card.dataset.camera=channel;
  card.dataset.state='waiting';
  card.innerHTML=`<header><span class="status">Bereit</span><span class="camera-name">${cameraNames[channel]}</span></header><div class="picture-wrap"><canvas width="800" height="448" aria-label="Livebild ${cameraNames[channel]}"></canvas><div class="overlay">Warte auf Verbindung …</div></div>`;
  return card;
}
function render() {
  buttons.forEach(b=>b.setAttribute('aria-pressed',String(selected.has(Number(b.dataset.camera)))));
  for(const [channel,session] of sessions)if(!selected.has(channel)){session.stop();session.card.remove();sessions.delete(channel);}
  for(const channel of [...selected].sort((a,b)=>a-b)){
    let session=sessions.get(channel);
    if(!session){const card=cardFor(channel);grid.append(card);session=new CameraSession(channel,card);sessions.set(channel,session);if(!paused())session.start().catch(e=>session.fail(e));else session.stop();}
    else if(!paused()&&session.stopped){session=new CameraSession(channel,session.card);sessions.set(channel,session);session.start().catch(e=>session.fail(e));}
  }
  for(const channel of [...selected].sort((a,b)=>a-b))grid.append(sessions.get(channel).card);
  grid.dataset.count=grid.children.length;
}
buttons.forEach(b=>b.addEventListener('click',()=>{const n=Number(b.dataset.camera);selected.has(n)?selected.delete(n):selected.add(n);render();}));
function pauseOrResume(){if(paused()){for(const session of sessions.values())session.stop();}else render();}
document.addEventListener('visibilitychange',pauseOrResume);
document.addEventListener('camerasmodechange',pauseOrResume);
window.addEventListener('pagehide',()=>{for(const session of sessions.values())session.stop();});
window.addEventListener('pageshow',()=>{if(!paused())render();});
