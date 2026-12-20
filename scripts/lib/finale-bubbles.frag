varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform sampler2D g_Texture1; // {"hidden":true}
uniform float g_Time;
uniform float g_Strength; // {"material":"strength","default":0.85,"range":[0,1]}
uniform float g_AudioSpectrum16Left[16];

float tideHash(vec2 a){
 vec3 p=fract(vec3(a.xyx)*vec3(.1031,.1030,.0973));
 p+=dot(p,p.yzx+33.33);
 return fract((p.x+p.y)*p.z);
}

// Each column moves continuously. Re-seed at cell boundaries, outside the
// bubble's footprint, so the refraction and highlights travel with the sphere.
vec3 bubbles(vec3 col,vec2 px,vec2 pitch,float speed,float radius,float seed,float opacity){
 float lane=floor((px.x+seed)/pitch.x);
 float id=tideHash(vec2(lane,seed));
 vec2 grid=vec2((px.x+seed)/pitch.x,(px.y+g_Time*speed*(.78+.43*id))/pitch.y+id*6.);
 float a=tideHash(floor(grid)+seed);
 float b=tideHash(floor(grid)+seed+2.78);
 float wave=sin(g_Time*1.32+a*19.)+.38*sin(g_Time*.76+b*13.);
 vec2 center=vec2(.5+.4*(a-.5)+.073*wave,.5+.45*(b-.5));
 vec2 delta=(fract(grid)-center)*pitch;
 float r=radius*(.46+.54*fract(11.1*b+3.7*a));
 if(dot(delta,delta)>2.25*r*r)return col;
 vec2 q=delta/r;
 float wobble=.038*sin(2.7*g_Time+b*13.);
 q*=vec2(.97+wobble,1.03-wobble);
 float d=length(q);
 float aa=.86/r;
 float inside=1.-smoothstep(.97-aa,.97+aa,d);
 float rim=1.-smoothstep(.015,.095+aa,abs(d-.89));
 vec2 n=q/max(d,.001);
 float top=max(0.,dot(n,vec2(-.52,-.854)));
 float bottom=max(0.,dot(n,vec2(.32,.947)));
 float gleam=1.-smoothstep(.06,.15+aa,length((q-vec2(-.37,-.62))*vec2(.76,1.22)));
 float sparkle=1.-smoothstep(.02,.085+aa,length(q-vec2(-.66,-.28)));
 float fresnel=pow(min(d,1.),4.);
 vec2 lens=v_TexCoord-q*(r*.49*fresnel)/vec2(1672.,941.);
 vec3 refracted=texSample2D(g_Texture0,clamp(lens,vec2(0.),vec2(1.))).rgb;
 vec3 glass=mix(col,refracted*vec3(.56,.76,.88),inside*(.17+.72*fresnel));
 float light=rim*(.26+.82*top*top+.54*bottom*bottom);
 glass+=vec3(.33,.84,1.)*(light+.14*inside*fresnel);
 glass+=vec3(.87,1.,1.)*(gleam+.91*sparkle+.46*rim*pow(top,8.));
 glass+=vec3(.68,.43,1.)*.38*bottom*inside*fresnel;
 return mix(col,min(glass,vec3(1.)),opacity);
}
void main(){
 vec2 uv=v_TexCoord;
 vec4 src=texSample2D(g_Texture0,uv);
 vec2 p=uv*vec2(1672.,941.);
 float mask=texSample2D(g_Texture1,uv).r;
 float clearClock=smoothstep(.78,1.14,length((p-vec2(314.,211.))/vec2(267.,121.)));
 float amount=clamp(g_Strength*mask*clearClock*(1.+.16*g_AudioSpectrum16Left[0]),0.,1.);
 vec3 col=src.rgb;
 if(amount>.001){
   col=bubbles(col,p,vec2(125.,118.),32.,5.4,32.,.66);
   col=bubbles(col,p,vec2(184.,201.),54.,11.,99.,.91);
   col=bubbles(col,p,vec2(294.,313.),76.,20.,175.,1.);
 }
 gl_FragColor=vec4(mix(src.rgb,col,amount),src.a);
}
