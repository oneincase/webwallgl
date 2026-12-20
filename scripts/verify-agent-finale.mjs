import assert from "node:assert/strict";
import fs from "node:fs";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {fileURLToPath} from "node:url";
import {snapshot} from "../tools/wwl/project.mjs";
const local=p=>fileURLToPath(new URL(p,import.meta.url)),root=local("../wallpaper-design/agent-finale/final-project"),temp=fs.mkdtempSync("/tmp/wwl-finale-");
const s=snapshot(root),client=new Client({name:"finale-test",version:"1"});
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:[local("../tools/wwl/mcp.mjs"),"--project",root,"--drafts",temp]}));
 const tools=(await client.listTools()).tools.map(t=>t.name);
 assert(tools.includes("wwl_pipeline")&&tools.includes("wwl_recommend"));
 const inspect=await client.callTool({name:"wwl_inspect",arguments:{scope:"summary"}});
 assert.equal(inspect.structuredContent.summary.objects,13);
 const analysis=await client.callTool({name:"wwl_pipeline",arguments:{mode:"analyze",layerId:1}});
 assert.equal(analysis.structuredContent.stages?.[0]?.status,"pass",analysis.content[0].text);
 const render=await client.callTool({name:"wwl_render",arguments:{viewports:[[1280,720],[1280,800],[1920,810]],times:[0,1.4,2.8],audioInputs:["quiet","low","high"]}});
 assert.equal(render.structuredContent.visual.frames.length,3);
 assert(render.content.filter(x=>x.type==="image").length===3);
 const scene=s.scene;
 assert.equal(scene.objects.filter(o=>o.alpha?.script?.includes("wwlmodel")).length,5);
 assert.equal(scene.objects[0].effects.length,7);
 assert.equal(Object.keys(s.project.general.properties).length,23);
 assert(!scene.objects.some(layer=>layer.name==="Spectrum"));
 for(const key of ["showbars","showart","showmedia"])assert(!(key in s.project.general.properties));
 assert(!scene.objects.some(layer=>["Cover","Artist","Track","Progress"].includes(layer.name)));
 assert(scene.objects.some(layer=>layer.name==="月潮刻度"&&layer.visible.user==="showclock"));
 assert(scene.objects.find(layer=>layer.name==="Local time").effects.some(e=>e.name==="tide_clock_glow"));
 assert(!scene.general.cameraparallax);
 console.log("finale passed",{objects:scene.objects.length,effects:scene.objects[0].effects.length,properties:Object.keys(s.project.general.properties).length,frames:3});
}finally{await client.close();fs.rmSync(temp,{recursive:true,force:true});}

