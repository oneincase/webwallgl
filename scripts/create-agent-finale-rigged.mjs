import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePkg, writePkg, getEntry } from "../renderer/vendor/we-scene/pkg/container.js";
import { snapshot } from "../tools/wwl/project.mjs";
import { plan } from "../tools/wwl/draft.mjs";
import { planLayout } from "../tools/wwl/layout.mjs";
import { planEffects } from "../tools/wwl/effects.mjs";
import { actors, prepare, bind } from "./lib/finale-puppet.mjs";
import { createArt } from "../tools/wwl/art.mjs";
import { styleClock } from './lib/finale-clock.mjs';
import { addWater } from './lib/finale-water.mjs';
import os from 'node:os';
import { requireThat as check } from "../shared/authoring.mjs";

const root = fileURLToPath(new URL("../wallpaper-design/agent-finale/", import.meta.url));
const dir=path.join(root,'source/p4');
const parts=actors.map(actor=>prepare(dir,actor));
const layoutFile=path.join(dir,'art.json');
fs.writeFileSync(layoutFile,JSON.stringify({schema:'wwl.art/1',title:'深海蓝侍',layers:[
 {name:'深海宫殿',file:'palace.png'},...parts.flatMap(p=>p.layers),
 {name:'迎宾·半闭眼',file:'welcome-half.png',rect:actors[0].rect}
]},null,2));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'wwl-finale-'));
let source;
try { source=snapshot(createArt(layoutFile,path.join(tmp,'base')).root); }
finally { fs.rmSync(tmp,{recursive:true,force:true}); }
const effects = planEffects(source, { layerId: 1, nodes: [
  { kind: "rays", area: [0.26, 0, 0.62, 0.72], strength: 0.25 },
  { kind: "energy", area: [0.35, 0.52, 0.65, 0.48], strength: 0.4 },
  { kind: "rain", strength: 0.22 }, { kind: "pointer", strength: 0.65 },
  { kind: "particles", strength: 0.85 }, { kind: "bloom", mask: "shadows", strength: 0.22 },
], audio: true, profile: "cinematic" });
const layout = planLayout(source, { protectLayers:false, avoid:[[800,0,872,941]], operations: [
  { op: "addTextLayer", preset: "clock" }, { op: "addTextLayer", preset: "date" },
], viewports: [[1280, 720], [1280, 800], [1920, 810]] });
const proposal = { schema: "wwl.proposal/0.1", intent: "深海蓝侍·潮汐双偶", base: { sha256: source.sha256 }, operations: [...effects.proposal.operations, ...layout.proposal.operations] };
const planned = plan(source, proposal), pkg = parsePkg(planned.pkg), project = JSON.parse(planned.manifest);
const scene = JSON.parse(new TextDecoder().decode(getEntry(pkg, source.project.file)));
const props = project.general.properties;
const add = (key, text, value, type = "slider", extra = {}) => { props[key] = { text, order: Object.keys(props).length, value, type, ...extra }; };
add("wwlmodel", "人物模型", 0, "slider", { min: 0, max: 1, step: 1 }); add("wwlauto", "自动轮换模型", true, "bool");
add("wwlcycle", "轮换速度", 45, "slider", { min: 0, max: 100, step: 1 }); add("wwlblink", "自动眨眼", true, "bool");
add("wwlbreath", "呼吸摆动", 68, "slider", { min: 0, max: 100, step: 1 });
project.title = proposal.intent;
add('wwlactors','显示人物',true,'bool');
const files=[], replacements=new Map(), rigs=[];
// Preserve the particle pass and its existing WE key for saved presets.
const bubbles = scene.objects[0].effects.find(effect=>effect.name.endsWith('_particles'));
const bubbleKey = bubbles.passes[0].constantshadervalues.strength.user;
const bubbleShader = 'shaders/effects/'+bubbles.name+'.frag';
check(bubbleKey==='wwlchain1n4' && getEntry(pkg,bubbleShader),'BUBBLE_BINDING','气泡属性或着色器路径异常');
props[bubbleKey].text='气泡粒子强度';
replacements.set(bubbleShader,fs.readFileSync(new URL('./lib/finale-bubbles.frag',import.meta.url)));
const json=value=>Buffer.from(JSON.stringify(value));
function gate(index,lids,visibility=false){
 return `
let model=0, auto=true, speed=45, start=0, blink=true, show=true;
export function applyUserProperties(d){
 if(d.wwlmodel!==undefined) model=Number(d.wwlmodel);
 if(d.wwlcycle!==undefined) speed=Number(d.wwlcycle);
 if(d.wwlauto!==undefined){auto=d.wwlauto;start=engine.runtime;}
 if(d.wwlblink!==undefined)blink=d.wwlblink;
 if(d.wwlactors!==undefined)show=d.wwlactors;
}
export function update(){
 const t=engine.runtime;
 const step=auto?Math.floor((t-start)/(12-speed*.09)):0;
 if(!show||(model+step)%2!==${index})return ${visibility?"false":"0"};
 ${visibility?'return true;':!lids?'return 1;':index?'return blink?Math.max(0,Math.min(1,(.14-Math.abs(t%3.85-1.8))/.07)):0;':`
 if(!blink)return 0;
 const phase=t%3.85-1.8;
 const shut=phase>=-.047&&phase<.048;
 return ${lids==='half'?'!shut&&phase>=-.105&&phase<.125':'shut'}?1:0;`}
}`;
}
for(const [index,actor] of actors.entries()){
 for(const lids of index?[false,true]:[false,true,"half"]){
   const layer=scene.objects[lids==="half"?5:1+index*2+Number(lids)];
   const model=source.json(layer.image),material=source.json(model.material);
   const {bytes,stats}=bind(actor,parts[index],model.material);
   const puppet='models/'+actor.key+(lids==='half'?'_half':lids?'_lids':'')+'.mdl';
   if(!lids)rigs.push({name:actor.name,puppet,...stats});
   files.push({name:puppet,data:bytes});
   replacements.set(layer.image,json({...model,puppet,autosize:true}));
   material.passes[0].shader='genericimage4';
   replacements.set(model.material,json(material));
   layer.alpha={value:!index&&!lids?1:0,script:gate(index,lids)};
   layer.animationlayers=[{id:1,animation:1,name:'Tide',rate:1,visible:true,additive:false,
     blend:{value:.68,script:`let gain=.68;
export function applyUserProperties(d){if(d.wwlbreath!==undefined)gain=d.wwlbreath/100;}
export function update(){return gain;}`}}];
 }
}
styleClock({source,scene,files,add});
addWater({source,scene,files,add,gate});
const sceneBytes = Buffer.from(JSON.stringify(scene, null, 2) + "\n");
const entries = pkg.entries.map(e => ({name:e.name, data:e.name===source.project.file ? sceneBytes : replacements.get(e.name) ?? getEntry(pkg,e.name)}));
const finalPkg = writePkg([...entries,...files]);
const report = { proposal, rigs, poses: actors.map(a=>a.name), properties: Object.keys(props),
  qa: {blinkPeriod:3.85,viewports:[[1280,720],[1280,800],[1920,810]]} };
for (const dir of ['final-project']) {
  const out = path.join(root, dir);
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'scene.pkg'),finalPkg);
  fs.writeFileSync(path.join(out,'project.json'),JSON.stringify(project,null,2)+'\n');
}
fs.writeFileSync(path.join(root,'report.json'),JSON.stringify(report,null,2)+'\n');
console.log(report.poses, Object.keys(props).length);
