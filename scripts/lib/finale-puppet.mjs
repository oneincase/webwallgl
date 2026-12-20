import fs from 'node:fs';
import path from 'node:path';
import { decode, encode } from 'fast-png';
import { writePsdUint8Array, readPsd, initializeCanvas } from 'ag-psd';
import { encodeMDL } from '../../renderer/vendor/we-scene/pkg/mdl-write.js';
import { verifyRig } from '../../shared/agent-rig.mjs';
import { requireThat as check } from '../../shared/authoring.mjs';

initializeCanvas(()=>{throw Error('expected pixels')},(width,height)=>({width,height,data:new Uint8ClampedArray(width*height*4)}));
// Joint locations in native artwork pixels, relative rotation in degrees and phase lag.
const names=['waist','chest','head','hair','hair_tip','arm_left','arm_right','skirt','tail','tail_end','fin'];
const parents=[-1,0,1,2,3,1,1,0,0,8,9];
const degrees=[0,1.15,1.7,1.15,1.4,2.5,-2.25,1.1,1.15,1.85,2.8];
const delays=[0,0,.55,1.1,1.9,.8,1.2,.8,.4,1.15,1.94];
export const actors=[
 {key:'welcome',name:'迎宾',rect:[1010,32,516,864],
  joints:[[268,310],[259,289],[245,177],[177,152],[140,236],[211,214],[323,245],[252,330],[245,485],[206,640],[165,810]],
  eyes:[[216,133,15,13,-.4],[264,113,16,14,-.35]],
  region(x,y){
    if(y<172 || (x>320&&y<195))return 2;
    if(y>575 && (x>279 || y>813 || (x>165&&y>731)))return 10;
    if(y>572 || (y>470&&x>167&&x<316&&y>470+.18*(x-170)))return y>635?9:8;
    if(y<419&&x<210&&x<396-y*.68&&x>226-y*.50&&y>235)return 5;
    if(y>355&&y<414&&x<137)return 5;
    if(x>330&&y<438&&y<1.05*x-10)return 6;
    if(x<174&&y<311)return y<230?3:4;
    if(y>310)return 7;
    return y>272?0:1;
  }},
 {key:'swim',name:'游弋',rect:[598,155,970,546],
  joints:[[571,549],[536,514],[478,363],[541,285],[833,352],[407,422],[598,426],[597,560],[825,742],[1179,746],[1460,428]],
  eyes:[[417,278,9,16,.02],[469,280,19,17,.16]],
  region(x,y){
    if(x>1250&&y<451)return 10;
    if((x>1016&&y>545)||(y>650&&x>966-(y-650)*.93)||y>837)return x>1150?9:8;
    if(x<424&&y>357&&y<490 || x<340&&y<490)return 5;
    if(x>588&&y>385+.266*(x-588)&&y<487+.34*(x-588)&&y<590)return 6;
    if(y<360&&x<550||x<677&&y<240)return 2;
    if(y<536&&x>550&&y<365+.32*(x-550)||x>815&&y<498)return x<817?3:4;
    if(y>562)return 7;
    return y>506?0:1;
  }}
];

// Top and bottom limits follow the bangs, eye corners and cheek blush.
// The left and right lashes have different curvature in this three-quarter view.
function welcomeLids(width,height,half){
 const data=new Uint8Array(width*height*4);
 const outlines=[
   [[200,131,141],[204,126,143],[210,122,145],[216,122,146],[222,124,144],[227,132,140],[229,134,137]],
   [[247,110,114],[250,105,119],[256,102,125],[263,99,126],[269,100,125],[275,102,120],[279,104,111]]
 ];
 const clamp=n=>Math.max(0,Math.min(1,n));
 for(const [i,points] of outlines.entries()){
   const left=points[0][0],right=points.at(-1)[0];
   for(let x=left;x<=right;x++){
     const k=points.findIndex(p=>p[0]>=x);
     const [x0,t0,b0]=points[Math.max(0,k-1)], [x1,t1,b1]=points[k];
     const f=(x-x0)/(x1-x0||1),top=t0+(t1-t0)*f,bottom=b0+(b1-b0)*f;
     const u=(x-left)/(right-left),q=i?u:1-u;
     const arc=4*u*(1-u);
     const lash=(i?116-9*u:139-6*u)+(half?-2:3.3)*arc;
     for(let y=Math.floor(top)-2;y<=bottom+2;y++){
       const shade=clamp((y-top)/6),blush=clamp(1-(bottom-y)/6);
       const skin=[220+3*shade,179+18*shade-21*blush,212+12*shade-17*blush];
       const line=Math.abs(y-lash);
       const ink=clamp(.75+(.65+1.2*q)*Math.sqrt(arc)-line);
       const alpha=clamp(Math.min(y-top+1.5,(half?lash:bottom)-y+1.6,x-left+.5,right-x+.5)/2);
       const color=skin.map((v,c)=>v*(1-ink)+[38,23,59][c]*ink);
       data.set([...color,255*Math.max(alpha,ink)],4*(y*width+x));
     }
   }
 }
 return {width,height,data};
}

function eyelids(actor,width,height){
 if(actor.key==="welcome")return welcomeLids(width,height,false);
 const data=new Uint8Array(width*height*4);
 for(const [cx,cy,rx,ry,tilt] of actor.eyes){
   for(let y=cy-30;y<=cy+30;y++)for(let x=cx-27;x<=cx+27;x++){
     const u=(x-cx)/rx,v=(y-cy)/ry-u*tilt;
     const alpha=Math.max(0,Math.min(1,(1.24-Math.hypot(u,v))*4));
     if(!alpha)continue;
     const ink=Math.max(0,Math.min(1,(.165-Math.abs(v-.19+.32*u*u))*10));
     data.set([245-209*ink,204-180*ink,213-150*ink,255*alpha],4*(y*width+x));
   }
 }
 return {width,height,data};
}

