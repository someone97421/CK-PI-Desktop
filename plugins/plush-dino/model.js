import { Group } from './three.js';
import { cloth, voxels } from './fleece.js';

const mint = 0x52dcb2, jade = 0x34bd9e, milk = 0xffedb5, leaf = 0xc5ec66;
const black = 0x231d2e, white = 0xffffee, red = 0xfb5144;
const group = (parent,x=0,y=0,z=0) => {
  const node = new Group();
  node.position.set(x,y,z);
  parent.add(node);
  return node;
};

// 从下往上指定每层的宽度、厚度、切角和重复次数。
function layers(spec) {
  const cells = [];
  let y = .5 - spec.reduce((sum,row) => sum+(row[3] ?? 1),0)/2;
  for (const [w,d,cut=0,count=1] of spec) {
    for (let j=0; j<count; j++,y++) {
      for (let x=0; x<w; x++) for (let z=0; z<d; z++) {
        if (Math.min(x,w-1-x)+Math.min(z,d-1-z) >= cut) cells.push([x-(w-1)/2,y,z-(d-1)/2]);
      }
    }
  }
  return cells;
}

function pixels(rows) {
  const cells=[];
  rows.forEach((row,y)=>[...row].forEach((v,x)=>{
    if(v==='#') cells.push([x-(rows[0].length-1)/2,(rows.length-1)/2-y,0]);
  }));
  return cells;
}

