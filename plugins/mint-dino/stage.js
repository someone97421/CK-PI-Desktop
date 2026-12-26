import * as T from './three.js';
import { makeDino } from './model.js';

const { PI, sin, cos, abs, max, min } = Math;
const tau = PI * 2;
const clamp = t => max(0, min(1, t));
const smooth = t => clamp(t)**2 * (3-2*clamp(t));
const duration = { hop: 1.08, wave: 1.62, spin: 1.24, cuddle: 1.62, dance: 1.96 };
const actions = Object.keys(duration);

export function createStage(canvas) {
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-2.46,2.46,2.46,-2.46,.1,30);
  camera.position.set(0,3.69,13);
  camera.lookAt(0,2.13,0);
  const { root, torso, head, tail, mouth, limbs, sparks, star, heart, love, map } = makeDino(scene);
  const glints = sparks.map(s=>s.material);
  const shadow = new T.Mesh(new T.PlaneGeometry(4.6, .82), new T.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { strength: { value: 1 } },
    vertexShader: `varying vec2 v; void main(){v=uv*2.-1.; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader: `varying vec2 v; uniform float strength;
      void main(){ vec2 e=vec2(abs(v.x)-.22,v.y+.06);
        float a=exp(-dot(v,v)*4.9)*.24+exp(-dot(e,e)*32.)*.36;
        gl_FragColor=vec4(.055,.138,.15,a*strength); }`,
  }));
  shadow.position.set(-.06,-.014,-.4);
  scene.add(shadow);

  let clock=0, nextBlink=2.15, action='', start=0, yaw=-.32, pitch=-.086;
  function play(name) {
    const options = actions.filter(a=>a!==action);
    action = name ?? options[Math.floor(Math.random()*options.length)];
    start=clock;
  }
  function draw(dt, { size, theme, getPointer, reducedMotion }) {
    const px = min(448, Math.round(size * max(1.5, window.devicePixelRatio)));
    if (canvas.width!==px || canvas.height!==px) renderer.setSize(px,px,false);
    clock += dt;
    const t=clock, p = reducedMotion ? null : getPointer();
    const dx=p ? Math.atan((p.x/size-.5)*2.35)*.68 : -.30+.07*sin(t*.94);
    const dy=p ? Math.atan((p.y/size-.34)*2.7)*.305-.105 : -.089+.042*sin(t*1.38);
    const follow=1-Math.exp(-dt*9);
    yaw+=(dx-yaw)*follow;
    pitch+=(dy-pitch)*follow;
    const u=action ? clamp((t-start)/duration[action]) : 1;
    const ease=smooth(u*5)*smooth((1-u)*5);
    const wave=action==='wave' ? ease : 0;
    const spin=action==='spin' ? ease : 0;
    const cuddle=action==='cuddle' ? ease : 0;
    const dance=action==='dance' ? ease : 0;
    const step=sin(u*tau*3)*dance;
    const hop=action==='hop' ? sin(PI*clamp((u-.14)/.53)) : 0;
    const squat=action==='hop' ? .12*sin(PI*clamp(u/.14))+.09*sin(PI*clamp((u-.67)/.23)) : 0;
    const lift=hop*.373+spin*.18+.095*abs(step);
    const turn=action==='spin' ? tau*smooth(u) : 0;
    const breath=sin(t*2.65);
    const tilt=.045*sin(t*1.76)+.035;
    const blink=clamp(1-abs(t-nextBlink)/.12);
    if(t>nextBlink+.14) nextBlink=t+2.2+Math.random()*2.6;
    const look=yaw*(1-.75*ease);
    root.position.set(-.085+step*.22,lift,0);
    root.rotation.y=look*.24+turn-.055;
    root.scale.set(1+squat*.65,1-squat,1+squat*.5);
    torso.position.y=1.13+.028*breath-.068*cuddle;
    torso.rotation.z=-step*.17+wave*.054;
    head.rotation.set(pitch*(1-ease)-.14*hop+.16*cuddle-.12*wave-.08*abs(step),
      look*.76+.05+.12*step+.13*wave,tilt+.21*cuddle-.145*wave+step*.13+.13*hop,'YXZ');
    tail.rotation.set(0,.14*sin(t*2.2)+.21*sin(t*11)*ease,.05+.053*sin(t*2.4)+.17*cuddle);
    mouth.visible=ease>.12;
    mouth.scale.y=max(.01,ease*(.82+.27*sin(t*12)));
    for(const {i,arm,foot,eye,bead,closed,brow} of limbs){
      const hi=i===1 ? wave : 0;
      arm.rotation.set(-.61-.045*breath-.71*cuddle+.21*hi+.25*hop,
        -i*.2*cuddle, i*(-.09+.045*breath+hi*(2.05+.33*sin(17*t))+1.91*hop+1.82*spin-.63*cuddle+1.18*dance)+.72*step,'ZXY');
      foot.rotation.set(-.16*hop-.48*max(0,step*i),i*.18,i*.18*hop);
      foot.position.y=.36+.225*max(0,step*i)+max(i,0)*wave*.066;
      bead.position.set((dx-yaw*.55)*.082,(pitch*.5-dy)*.115,0);
      const happy=cuddle>.47 || hop>.62 || (hi>.5 && u<.65);
      bead.visible=!happy;
      bead.scale.y=max(.055,1-blink);
      closed.visible=happy;
      brow.position.y=.56+.022*ease+.01*sin(t*1.88+i);
      brow.position.z=.742-(brow.position.y-.56)*.83;
      eye.rotation.x=-dy*.12;
    }
    for(let i=0;i<sparks.length;i++){
      const s=sparks[i], k=clamp((u-.07-(i%3)*.071)/.695);
      s.visible=k>0 && k<1;
      if(!s.visible) continue;
      const left=i%2===0 ? -1:1, isHeart=action==='cuddle' || (action==='wave' && i%3===0);
      s.geometry=isHeart ? heart:star;
      s.material=isHeart ? love:glints[i];
      s.position.set(left*(1.06+.76*k+.17*sin(i*4+k*6)),1.15+(i%4)*.56+1.47*k,1.75);
      s.rotation.set(.12,cos(i+k*5)*.52,left*(isHeart ? .25 : k*2.8));
      s.scale.setScalar((i%3===0 ? .233 : .151)*sin(k*PI)**.62);
    }
    shadow.material.uniforms.strength.value=(theme==='light' ? .85 : 1.3)*(1-lift*1.36);
    renderer.render(scene,camera);
  }
  function dispose() {
    const resources=new Set([heart,star,love,...glints,map]);
    scene.traverse(obj=>{ if(obj.isMesh){resources.add(obj.geometry);resources.add(obj.material);} });
    resources.forEach(resource=>resource.dispose());
    renderer.dispose();
  }
  return { draw, play, dispose };
}
