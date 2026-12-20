import { appendEffect } from '../../shared/agent-mask.mjs';
import { requireThat } from '../../shared/authoring.mjs';
import { encodeTexRgba } from '../../renderer/vendor/we-scene/pkg/tex-write.js';

const header=`varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform float g_Time;
`;

// Project the moving surface onto a widening cone of water. Distant fish
// are drawn before the puppets, in two staggered, counter-swimming schools.
const water=header+`
uniform float g_Sun; // {"material":"sun","default":0.74,"range":[0,1]}
uniform float g_Fish; // {"material":"fish","default":0.85,"range":[0,1]}
uniform float g_Reef; // {"material":"reef","default":0.78,"range":[0,1]}
uniform float g_Palace; // {"material":"palace","default":0.82,"range":[0,1]}
// Coordinates are in native plate pixels. Keep the bases, stairs and bridge fixed.
float reefMask(vec2 p,vec2 center,vec2 radius){
 return 1.-smoothstep(.65,1.,length((p-center)/radius));
}
vec2 current(vec2 p,float t){
 if(p.y>155.&&p.y<675.)return vec2(0.);
 float m=0.;
 if(p.y<155.){
   m=max(reefMask(p,vec2(55.,42.),vec2(128.,109.)),reefMask(p,vec2(1629.,37.),vec2(116.,100.)));
   m*=smoothstep(0.,92.,p.y);
 }else{
   float fan=reefMask(p,vec2(57.,778.),vec2(102.,112.))*(1.-smoothstep(765.,844.,p.y));
   float leaves=reefMask(p,vec2(158.,857.),vec2(101.,59.))*(1.-smoothstep(849.,905.,p.y));
   leaves*=1.-smoothstep(0.,12.,204.-p.x)*smoothstep(143.,164.,p.x);
   float fringe=reefMask(p,vec2(263.,881.),vec2(62.,51.))*(1.-smoothstep(877.,923.,p.y));
   float right=reefMask(p,vec2(1540.,851.),vec2(100.,84.))*(1.-smoothstep(855.,922.,p.y));
   float fern=reefMask(p,vec2(1653.,799.),vec2(78.,80.))*(1.-smoothstep(790.,852.,p.y));
   float bed=reefMask(p,vec2(1412.,901.),vec2(68.,55.))*(1.-smoothstep(888.,941.,p.y));
   m=max(max(fan,max(leaves,fringe)),max(right,max(fern,bed)));
 }
 float flow=sin(t*1.12+p.x*.012+p.y*.011)+.32*sin(t*1.87-p.y*.032+p.x*.018);
 return g_Reef*m*vec2(7.6*flow,1.8*sin(t*1.29+p.x*.038))*smoothstep(vec2(0.),vec2(14.),min(p,vec2(1672.,941.)-p));
}
// Thin eelgrass clusters between the coral fans. The root is stationary.
vec3 grass(vec3 col,vec2 local,float t,float phase){
 if(abs(local.x)>68.||local.y<0.||local.y>110.)return col;
 for(int i=0;i<9;i++){
   float k=float(i),seed=k*2.7+phase;
   float v=local.y/(72.+30.*cos(seed*2.3));
   if(v>=1.)continue;
   float x=(k-4.)*(3.+5.*v)+4.*sin(seed+6.*v)*v;
   x+=g_Reef*v*v*(15.*sin(t*1.12+phase-v*1.65)+4.*sin(seed+t*2.));
   float d=local.x-x;
   float w=(1.-v)*3.6+.5*sin(v*5.)+.7;
   float coverage=(1.-smoothstep(w-.65,w+.65,abs(d)))*smoothstep(0.,.26,v);
   vec3 blade=mix(vec3(.01,.13,.27),vec3(.07,.8,.91),.2+.48*v+.18*sin(seed));
   blade+=vec3(.02,.27,.37)*exp(-abs(d+w*.55)*2.);
   col=mix(col,blade,coverage*.85);
 }
 return col;
}
vec3 lanterns(vec3 base,vec2 p,float t){
 if(p.x<335.||p.y<100.||p.y>890.)return base;
 // Pink-violet glazing and lamp cores, excluding the blue stone and surface shafts.
 float windows=smoothstep(335.,520.,p.x)*smoothstep(100.,180.,p.y)*(1.-smoothstep(550.,617.,p.y));
 float lamps=smoothstep(526.,550.,p.x)*(1.-smoothstep(976.,996.,p.x))*smoothstep(532.,592.,p.y);
 float glass=smoothstep(.29,.75,base.r)*smoothstep(-.21,.04,base.r-base.g)*smoothstep(.52,.91,base.b);
 float mask=max(windows,lamps)*glass;
 float phase=1.31*sin(p.x*.034)+p.x*.009+p.y*.006;
 float wave=.72*sin(t*1.04+phase)+.28*sin(t*.61-phase*1.7);
 float gain=g_Palace*mask;
 vec3 dim=base*(1.-gain*.47*max(-wave,0.));
 return dim+(1.-dim)*vec3(.97,.66,1.)*gain*.86*max(wave,0.);
}
float oval(vec2 p,vec2 r){return 1.-smoothstep(.88,1.08,length(p/r));}
vec3 shoal(vec3 col,vec2 p,float t,float dir,float h,float scale,float seed){
 float lead=mod(t*(19.+scale*8.)+seed,2320.)-300.;
 float dy=37.*sin(lead*.006)+17.*sin(t*.48+seed);
 vec2 local=vec2((p.x-836.)*dir+836.-lead,p.y-h-dy);
 if(abs(local.y)>115.||local.x>40.||local.x< -330.)return col;
 for(int i=0;i<9;i++){
   float k=float(i);
   float phase=k*7.31+seed;
   vec2 q=local+vec2(k*35.,sin(phase)*42.+14.*cos(k*4.+t*.8));
   float s=scale*(.82+.22*cos(phase*3.1));
   q/=s;
   if(abs(q.x)>34.||abs(q.y)>16.)continue;
   q.y+=q.x*.15*cos(t*.67+phase)+sin(5.*t+phase)*smoothstep(0.,30.,-q.x)*3.;
   float body=oval(q,vec2(17.,6.7));
   float tail=(1.-smoothstep(.0,1.4,abs(q.y)-(-q.x-11.)*.58))*
      smoothstep(10.,15.,-q.x)*(1.-smoothstep(23.,25.,-q.x-.43*abs(q.y)));
   float fin=oval(q+vec2(4.,5.2),vec2(6.,3.8));
   vec3 blue=mix(vec3(.029,.13,.34),vec3(.22,.7,.9),smoothstep(-4.,7.,q.y));
   blue+=vec3(.32,.74,.88)*oval(q-vec2(2.,-3.8),vec2(10.,.85));
   blue+=vec3(.7,.88,.97)*oval(q-vec2(10.,-1.4),vec2(1.25));
   col=mix(col,blue,g_Fish*max(body,max(.72*tail,.65*fin))*(.54+.36*scale));
 }
 return col;
}
void main(){
 vec2 uv=v_TexCoord;
 float t=g_Time;
 float y=uv.y;
 float band=1.-smoothstep(.0,.12,y);
 float ripple=sin(uv.x*92.+y*80.+t*1.7)+.46*sin(uv.x*177.-t*2.2);
 vec2 sampleUV=uv+vec2(.0015*ripple,.002*sin(uv.x*74.+t*1.4+y*190.))*band*g_Sun;
 vec2 p=uv*vec2(1672.,941.);
 sampleUV+=current(p,t)/vec2(1672.,941.);
 vec4 src=texSample2D(g_Texture0,clamp(sampleUV,vec2(0.),vec2(1.)));
 float x=(uv.x-.47)/(1.+1.47*y)+.012*sin(.64*t+uv.x*14.);
 float swells=.5+.5*sin(x*73.+sin(x*38.+t*.63)*2.+t*.39);
 float threads=.5+.5*sin(x*221.-t*.82+sin(x*108.+t*.51)*2.);
 float intensity=(.08+.46*pow(swells,4.)+.29*pow(threads,8.)*swells)
     *exp(-y*3.3)*exp(-x*x*15.)*(.84+.16*sin(t+x*24.));
 vec3 col=src.rgb+vec3(.25,.88,1.)*(1.-src.rgb)*g_Sun*(intensity+band*.08*ripple);
 col=lanterns(col,p,t);
 vec3 fish=shoal(col,p,t,1.,363.,.95,768.);
 fish=shoal(fish,p,t,-1.,220.,.62,998.);
 col=mix(fish,col,reefMask(p,vec2(314.,211.),vec2(301.,139.)));
 if(p.y>825.){
   col=grass(col,vec2(p.x-188.,943.-p.y),t,1.1);
   col=grass(col,vec2(p.x-1489.,954.-p.y),t,3.2);
 }
 gl_FragColor=vec4(col,src.a);
}`;