// A valid package and a ready player can still show an empty inpainted plate.
// Match actual pixels around both faces against the two original compositions.
import { verifyRig } from "../shared/agent-rig.mjs";
import { getEntry } from "../renderer/vendor/we-scene/pkg/container.js";
import { actors } from "./lib/finale-puppet.mjs";
for(const layer of s.scene.objects.filter(o=>o.animationlayers?.length)){
 const puppet=s.json(layer.image).puppet;
 const stats=verifyRig(getEntry(s.pkg,puppet),(ok,code,msg)=>assert(ok,msg));
 console.log(puppet,stats.vertices,stats.minRatio);
}
import { decode } from "fast-png";
import { instrument, launchHeadless } from "./headless-gpu.mjs";
import { setTimeout as wait } from "node:timers/promises";
const edge="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const size={width:1672,height:941};
const browser=instrument(await launchHeadless({
 url:new URL("../wallpaper-design/agent-finale/preview.html",import.meta.url).href,
 bin:process.env.WE_CHROME||process.env.CHROME_BIN||(fs.existsSync(edge)?edge:undefined),
 software:process.env.WWL_SOFTWARE==="1",...size,
}),size);
try{
 await browser.pageCdp.send("Emulation.setDeviceMetricsOverride",{...size,deviceScaleFactor:1,mobile:false});
 await browser.waitFor("document.body.dataset.status==='ready'");
 const load=name=>decode(fs.readFileSync(local("../wallpaper-design/agent-finale/source/p4/"+name+".png")));
 const bg=load("palace");
 const refs=actors.map(a=>load(a.key));
 const click=selector=>browser.evaluate('document.querySelector('+JSON.stringify(selector)+').click()');
 async function capture(x,y,width,height){
   const {data}=await browser.pageCdp.send("Page.captureScreenshot",{format:"png",clip:{x,y,width,height,scale:1}});
   return decode(Buffer.from(data,"base64"));
 }
 // Only isolate unrelated passes after clicking the actual preview toggle.
 const bubbleButton='[data-prop="wwlchain1n4"]';
 const isolate=async()=>{
   await browser.evaluate(`player.setProperties({wwlactors:false,wwlsun:0,wwlreef:0,wwlpalace:0,wwlfish:0,
     wwlchain1n0:0,wwlchain1n1:0,wwlchain1n2:0,wwlchain1n3:0,wwlchain1n5:0})`);
   await wait(260);
   return capture(10,320,1570,365);
 };
 const highlights=(a,b)=>a.data.reduce((n,v,i)=>n+Number(i%a.channels===1&&v-b.data[i]>55),0);
 await click(bubbleButton);
 const off=await isolate();
 await click(bubbleButton);
 const on=await isolate();
 const bubbleValue=()=>browser.evaluate("player.getProperties().wwlchain1n4");
 assert.equal(await bubbleValue(),s.project.general.properties.wwlchain1n4.value);
 await wait(700);
 const moved=await isolate();
 const brightPixels=highlights(on,off),movingPixels=highlights(moved,on);
 console.log("bubble highlights and motion",brightPixels,movingPixels);
 assert(brightPixels>120&&movingPixels>120,"bubble toggle must visibly brighten and animate rims");
 await click(bubbleButton);
 assert(Buffer.from(off.data).equals(Buffer.from((await isolate()).data)),"bubbles remain after disabling");
 await click(bubbleButton);
 await browser.evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{code:'Space'}))");
 assert.equal(await bubbleValue(),0);
 await browser.evaluate("window.dispatchEvent(new KeyboardEvent('keyup',{code:'Space'}))");
 assert.equal(await bubbleValue(),s.project.general.properties.wwlchain1n4.value);
 await browser.evaluate("player.setProperties({wwlbreath:0,wwlblink:false,wwlauto:false,wwlactors:false});window.dispatchEvent(new KeyboardEvent('keydown',{code:'Space'}))");
 await wait(350);
 const back=()=>capture(800,70,125,105);
 const baseline=await back();
 for(const [x,y] of [[1200,140],[827,302]]){
   const hidden=await capture(x,y,40,40);
   let error=0;
   for(let j=0;j<40;j++)for(let i=0;i<40;i++)for(let c=0;c<3;c++){
     error+=Math.abs(hidden.data[(j*40+i)*hidden.channels+c]-bg.data[((y+j)*bg.width+x+i)*bg.channels+c]);
   }
   assert(error/4800<8,"actor residue on background");
 }
 await browser.evaluate("player.setProperties({wwlactors:true})");
 async function verifyPose(index){
   const [x,y]=index?[841,309]:[1217,150];
   const frame=await capture(x-15,y-15,30,30);
   const [left,top,width,height]=actors[index].rect, ref=refs[index];
   let error=0,empty=0;
   for(let j=0;j<30;j++)for(let i=0;i<30;i++){
     const xx=x-15+i,yy=y-15+j;
     const u=Math.floor((xx-left)*ref.width/width),v=Math.floor((yy-top)*ref.height/height);
     for(let c=0;c<3;c++){
       const actual=frame.data[(j*30+i)*frame.channels+c];
       error+=Math.abs(actual-ref.data[(v*ref.width+u)*4+c]);
       empty+=Math.abs(actual-bg.data[(yy*bg.width+xx)*bg.channels+c]);
     }
   }
   console.log("pose",index,"face vs empty",error/2700,empty/2700);
   assert(error/2700<39 && error+27000<empty,"wrong or missing face");
   const current=await back();
   assert(Buffer.from(current.data).equals(Buffer.from(baseline.data)),"background moved");
 }
 for(const index of [0,1,0,1,0]){
   await click('[data-model="'+index+'"]');
   await wait(260);
   await verifyPose(index);
 }
 await browser.evaluate("for(let i=0;i<41;i++)document.querySelectorAll('[data-model]')[(i+1)%2].click()");
 await wait(250);
 await verifyPose(1);
 await click('[data-model="0"]');
 await browser.evaluate("player.setProperties({wwlcycle:100,wwlbreath:0})");
 await click("[data-auto]");
 await wait(3500);
 await verifyPose(1);
 await wait(3000);
 await verifyPose(0);
 await browser.evaluate("player.setProperties({wwlblink:true})");
 for(const [index,x,y] of [[0,1217,159],[1,870,317]]){
 await click('[data-model="'+index+'"]');
 await wait(300);
 const samples=[];
 const start=Date.now();
 do{
   const frame=index?await capture(x-19,y-15,38,30):await capture(1197,122,90,55);
   samples.push(frame);
   await wait(4);
 }while(Date.now()-start<(index?4600:8400));
 const delta=Math.max(...samples.map(f=>f.data.reduce((sum,v,i)=>sum+Number(Math.abs(v-samples[0].data[i])>40),0)));
 console.log('blink changed channels',delta);
 assert(delta>180,'blink not visible');
 if(index===0){
   // In the fully closed frame neither iris should still be visible.
   const iris=(f,x,y)=>{
     let blue=0;
     for(let j=y-4;j<=y+4;j++)for(let i=x-4;i<=x+4;i++){
       const p=(j*f.width+i)*f.channels;
       if(f.data[p+2]>f.data[p]+45)blue++;
     }
     return blue;
   };
   const irises=samples.map(f=>[iris(f,20,37),iris(f,66,18)]);
   console.log("iris pairs",[...new Set(irises.map(pair=>pair.join(",")))]);assert(irises.some(([a,b])=>a>20&&b>20),"missing open eyes");
   assert(irises.some(([a,b])=>a<6&&b<6),"both irises must close together");
 }
 }
 await browser.evaluate("player.setProperties({wwlblink:false,wwlbreath:100})");
 for(const index of [0,1]){
   await click('[data-model="'+index+'"]');
   await wait(300);
   const fin=()=>index?capture(1340,190,190,158):capture(1280,690,222,147);
   const a=await fin();await wait(1100);const b=await fin();
   const changed=a.data.reduce((n,v,i)=>n+Number(Math.abs(v-b.data[i])>20),0);
   console.log("fin changed",changed);
   assert(changed>500);
 }
 // Isolate layers from the simulated music and the environment.
 const set=async values=>{
   await browser.evaluate('player.setProperties('+JSON.stringify(values)+')');
   await wait(290);
 };
 const changes=(a,b)=>a.data.reduce((n,v,i)=>n+Number(Math.abs(v-b.data[i])>10),0);
 await set({wwlclockglow:0});
 const clockArea=()=>capture(225,134,275,87);
 const plain=await clockArea();
 await set({wwlclockglow:1});
 const bright=await clockArea();
 const lit=changes(plain,bright);
 console.log("clock glow",lit);
 assert(lit>1500,"missing clock halo");
 await set({wwlactors:false,wwlbreath:0,wwlreef:1,wwlpalace:1});
 const reef=()=>capture(0,705,297,235);
 const glass=()=>capture(821,233,397,316);
 const pillar=()=>capture(344,700,38,148);
 const corals=await reef(),windows=await glass(),stone=await pillar();
 await wait(1250);
 const sway=changes(corals,await reef()),pulse=changes(windows,await glass());
 console.log("reef and palace",sway,pulse);
 assert(sway>1500&&pulse>2000);
 assert(changes(stone,await pillar())<10,"bridge appears to move");
 await set({wwlreef:0,wwlpalace:0,wwlsun:1});
 const sky=()=>capture(480,0,560,173);
 const sun=await sky();
 await wait(720);
 const rays=changes(sun,await sky());
 console.log("surface movement",rays);
 assert(rays>1000);
 await set({wwlsun:0,wwlfish:1});
 const school=()=>capture(15,250,1610,182);
 const fish=await school();
 await wait(700);
 const swimming=changes(fish,await school());
 console.log("fish movement",swimming);
 assert(swimming>500);
 await set({wwlfish:0,wwlactors:true,wwlorbit:1});
 // With space held, the mock spectrum is muted. Supply deterministic test tones.
 const signal=async level=>{
   await browser.evaluate('player.setAudio({snapshot(){const band=new Float32Array(64).fill('+level+');return {left:band,right:band}}})');
   await wait(400);
 };
 const ring=()=>capture(843,245,775,452);
 for(const index of [0,1]){
   await click('[data-model="'+index+'"]');
   await signal(0);
   const silent=await ring();
   await signal(.52);
   const loud=await ring();
   await wait(450);
   const response=changes(silent,loud),rotation=changes(loud,await ring());
   console.log("orbit",index,response,rotation);
   assert(response>3000 && rotation>3000);
   await set({wwlorbit:0});
   assert(changes(silent,await ring())<100,"silent orbit residue");
   await set({wwlorbit:1});
 }
 // Simulate a rejected decode on the second actor only.
 await browser.pageCdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`
   const decodeImage=HTMLImageElement.prototype.decode;
   let probes=0;
   HTMLImageElement.prototype.decode=function(){
     if(++probes===2)return Promise.reject(Error('test texture unavailable'));
     return decodeImage.call(this);
   }`});
 await browser.pageCdp.send("Page.reload",{});
 await browser.waitFor("document.body.dataset.status==='ready' && document.querySelector('[data-auto]').disabled");
 assert(await browser.evaluate("document.querySelectorAll('[data-model]')[1].disabled && document.querySelectorAll('[data-model]')[0].classList.contains('active')"));
 console.log("fallback passed");
}finally{await browser.close()}