export function makeDino(scene) {
  const {material,grain}=cloth();
  const part=(parent,color,at,cells,pile=1,scale=[1,1,1],shadows=[])=>
    voxels(parent,material,color,at,scale,cells,pile,shadows);
  const cube=(parent,color,at,scale,pile=0)=>part(parent,color,at,[[0,0,0]],pile,scale);
  const root=group(scene), body=group(root,0,6.65,0), head=group(body,0,11.15,.5);
  const tail=group(body,1.5,-2.1,-3.3);
  const sides=[-1,1];
  const shoulders=sides.map(i=>[i*4,1,4,2.3,3.6,2.3,.53]);
  part(body,jade,[0,0,0],layers([[8,6,1],[10,8,1],[12,10,2,6],[10,10,2,2],[10,8,2]]),1,[1,1,1],
    [...shoulders,[0,4.3,1,8,2.2,7,.55],[0,-4,0,6,2,7,.4]]);
  part(body,milk,[0,-.4,4.73],layers([[6,2],[8,2,0,6],[6,2,0,2]]),.76,[1,.98,1],
    [[0,3.8,1,4.5,1.55,2,.59],[0,-4,1,5,1.5,3,.23],...sides.map(i=>[3.8*i,.4,1,1.85,3.5,2,.46])]);
  const fin=layers([[2,4,0,2],[2,2]]);
  for (let i=0;i<3;i++) part(body,leaf,[0,3.6-i*3,-5.05],fin,.82,[.86,.83,.7]).rotation.x=-1.45;
  const tailBlocks=[];
  for (const [x,y,z,w,h] of [[0,-1,0,6,6],[1,-1,-1,6,6],[2,-1,-2,6,6],[3,-1,-3,6,6],[4,-1,-4,6,6],
    [5,-1,-4,4,5],[6,-1,-4,4,5],[7,-1,-4,4,4],[8,0,-4,4,4],[9,1,-4,2,3],[10,2,-4,2,3]]) {
    for(let a=0;a<w;a++) for(let b=0;b<h;b++) tailBlocks.push([x,y+b-Math.floor(h/2),z+a-w/2]);
  }
  part(tail,jade,[0,0,0],tailBlocks,1,[1,1,1],[[1,-1,-1,5,6,4,.48]]);
  for (const [x,y,z] of [[3.2,2,-3.6],[6.1,1.45,-4.4],[8.5,2,-4.4]]) {
    part(tail,leaf,[x,y,z],fin,.85,[.82,.78,.65]).rotation.set(0,1.57,.2,'ZXY');
  }

  const scarf=group(body,0,4.45,0);
  part(scarf,red,[0,0,0],layers([[12,12,3,2]]),.86,[1.04,1.17,1.04],[[0,1,2,10,1.3,9,.46]]);
  const ribbon=group(scarf,4.5,0,-2.6);
  part(ribbon,0xed4145,[3,.38,-.5],pixels(['     ###','  ######','####### ','######  ','###     ']),.77,[.88,.71,1.65]);
  const bell=part(scarf,0xffbd38,[-1.25,-.88,6.64],pixels(['  ##  ',' #### ','######','######','######',' #### ']),.28,[.53,.5,1.46]);
  cube(bell,white,[-.54,.51,.76],[.59,.53,.14]);
  cube(bell,0x985533,[0,-.44,.76],[2.87,.23,.16]);
  cube(bell,0x864026,[0,-.44,.81],[.61,.73,.15]);

  const headShape=layers([[10,8,1],[14,10,2],[16,12,2,8],[14,12,2],[14,10,2],[10,8,1]]);
  const eyeShade=sides.map(i=>[i*4.08,2,6,1.75,2.1,1,.54]);
  part(head,mint,[0,0,0],headShape,1,[1,1,1],
    [[0,-2.5,6,6.8,3.2,2.1,.55],[0,6.5,-1,2.3,1.4,6,.35],...eyeShade]);
  for (const [y,z,a] of [[7.29,1.35,.04],[6.64,-2.85,-.25],[5,-5.1,-.89],[1.52,-6.6,-1.48],[-2.3,-6.5,-1.67],[-5.1,-4.88,-2.18]]) {
    part(head,leaf,[0,y,z],fin,.96,[1.3,1,.92]).rotation.x=a;
  }
  const snout=group(head,0,-2.27,6.52);
  part(snout,0x7be8bd,[0,0,0],layers([[10,4,1],[12,6,1,4],[10,4,1]]),.92,[.97,.93,1],
    sides.map(i=>[i*2.15,.91,3,.75,.85,.55,.65]));
  const smile=part(snout,black,[0,-.96,3.215],pixels(['#         #',' ######### ']),0,[.47,.365,.31]);
  const mouth=group(snout,0,-1.1,3.2);
  part(mouth,black,[0,0,.08],pixels(['###########',' ######### ','  #######  ','   #####   ']),0,[.49,.5,.32]);
  part(mouth,0xff7785,[0,-.46,.29],pixels([' ##### ','#######']),0,[.38,.39,.18]);
  const limbs=sides.map(i=>{
    cube(snout,0x216461,[i*2.15,.92,3.11],[.74,.91,.45],.19);
    cube(snout,white,[i*1.86,-1.35,3.32],[.6,.7,.46],.15);
    cube(snout,0xd7ffbe,[i*3.83,.38,3.09],[.5,.53,.33],.12);
    cube(snout,0xd7ffbe,[i*4.51,.96,3.08],[.33,.33,.32],.12);
    const eye=group(head,4.06*i,2.16,6.16);
    const bead=group(eye);
    part(bead,black,[0,0,0],pixels([' ### ','#####','#####','#####','#####',' ### ']),0,[.48,.49,.76]);
    cube(bead,white,[-.36,.59,.405],[.83,.84,.2]);
    cube(bead,0xbbe5ff,[.55,-.49,.402],[.36,.37,.21]);
    const closed=part(eye,black,[0,0,.12],pixels([' ### ','#   #']),0,[.48,.45,.39]);
    part(head,0xff948a,[5.58*i,.04,6.14],pixels([' ### ','#####',' ### ']),.49,[.54,.44,.59]).rotation.y=i*.5;
    const arm=group(body,i*5.25,2.13,2.87);
    part(arm,mint,[0,-1.72,0],layers([[2,2],[4,4,1,4],[2,2]]),1,[1,1.1,1],[[0,2.4,-.1,3,2,3,.48]]);
    const foot=group(root,i*3.38,2.12,1.1);
    part(foot,jade,[0,.25,0],layers([[6,6,1,4],[4,4]]),1,[1,.96,1.06],[[0,2,-1,5,2,5,.49]]);
    part(foot,mint,[0,-.23,1.82],layers([[6,6,1,3],[4,4]]),.93,[1,.92,1],[[0,-1.9,1,4,.8,4,.35]]);
    for(const x of [-1.42,0,1.42]) cube(foot,milk,[x,-.73,4.84],[1.04,1.02,1.12],.59);
    return { i,arm,foot,bead,closed };
  });

  // 粒子也用立体像素块拼，不另开透明图层。
  const hearts=pixels([' ##  ## ','########','########',' ###### ','  ####  ','   ##   ']);
  const sparkle=pixels(['  #  ','  #  ','#####','  #  ','  #  ']);
  const sparks=Array.from({length:6},(_,i)=>{
    const heart=i%2===0;
    return part(scene,heart?0xff6384:0xffc33a,[0,0,0],heart?hearts:sparkle,.24,[.45,.45,.52]);
  });
  const keyboard=group(root,0,4.28,8.55);
  keyboard.rotation.x=.36;
  part(keyboard,0x766497,[0,0,0],layers([[16,5,1]]),.3,[1,.88,1]);
  const keys=sides.map(i=>{
    const half=group(keyboard,i*3.5,.56,0);
    const caps=[];
    for(let row=-1;row<=1;row++) for(let col=-2;col<=2;col++) {
      if(row===1 && col*i<0) continue;
      caps.push([col*2,0,row*2]);
    }
    part(half,0xfff8ff,[0,0,0],caps,.2,[.69,.59,.69]);
    return half;
  });
  cube(keyboard,0xfda696,[0,.62,1.38],[5.16,.59,1.12],.23);
  return {root,body,tail,head,mouth,smile,limbs,ribbon,sparks,grain,keyboard,keys};
}
