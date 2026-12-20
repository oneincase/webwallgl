import { appendEffect } from '../../shared/agent-mask.mjs';
import { requireThat } from '../../shared/authoring.mjs';

// A small transparent dial, drawn in local pixels. The clock itself remains
// native text so WE can update the time, seconds and locale without a texture atlas.
const dial=`varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform float g_Time;
uniform float g_Strength; // {"material":"strength","default":0.78,"range":[0,1]}
float stroke(float d,float w){return 1.-smoothstep(w-.55,w+.55,abs(d));}
float star(vec2 q,float r){
 vec2 d=abs(q)/r;
 return 1.-smoothstep(.91,1.09,d.x+d.y+9.*d.x*d.y);
}
void main(){
 vec2 p=(v_TexCoord-.5)*vec2(394.,84.);
 float t=g_Time;
 float moon=(1.-smoothstep(11.3,12.5,length(p)))*smoothstep(9.1,10.3,length(p-vec2(4.,-4.)));
 float pearl=star(p-vec2(8.,-6.),4.6)*(.83+.17*sin(t*1.8));
 float halo=exp(-length(p)*.084)*.51*g_Strength;
 vec2 q=vec2(abs(p.x),p.y);
 float h=q.y-.00083*q.x*q.x+1.;
 float wing=smoothstep(23.,31.,q.x)*(1.-smoothstep(133.,165.,q.x));
 float rule=stroke(h,.60)*wing;
 float x=mod(q.x+4.,8.)-4.;
 float major=1.-step(1.,abs(mod(q.x+20.,40.)-20.));
 float tick=stroke(x,.65)*stroke(h+5.+major*1.6,1.55+major*1.6)*wing;
 float point=star(vec2(q.x-168.,h),5.7);
 float flare=exp(-abs(q.x-100.-56.*sin(t*.68))*.06)*wing;
 float alpha=clamp(moon+pearl+halo+rule*(.58+.32*flare)+tick*.68+point*.9,0.,1.);
 vec3 color=mix(vec3(.33,.83,1.),vec3(.87,.99,1.),max(moon,max(pearl,point)));
 gl_FragColor=vec4(color,alpha);
}`;

export function styleClock({source,scene,files,add}){
 const clock=scene.objects.find(o=>o.name==='Local time');
 const date=scene.objects.find(o=>o.name==='Calendar');
 Object.assign(clock,{origin:'314 729 0',pointsize:23,size:'590 128',font:'systemfont_segoeui',castshadow:false,color:'.76 .94 1'});
 clock.scale={value:'1 1 1',script:`let seconds=false, use24=true;
 export function applyUserProperties(d){
   if(d.seconds!==undefined)seconds=d.seconds;
   if(d.use24h!==undefined)use24=d.use24h;
 }
 export function update(){
   const s=seconds?(use24 ? .87 : .68):(use24?1:.87);
   return new Vec3(s,s,1);
 }`};
 Object.assign(date,{origin:'314 654 0',pointsize:6.25,size:'372 46',castshadow:false,color:'.69 .89 1'});
 date.text.script=`const p={};
 export function applyUserProperties(d){for(const k in d)p[k]=d[k];}
 export function update(){
   if(!p.showdate||!p.showclock)return "";
   const d=new Date();
   return (d.getMonth()+1)+"月"+d.getDate()+"日  ·  星期"+"日一二三四五六".charAt(d.getDay());
 }`;
 const image='models/tide_dial.json';
 files.push({name:image,data:Buffer.from(JSON.stringify({width:394,height:84,material:'materials/tide_blank.json'}))});
 const ornament={id:25,name:'月潮刻度',image,origin:'314 797 0',scale:'1 1 1',angles:'0 0 0',parallaxDepth:'0 0',
   visible:{value:true,user:'showclock'}};
 scene.objects.push(ornament);
 add('wwlclockglow','时钟浅蓝光晕',.64,'slider',{min:0,max:1,step:.01,condition:'showclock.value == true'});
 function pass(layer,id,code){
   files.push(...appendEffect(source,scene,layer,[],requireThat,{id,code,
     constants:{strength:{user:'wwlclockglow',value:.64}}}).files);
 }
 pass(ornament,'tide_dial',dial);
 pass(clock,'tide_clock_glow',`varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform vec4 g_Texture0Resolution;
uniform float g_Strength; // {"material":"strength","default":0.64,"range":[0,1]}
void main(){
 vec2 uv=v_TexCoord;
 vec2 px=1./max(vec2(1.),g_Texture0Resolution.xy);
 float ink=texSample2D(g_Texture0,uv).a;
 float thin=ink;
 float blur=0.;
 for(int i=0;i<32;i++){
   float k=float(i)+.5;
   float a=k*2.399963;
   vec2 offset=vec2(cos(a),sin(a))*px;
   if(i<8)thin=min(thin,texSample2D(g_Texture0,uv+offset*1.63).a);
   blur+=texSample2D(g_Texture0,uv+offset*(k*.53)).a*(1.-k/32.);
 }
 ink=mix(thin,ink,.08);
 float halo=(1.-exp(-blur*.072*g_Strength))*(1.-ink);
 float alpha=ink+halo;
 vec3 ice=mix(vec3(.93,1.,1.),vec3(.54,.87,1.),smoothstep(.18,.83,uv.y));
 vec3 color=(ink*ice+halo*vec3(.09,.68,1.))/max(alpha,.0001);
 gl_FragColor=vec4(color,alpha);
}`);
}
