import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { rrwebAssets } from "./project.ts";
import { inactivePeriodThreshold, skipPlayMs } from "./replay-skip.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Writes the standalone rrweb-player static site without any embedded session data. */
export async function writeReplayPlayer(outDir: string) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "index.html"), await replayPlayerHTML());
  await fs.writeFile(path.join(outDir, ".nojekyll"), "");
  return { player: path.join(outDir, "index.html"), data: "none; recordings are selected locally" };
}

/** Builds the self-contained HTML for the standalone rrweb-player UI. */
export async function replayPlayerHTML(): Promise<string> {
  const assets = rrwebAssets();
  const require = createRequire(import.meta.url);
  const dist = path.dirname(require.resolve("rrweb-player"));
  const runtime = await fs.readFile(path.join(dist, "rrweb-player.umd.min.cjs"), "utf8");
  const css = await fs.readFile(path.join(dist, "style.min.css"), "utf8");
  const shellCSS = await fs.readFile(path.join(here, "replay-player.css"), "utf8");
  const notices = await fs.readFile(assets.notices, "utf8");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src about: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'">
<title>Session replay player</title><style>${css}
${shellCSS}</style>
<header><h1>Session replay</h1><nav class="page-nav" aria-label="Recorded pages"><label for="documents">Page</label><select id="documents" disabled></select><button id="previous" class="page-step" aria-label="Previous page" disabled>‹</button><button id="next" class="page-step" aria-label="Next page" disabled>›</button></nav></header><output id="status" role="status">Ready to open a recording</output>
<div class="player-frame"><div id="empty"><svg viewBox="0 0 40 40" fill="none" aria-hidden="true"><rect x="3" y="5" width="34" height="30" rx="6" stroke="currentColor" stroke-width="1.5"/><path d="m17 14 10 6-10 6V14Z" fill="currentColor"/></svg><h2>Open a session replay</h2><p>Choose a recording from a PR artifact, or follow its play link to start watching.</p></div><div id="screen"></div><div id="playbackTools" hidden><button id="restart">Replay from start</button><label class="skip"><input type="checkbox" id="skipInactive"> Skip inactivity</label><span id="playback"></span></div></div>
<div class="support"><details id="openFile" open><summary>Open a recording</summary><p>Select a <code>meta.json</code> + <code>doc-*.jsonl.gz</code> bundle or a <code>.json.gz</code> / <code>.json</code> file.</p><label>Recording <input id="file" type="file" accept=".json,.gz,.jsonl" multiple></label><p>Files play locally. Replay links contain their recording; anyone with the full link can view it.</p></details><details><summary>Events for coding agents</summary><pre id="evidence"></pre></details></div><footer>Local playback with rrweb 2.2.0. Some external page assets may be missing.</footer>
<!-- ${notices.replace(/--/g, "—")} -->
<script>${runtime.replace(/<\/script/gi, "<\\/script")}</script>
<script>
const file=document.querySelector('#file'),select=document.querySelector('#documents'),status=document.querySelector('#status'),screen=document.querySelector('#screen'),evidence=document.querySelector('#evidence'),playback=document.querySelector('#playback'),playbackTools=document.querySelector('#playbackTools'),skipToggle=document.querySelector('#skipInactive');let recording,player;
// Skipping idle stretches is on unless the viewer turned it off. A #skipInactive=0 link
// overrides the stored choice for that link; only the checkbox changes what is stored.
const SKIP_KEY='ui-verify.skipInactive';
function skipPreference(){const linked=new URLSearchParams(location.hash.slice(1)).get('skipInactive');if(linked!==null)return !['0','false','off'].includes(linked);try{return localStorage.getItem(SKIP_KEY)!=='0';}catch{return true;}}
let skip=skipPreference();skipToggle.checked=skip;
async function decodeFileText(file){
  const bytes=new Uint8Array(await file.arrayBuffer());
  let stream=new Blob([bytes]).stream();
  if(bytes[0]===31&&bytes[1]===139)stream=stream.pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}
function parseJsonlEvents(text){
  const events=[];
  for(const rawLine of text.split('\\n')){
    const line=rawLine.trim();
    if(!line)continue;
    const ev=JSON.parse(line);
    if(!Number.isInteger(ev.type)||!Number.isFinite(ev.timestamp))throw Error('Invalid events');
    events.push(ev);
  }
  return events;
}
async function loadBundleFiles(files,autoPlay=false){
  const list=[...files];
  const metaFile=list.find(f=>f.name==='meta.json');
  if(metaFile){
    const meta=JSON.parse(await decodeFileText(metaFile));
    if(meta.version!==1||!Array.isArray(meta.documents)||!meta.documents.length)throw Error('Invalid bundle meta.json');
    const byName=new Map(list.map(f=>[f.name,f]));
    const documents=[];
    for(const doc of meta.documents){
      const docFile=byName.get('doc-'+doc.n+'.jsonl.gz')||byName.get('doc-'+doc.n+'.jsonl');
      if(!docFile)throw Error('Missing bundle document doc-'+doc.n+'.jsonl.gz');
      const events=parseJsonlEvents(await decodeFileText(docFile));
      documents.push({documentId:doc.documentId,pageId:doc.pageId,url:doc.url||'',events,truncated:doc.truncated});
    }
    return applyLoadedRecording({version:1,provider:'rrweb',recorderVersion:meta.recorderVersion||'2.2.0',source:meta.source,caseId:meta.case,testedCommit:meta.testedCommit,truncated:meta.status==='truncated',documents},autoPlay);
  }
  const single=list[0];
  if(!single)return;
  const text=await decodeFileText(single);
  if(single.name.endsWith('.jsonl')||single.name.endsWith('.jsonl.gz')){
    const events=parseJsonlEvents(text);
    return applyLoadedRecording({version:1,provider:'rrweb',recorderVersion:'2.2.0',source:'manual',documents:[{documentId:'doc-1',url:'',events}]},autoPlay);
  }
  const raw=JSON.parse(text);
  if(raw.version!==1||raw.provider!=='rrweb'||raw.recorderVersion!=='2.2.0'||!Array.isArray(raw.documents)||!raw.documents.length)throw Error('Unsupported recording; use ui-verify rrweb 2.2.0 JSON');
  for(const doc of raw.documents){if(!Array.isArray(doc.events)||!doc.events.every(e=>Number.isInteger(e.type)&&Number.isFinite(e.timestamp)))throw Error('Invalid events');}
  return applyLoadedRecording(raw,autoPlay);
}
function applyLoadedRecording(raw,autoPlay=false){
  player?.$destroy();player=null;recording=null;screen.replaceChildren();select.replaceChildren();select.disabled=true;evidence.textContent='';playbackTools.hidden=true;document.querySelector('#empty').hidden=false;document.querySelector('#previous').disabled=true;document.querySelector('#next').disabled=true;
  recording=raw;let text='Source: '+raw.source+'; build: '+(raw.testedCommit||'unknown')+'\\n';
  for(const [i,doc]of raw.documents.entries()){
    const option=document.createElement('option');option.value=i;let pathname;try{pathname=new URL(doc.url).pathname;}catch{pathname='';}option.textContent=(i+1)+' / '+raw.documents.length+' · '+pathname;select.append(option);
    for(const event of doc.events)if(event.type===5&&event.data?.tag==='ui-verify'){const line='[document-'+(i+1)+'] '+JSON.stringify(event.data.payload)+'\\n';if(text.length+line.length<32000)text+=line;}
  }
  evidence.textContent=text;select.disabled=false;document.querySelector('#empty').hidden=true;document.querySelector('#openFile').open=false;document.querySelector('#openFile summary').textContent='Open another recording';showDocument(autoPlay);
}
async function loadRecording(file,autoPlay=false){
  return loadBundleFiles([file],autoPlay);
}
function showDocument(autoPlay=true){player?.$destroy();player=null;screen.replaceChildren();playbackTools.hidden=true;const index=Number(select.value)||0,doc=recording.documents[index];document.querySelector('#previous').disabled=index===0;document.querySelector('#next').disabled=index===recording.documents.length-1;
  if(!doc.events.some(e=>e.type===2)){status.textContent='Full DOM snapshot missing';return;}
  const Player=rrwebPlayer.default||rrwebPlayer;
  const {width,height}=playerSize();
  player=new Player({target:screen,props:{events:doc.events,autoPlay,width,height,skipInactive:skip,inactivePeriodThreshold:${inactivePeriodThreshold},inactiveColor:'#c3cada',speed:1,speedOption:[0.25,0.5,1,2,4],showWarning:false,showDebug:false,mouseTail:false}});
  // Upstream initializes its controller from speedOption[0], independently of
  // the replayer's speed prop. Keep the highlighted button and actual speed aligned.
  player.setSpeed(1);
  // rrweb fast-forwards an idle stretch by round(length / 5s), which leaves gaps under 7.5s
  // at 1×. Play every skipped stretch in about ${skipPlayMs}ms instead.
  const replayer=player.getReplayer();
  replayer.on('skip-start',()=>{const next=replayer.nextUserInteractionEvent;if(next)replayer.service.state.context.timer.setSpeed(Math.min(replayer.config.maxSpeed,Math.max(1,(next.delay-replayer.getCurrentTime())/${skipPlayMs})));});
  const meta=player.getMetaData(),total=meta.totalTime;
  // rrweb cannot undo DOM mutations before its first snapshot. Seeking while
  // paused must include that snapshot, or Home leaves the final DOM on screen.
  const firstFrame=Math.min(total,doc.events.find(e=>e.type===2).timestamp-meta.startTime+1);let current=0,state=autoPlay?'Playing':'Paused';
  const buttons=screen.querySelectorAll('.rr-controller button'),toggle=buttons[0];buttons[buttons.length-1]?.setAttribute('aria-label','Fullscreen');
  function update(){playback.textContent=state+' · '+(Math.min(total,Math.max(0,current))/1000).toFixed(1)+' / '+(total/1000).toFixed(1)+'s';toggle?.setAttribute('aria-label',state==='Playing'?'Pause':'Play');}
  const activePlayer=player;
  function ensureFrame(){queueMicrotask(()=>{if(player===activePlayer&&state!=='Playing'&&current<firstFrame)activePlayer.goto(firstFrame,false);});}
  player.addEventListener('ui-update-current-time',event=>{current=event.payload;if(state==='Finished'&&current<total)state='Paused';update();ensureFrame();});
  player.addEventListener('ui-update-player-state',event=>{state=event.payload==='playing'?'Playing':current>=total?'Finished':'Paused';update();ensureFrame();});
  player.getReplayer().on('finish',()=>{state='Finished';current=total;update();});
  playbackTools.hidden=false;update();
  status.textContent=(rawLabel())+' / '+recording.documents.length+(recording.documents.length===1?' document':' documents')+(recording.truncated||doc.truncated?' / Partial recording':'');
}
function rawLabel(){return recording.source==='manual'?'Manual session':recording.caseId||'Automated session';}
function failed(error){status.textContent='Cannot load replay: '+error.message;document.querySelector('#openFile').open=true;}
document.querySelector('#restart').onclick=()=>player?.goto(0,true);
for(const [id,step]of [['previous',-1],['next',1]])document.querySelector('#'+id).onclick=()=>{const index=Number(select.value)+step;if(recording&&index>=0&&index<recording.documents.length){select.value=index;showDocument();}};
file.onchange=async()=>{if(!file.files?.length)return;history.replaceState(null,'',location.pathname+location.search);player?.$destroy();player=null;recording=null;status.textContent='Loading…';try{await loadBundleFiles(file.files);}catch(error){failed(error);}};select.onchange=()=>showDocument();
skipToggle.onchange=()=>{skip=skipToggle.checked;try{localStorage.setItem(SKIP_KEY,skip?'1':'0');}catch{}player?.$set({skipInactive:skip});};
function loadFromLink(){skip=skipPreference();skipToggle.checked=skip;player?.$set({skipInactive:skip});const encoded=new URLSearchParams(location.hash.slice(1)).get('replay');
if(encoded){
  // Preserve the fragment so refresh and copying the current URL retain the replay.
  // Fragments are never sent to the static host.
  try{if(encoded.length>7400||!/^[A-Za-z0-9_-]+$/.test(encoded))throw Error('Invalid replay link');const bytes=Uint8Array.from(atob(encoded.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));loadRecording(new File([bytes],'replay.json.gz'),true).catch(failed);}catch(error){failed(error);}
}}
window.addEventListener('hashchange',loadFromLink);loadFromLink();
function playerSize(){const width=Math.max(280,screen.clientWidth);return{width,height:Math.round(Math.min(width*0.625,Math.max(180,innerHeight-260)))};}
let lastSize='';function resizePlayer(){const size=playerSize(),key=size.width+':'+size.height;if(player&&key!==lastSize){lastSize=key;player.$set(size);player.triggerResize();}}
new ResizeObserver(resizePlayer).observe(screen);window.addEventListener('resize',resizePlayer);
window.uiVerifyFilePlayer={get recording(){return recording;},get player(){return player;}};
</script></html>`;
  return html;
}