// Split opaque samples exactly once. Derive the skin weights from those same part masks.
export function prepare(dir,actor){
 const {key,name,rect,region}=actor;
 const img=decode(fs.readFileSync(path.join(dir,key+'.png')));
 const {width:w,height:h,data}=img;
 check(img.channels===4,'ALPHA','角色必须带透明度');
 const labels=new Uint8Array(w*h);
 const bounds=names.map(()=>[w,h,0,0]);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
   const k=y*w+x;
   if(!data[4*k+3])continue;
   const id=region(x,y),b=bounds[id];
   labels[k]=id+1;
   b[0]=Math.min(x,b[0]);b[1]=Math.min(y,b[1]);b[2]=Math.max(x,b[2]);b[3]=Math.max(y,b[3]);
 }
 const children=bounds.map(([left,top,r,b],id)=>{
   const width=r-left+1,height=b-top+1;
   check(width>0&&height>0,'PART',names[id]);
   const pixels=new Uint8ClampedArray(4*width*height);
   for(let y=0;y<height;y++)for(let x=0;x<width;x++){
     const k=(top+y)*w+left+x;
     if(labels[k]===id+1)pixels.set(data.subarray(k*4,k*4+4),(y*width+x)*4);
   }
   return {name:names[id],left,top,imageData:{width,height,data:pixels}};
 });
 const eyes=eyelids(actor,w,h);
 fs.writeFileSync(path.join(dir,key+'-lids.png'),encode(eyes));
 children.push({name:'closed_eyes',hidden:true,imageData:eyes});
 if(key==="welcome"){
   const half=welcomeLids(w,h,true);
   fs.writeFileSync(path.join(dir,"welcome-half.png"),encode(half));
   children.push({name:"half_closed_eyes",hidden:true,imageData:half});
 }
 const psd=writePsdUint8Array({width:w,height:h,imageData:img,children});
 const decoded=readPsd(psd,{useImageData:true,skipCompositeImageData:true});
 check(decoded.children.every((layer,i)=>Buffer.from(layer.imageData.data).equals(Buffer.from(children[i].imageData.data))),'PSD','分层回读不一致');
 fs.writeFileSync(path.join(dir,key+'.psd'),psd);
 return {labels,w,h,layers:[{name,file:key+'.png',rect},{name:name+'·闭眼',file:key+'-lids.png',rect}]};
}

export function bind(actor,{labels,w,h},material){
 const [, ,W,H]=actor.rect;
 const bones=actor.joints.map(([x,y],i)=>{
   const parent=parents[i], [px,py]=actor.joints[parent]??[w/2,h/2];
   return {name:names[i],parent,matrix:[1,0,0,0,0,1,0,0,0,0,1,0,(x-px)*W/w,(py-y)*H/h,0,1]};
 });
 const mesh={material,positions:[],uvs:[],indices:[],weights:[],boneIdx:[]};
 const cols=Math.ceil(W/12),rows=Math.ceil(H/12),map=new Map();
 function vertex(c,r){
   const key=r*(cols+1)+c;
   if(map.has(key))return map.get(key);
   const id=map.size,u=c/cols,v=1-r/rows;
   map.set(key,id);
   mesh.positions.push((u-.5)*W,(.5-v)*H,0);
   mesh.uvs.push(u,v);
   const influence=names.map(()=>0);
   for(let dy=-54;dy<=54;dy+=3)for(let dx=-54;dx<=54;dx+=3){
     const x=Math.floor((u+dx/W)*w),y=Math.floor((v+dy/H)*h);
     if(x<0||x>=w||y<0||y>=h)continue;
     const part=labels[y*w+x];
     if(part)influence[part-1]+=Math.exp(-(dx*dx+dy*dy)/630);
   }
   const ids=names.map((_,i)=>i).sort((a,b)=>influence[b]-influence[a]).slice(0,4);
   if(influence[0]>.63*influence.reduce((a,b)=>a+b,0))ids.splice(0,4,0,0,0,0);
   const total=ids.reduce((s,i)=>s+influence[i],0);
   mesh.boneIdx.push(...ids);
   mesh.weights.push(...(ids[0]===ids[1]||!total?[1,0,0,0]:ids.map(i=>influence[i]/total)));
   return id;
 }
 const cells=new Set();
 for(let k=0;k<labels.length;k++)if(labels[k]){
   const c=Math.floor((k%w)*cols/w),r=Math.floor((h-1-Math.floor(k/w))*rows/h);
   cells.add(r*cols+c);
 }
 for(const key of cells){
   const c=key%cols,r=Math.floor(key/cols);
   const a=vertex(c,r),b=vertex(c+1,r),d=vertex(c,r+1),e=vertex(c+1,r+1);
   mesh.indices.push(a,b,e,a,e,d);
 }
 const fps=24,frameCount=120;
 const tracks=bones.map(({matrix:m},i)=>{
   const values=[];
   for(let f=0;f<=frameCount;f++){
     const t=(f%frameCount)*2*Math.PI/frameCount-delays[i];
     const a=(actor.key==="swim"?.59:1)*degrees[i]*Math.PI/180*(.84*Math.sin(t)+.16*Math.sin(t*2));
     values.push(m[12],m[13]+(i===1?3*Math.cos(t):0),0,0,0,a,1,1,1);
   }
   return values;
 });
 const bytes=encodeMDL({bones,meshes:[mesh],animations:[{id:1,name:'Tide',mode:'loop',fps,frameCount,tracks}]});
 return {bytes,stats:{...verifyRig(bytes,check),bones:names,joints:actor.joints,rect:actor.rect}};
}
