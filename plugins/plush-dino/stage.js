import * as T from './three.js';
import { makeDino } from './model.js';

const { sin, cos, PI, min, max, abs } = Math;
const duration = { hop: 1.12, wave: 1.76, cuddle: 1.68, spin: 1.38, dance: 2.1, type: 2.72 };
const clamp = x => max(0,min(1,x));
const ease = x => clamp(x)**2*(3-2*clamp(x));

export function createStage(canvas) {
  const renderer = new T.WebGLRenderer({ canvas, alpha:true, antialias:true, powerPreference:'low-power', failIfMajorPerformanceCaveat:true });
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-16,16,16,-16,.1,150);
  camera.position.set(0,26,78);
  camera.lookAt(0,13.55,0);
  const {root,body,head,tail,limbs,mouth,smile,ribbon,sparks,grain,keyboard,keys}=makeDino(scene);
  const shadow = new T.Mesh(new T.PlaneGeometry(32,5),new T.ShaderMaterial({
    transparent:true, depthWrite:false, uniforms:{strength:{value:1}},
    vertexShader:`varying vec2 v; void main(){v=uv*2.-1.;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader:`varying vec2 v; uniform float strength;
      void main(){vec2 p=vec2(abs(v.x)-.21,v.y+.08);float a=.27*exp(-dot(v,v)*4.9)+.45*exp(-dot(p,p)*21.);
      gl_FragColor=vec4(.07,.09,.18,a*strength);}`,
  }));
  shadow.position.set(-.72,-.02,2);
  scene.add(shadow);

  let t=0, start=0, action='', blinkAt=2.4, yaw=-.53, pitch=-.045;
  function play(name) {
    const options=Object.keys(duration).filter(key=>key!==action);
    action=name ?? options[Math.floor(Math.random()*options.length)];
    start=t;
  }
  function draw(dt,{size,theme,getPointer,reducedMotion}) {
    const px=min(448,Math.round(size*max(1.5,window.devicePixelRatio)));
    if(canvas.width!==px || canvas.height!==px) renderer.setSize(px,px,false);
    if(reducedMotion){ action=''; t=0; blinkAt=2.4; yaw=-.53; pitch=-.045; }
    t+=dt;
    const p=reducedMotion ? null : getPointer();
    const x=p ? Math.atan((p.x/size-.5)*2.94)*.73 : -.51+.084*sin(t*.95);
    const y=p ? Math.atan((p.y/size-.33)*2.86)*.29-.117 : -.063+.047*sin(t*1.53);
    const speed=1-Math.exp(-dt*9);
    yaw+=(x-yaw)*speed;
    pitch+=(y-pitch)*speed;
    const u=action ? clamp((t-start)/duration[action]) : 1;
    const pulse=ease(u*5)*ease((1-u)*5);
    const hi=action==='wave' ? pulse : 0;
    const typing=action==='type' ? pulse : 0;
    const tap=typing*sin(u*PI*22);
    keyboard.visible=typing>0;
    if(keyboard.visible) {
      keyboard.scale.setScalar(typing);
      keyboard.position.y=2.1+2.65*typing;
      keys[0].position.y=.62+.16*tap;
      keys[1].position.y=.62-.16*tap;
    }
    const hug=action==='cuddle' ? pulse : 0;
    const spin=action==='spin' ? pulse : 0;
    const dance=action==='dance' ? pulse : 0;
    const step=dance*sin(u*PI*6);
    const jump=action==='hop' ? sin(PI*clamp((u-.14)/.58)) : 0;
    const squash=action==='hop' ? .107*sin(PI*clamp(u/.14))+.088*sin(PI*clamp((u-.72)/.23)) : 0;
    const lift=jump*2.45+spin*1.22+abs(step)*.54;
    const turn=action==='spin' ? PI*2*ease(u) : 0;
    const breath=sin(t*2.58);
    const look=yaw*(1-pulse*.66);
    const blink=clamp(1-abs(t-blinkAt)/.12);
    if(t>blinkAt+.12) blinkAt=t+2+Math.random()*2.7;
    root.position.set(-.55+1.14*step,lift,0);
    root.rotation.y=turn+look*.32-.095;
    root.scale.set(1+squash*.65,1-squash,1+squash*.62);
    body.position.y=6.65+.15*breath-.28*hug;
    body.rotation.z=.065*hi-.117*step;
    head.rotation.set(pitch*(1-pulse)-.183*jump-.13*hi+.072*hug-.11*abs(step)+.181*typing+.024*abs(tap),
      look*.68+.078+.14*step+.13*hi, .035+.043*sin(t*1.66)+.18*hug-.17*hi+.083*step+.095*jump,'YXZ');
    tail.rotation.set(0,.12*sin(t*2.76)+.13*sin(t*9)*pulse,.097+.082*sin(t*2.55)+.13*hug);
    ribbon.rotation.set(0,.16*sin(t*3.28),-.14+.134*sin(t*3)+.18*jump);
    mouth.visible=pulse>.18 && !typing;
    smile.visible=!mouth.visible;
    mouth.scale.y=.42+pulse*(.48+.13*sin(t*11));
    for(const {i,arm,foot,bead,closed} of limbs){
      const wave=i===1 ? hi : 0;
      arm.rotation.set(-.75-.057*breath-.63*hug+.45*wave+.48*jump,
        -i*.23*hug,i*(-.16+.041*breath+wave*(2.17+.27*sin(t*16))+1.96*jump+1.7*spin-.57*hug+1.13*dance)+.62*step,'ZXY');
      arm.position.z=2.87+1.74*typing;
      arm.rotation.x-=.31*typing-.205*tap*i;
      arm.rotation.z-=i*.48*typing;
      foot.rotation.set(-.16*jump-.5*max(0,step*i),.12*i,.17*jump*i);
      foot.position.y=2.12+1.38*max(0,step*i)+max(i,0)*hi*.35;
      bead.position.set((x-yaw*.49)*.49,(pitch*.47-y)*.61,0);
      closed.visible=hug>.46 || jump>.59 || (wave>.51 && u<.65);
      bead.visible=!closed.visible;
      bead.scale.y=max(.07,1-blink);
    }
    sparks.forEach((s,i)=>{
      const k=clamp((u-.06-(i%3)*.075)/.73);
      s.visible=k>0 && k<1 && (!typing || i%2===1);
      if(!s.visible) return;
      const sign=i<3 ? -1 : 1;
      s.position.set(sign*(9.88+3*k+.8*sin(i*4+k*6)),7+(i%3)*5.4+10*k,11);
      s.rotation.set(-.05,cos(i+k*5)*.63,sign*(i%2===0 ? .21 : k*2.74));
      s.scale.setScalar((i%2===0 && !hug ? .68 : 1)*sin(k*PI)**.65);
    });
    shadow.material.uniforms.strength.value=(theme==='light' ? .77 : 1.26)*(1-lift*.19);
    renderer.render(scene,camera);
  }
  function dispose() {
    const resources=new Set([grain]);
    scene.traverse(obj=>{if(obj.isMesh){resources.add(obj.geometry);resources.add(obj.material);}});
    resources.forEach(item=>item.dispose());
    renderer.dispose();
  }
  return {draw,play,dispose};
}