function orbit(front,swim){
 return header+`
uniform float g_Level; // {"material":"level","default":0.88,"range":[0,1]}
uniform float g_Speed; // {"material":"speed","default":1,"range":[0,2]}
uniform float g_AudioSpectrum16Left[16];
uniform float g_AudioSpectrum16Right[16];
void main(){
 vec2 p=(v_TexCoord-.5)*vec2(${swim?'1096.,544.':'800.,514.'});
 float t=g_Time*g_Speed;
 float bass=clamp(.7*(g_AudioSpectrum16Left[0]+g_AudioSpectrum16Right[1]),0.,1.);
 float treble=clamp(2.*(g_AudioSpectrum16Left[5]+g_AudioSpectrum16Right[9]),0.,1.);
 float energy=clamp(bass+.48*treble,0.,1.);
 float tilt=${swim?'-.12':'.19'}+.072*sin(t*.76);
 vec2 q=vec2(p.x*cos(tilt)-p.y*sin(tilt),p.x*sin(tilt)+p.y*cos(tilt));
 float depth=smoothstep(-2.,2.,q.y*${front?'1.':'-1.'});
 vec2 radii=vec2(${swim?'448.,136.':'308.,112.'})*vec2(1.+.047*bass,1.+.094*bass+.095*sin(t*.86));
 vec2 v=q/radii;
 float ang=atan(v.y,v.x+.00001);
 float d=(length(v)-1.)/max(.001,length(normalize(v+vec2(.00001))/radii));
 float a=ang-t*1.19;
 float wave=sin(ang*3.-t*2.)*(5.+treble*10.);
 float core=abs(d-wave);
 float arc=pow(.5+.5*cos(a*3.),5.);
 float bead=pow(.5+.5*cos(a*3.),240.);
 float dust=pow(.5+.5*cos(ang*96.+t*6.),12.);
 float secondary=abs(d+wave+12.);
 float halo=exp(-core*.085);
 float shine=(.24+.76*arc)*(1.05*exp(-core*.54)+.58*halo)
     +.48*exp(-secondary*.85)*(.5+.5*sin(2.*ang+t))
     +bead*exp(-core*.2)*1.4
     +dust*exp(-abs(d-19.-wave)*.39)*(.28+.72*treble);
 vec3 color=mix(vec3(.14,.94,1.),vec3(.78,.42,1.),.5+.5*sin(a*2.+.8));
 color=mix(color,vec3(.97,1.,1.),min(.95,shine*.58));
 float alpha=depth*g_Level*min(1.,shine*(.45+1.95*energy))*smoothstep(.001,.07,energy);
 gl_FragColor=vec4(color,alpha);
}`;
}

export function addWater({source,scene,files,add,gate}){
 const bind=(user,value)=>({user,value});
 const slider=(key,name,value,max=1)=>add(key,name,value,'slider',{min:0,max,step:.01});
 slider('wwlreef','珊瑚与水草摆幅',.78);
 slider('wwlpalace','宫殿灯光明暗',.82);
 slider('wwlsun','海面波光与光束',.74);
 slider('wwlfish','鱼群可见度',.85);
 slider('wwlorbit','环绕音频光轨',.88);
 slider('wwlspin','光轨转速',1,2);
 function pass(layer,id,code,constants){
   files.push(...appendEffect(source,scene,layer,layer.effects??[],requireThat,{id,code,constants}).files);
 }
 pass(scene.objects[0],'tide_water',water,{sun:bind('wwlsun',.74),fish:bind('wwlfish',.85),reef:bind('wwlreef',.78),palace:bind('wwlpalace',.82)});
 const put=(name,value)=>files.push({name,data:Buffer.from(JSON.stringify(value))});
 const mat='materials/tide_blank.json';
 put(mat,{passes:[{shader:'genericimage2',textures:['tide_blank'],blending:'translucent',cullmode:'nocull',depthtest:'disabled',depthwrite:'disabled'}]});
 files.push({name:'materials/tide_blank.tex',data:encodeTexRgba({width:4,height:4,rgba:new Uint8Array(64)})});
 const before=[],after=[];
 for(const index of [0,1]){
   const image='models/tide_ring_'+index+'.json';
   put(image,{width:index?1096:800,height:index?544:514,material:mat});
   for(const front of [false,true]){
     const id=21+index*2+Number(front);
     const layer={id,image,name:(index?'游弋':'迎宾')+'·'+(front?'前':'后')+'光轨',
       origin:index?'1117 467 0':'1260 472 0',scale:'1 1 1',angles:'0 0 0',parallaxDepth:'0 0',
       visible:{value:!index,script:gate(index,false,true)}};
     pass(layer,'tide_orbit_'+id,orbit(front,index),{level:bind('wwlorbit',.88),speed:bind('wwlspin',1)});
     (front?after:before).push(layer);
   }
 }
 scene.objects.splice(6,0,...after);
 scene.objects.splice(1,0,...before);
}
