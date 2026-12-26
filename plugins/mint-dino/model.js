import * as T from './three.js';

const { sin, cos, PI, sqrt, max } = Math;
const mint = 0x66d8b4, jade = 0x49c6a6, cream = 0xffedc3, lime = 0xc4e881;
const ink = 0x282133;

function attach(parent, item, x, y, z) {
  parent.add(item);
  item.position.set(x, y, z);
  return item;
}
const group = (parent, x = 0, y = 0, z = 0) => attach(parent, new T.Group(), x, y, z);

// 一张可平铺的绒面噪声，红色通道模拟纤维，绿色通道模拟绒团。所有部件共享。
function fleece() {
  const bytes = new Uint8Array(128 * 128 * 4);
  let seed = 176;
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = seed >>> 24;
  }
  const map = new T.DataTexture(bytes, 128, 128);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}

// 使用局部坐标取样，转头、眨眼时绒毛与布料一起移动。阴影在建模时烘到顶点。
function fabric(map, color, pile) {
  return new T.ShaderMaterial({
    uniforms: { tint: { value: new T.Color(color).convertLinearToSRGB() }, pile: { value: pile }, grain: { value: map } },
    vertexShader: `
      attribute float shade;
      varying vec3 n, p;
      varying float ao;
      void main(){
        p=position; n=normalMatrix*normal; ao=shade;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader: `
      varying vec3 n, p;
      varying float ao;
      uniform vec3 tint;
      uniform float pile;
      uniform sampler2D grain;
      void main(){
        vec3 N=normalize(n);
        vec3 w=abs(normalize(cross(dFdx(p),dFdy(p))));
        w=w*w; w/=max(.001,length(w));
        vec3 f=p*.78;
        vec3 fiber=vec3(texture2D(grain,f.yz).r,texture2D(grain,f.xz).g,texture2D(grain,f.xy).b);
        float fuzz=(dot(fiber-.5,w)*.225+(texture2D(grain,p.xy*.27+p.z*.14+fiber.rg*.016).g-.5)*.078)*pile;
        float key=dot(N,normalize(vec3(-.48,.79,.58)));
        float edge=pow(1.-max(0.,N.z),2.3);
        float rim=pow(clamp(dot(N,normalize(vec3(.72,.6,-.34))),0.,1.),3.);
        vec3 c=tint*mix(vec3(.38,.50,.61),vec3(1.04,1.02,.99),smoothstep(-.81,.92,key));
        c+=vec3(.11,.08,.045)*pow(max(0.,key),4.)+vec3(.12,.08,.04)*max(0.,-N.y);
        c=mix(c,vec3(.91,1.,.90),(.08+.32*pile)*edge+.38*rim);
        c*=mix(vec3(.48,.55,.60),vec3(1.),ao);
        gl_FragColor=vec4(c*(1.+fuzz),1.);
      }`,
  });
}

function mesh(parent, geometry, material, x, y, z) {
  return attach(parent, new T.Mesh(geometry, material), x, y, z);
}

// 以软椭球近似相邻部件投下的接触阴影。
function occlude(geometry, shadows) {
  const pos = geometry.attributes.position;
  const shades = new Float32Array(pos.count).fill(1);
  for (const [x, y, z, w, h, d, strength] of shadows) {
    for (let i = 0; i < pos.count; i++) {
      const r2 = ((pos.getX(i)-x)/w)**2 + ((pos.getY(i)-y)/h)**2 + ((pos.getZ(i)-z)/d)**2;
      shades[i] *= 1 - strength * Math.exp(-r2);
    }
  }
  geometry.setAttribute('shade', new T.Float32BufferAttribute(shades, 1));
  return geometry;
}

function badge(heart) {
  const s = new T.Shape();
  if (heart) {
    s.moveTo(0, -.83);
    s.bezierCurveTo(-.22, -.65, -1.28, .12, -.73, .69);
    s.bezierCurveTo(-.47, .96, -.13, .74, 0, .52);
    s.bezierCurveTo(.13, .74, .47, .96, .73, .69);
    s.bezierCurveTo(1.28, .12, .22, -.65, 0, -.83);
  } else {
    const points = Array.from({ length: 10 }, (_, i) => {
      const r = i % 2 ? .52 : 1;
      return [sin(i*PI/5)*r, cos(i*PI/5)*r];
    });
    s.moveTo(points[9][0]/2, (points[9][1]+1)/2);
    points.forEach(([x, y], i) => {
      const [a,b] = points[(i+1)%10];
      s.quadraticCurveTo(x, y, (a+x)/2, (b+y)/2);
    });
  }
  const geometry = new T.ExtrudeGeometry(s, { depth: .12, bevelSize: .09, bevelThickness: .09, bevelSegments: 3, curveSegments: 5 });
  geometry.center();
  return occlude(geometry, []);
}

export function makeDino(scene) {
  const map = fleece();
  const materials = new Map();
  function paint(color, pile = 1) {
    const key = color + ':' + pile;
    if (!materials.has(key)) materials.set(key, pile < 0 ? new T.MeshBasicMaterial({ color }) : fabric(map, color, pile));
    return materials.get(key);
  }
  function puff(parent, color, x, y, z, w, h, d, { taper = 0, shadows = [], pile = 1 } = {}) {
    const segments = w > .6 ? 56 : w > .19 ? 28 : 16;
    const geo = new T.SphereGeometry(1, segments, segments * .7);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const v = pos.getY(i), k = 1 - taper * v;
      pos.setXYZ(i, w * k * pos.getX(i), h * v, d * k * pos.getZ(i));
    }
    geo.computeVertexNormals();
    return mesh(parent, occlude(geo, shadows), paint(color, pile), x, y, z);
  }
  function stitch(parent, color, pts, radius) {
    const curve = new T.CatmullRomCurve3(pts.map(p => new T.Vector3(...p)));
    return mesh(parent, new T.TubeGeometry(curve, 20, radius, 8), paint(color, -1), 0, 0, 0);
  }
  const root = group(scene), torso = group(root, 0, 1.13, 0);
  const head = group(torso, 0, 1.61, .1);
  const tail = group(torso, .12, -.33, -.51);
  const sides = [-1, 1];
  const shoulders = sides.map(i => [i*.69,.18,.59,.35,.58,.35,.98]);
  puff(torso, jade, 0,0,0, .89,1.06,.78, { taper: .17, shadows: [[0,.89,0,1.4,.52,1.3,1], ...shoulders, [0,-.9,.23,1,.31,1,.84]] });
  puff(torso, cream, 0,-.08,.40, .69,.85,.49, { taper: .15, pile:.62, shadows: [[0,.91,.1,1.2,.43,.9,.99], ...shoulders, [0,-.83,.3,1,.32,.9,.78]] });
  for (let i=0;i<3;i++) puff(torso, lime, 0,.64-i*.34,-.53-i*.13, .13,.28,.28,{taper:.28}).rotation.x = -.88;

  // 尾巴从背后绕出来，尾尖和小背鳍共享一条弯曲的中轴。
  const tailLine = new T.CatmullRomCurve3([[0,0,0],[.54,-.34,-.48],[1.14,-.41,-.81],[1.57,-.18,-.85],[1.76,.23,-.72]].map(v => new T.Vector3(...v)));
  const tube = new T.TubeGeometry(tailLine, 36, 1, 20);
  const verts = tube.attributes.position;
  for (let i=0;i<verts.count;i++) {
    const t = Math.floor(i/21)/36;
    const p = tailLine.getPointAt(t), r = .53 * Math.sqrt(1-t);
    const q = new T.Vector3().fromBufferAttribute(verts,i).sub(p).multiplyScalar(r).add(p);
    verts.setXYZ(i,q.x,q.y,q.z);
  }
  tube.computeVertexNormals();
  mesh(tail,occlude(tube, [[.2,-.4,-.2,.92,.75,.8,.95]]),paint(jade),0,0,0);
  for (let i=0;i<5;i++) {
    const t = .28+i*.137, p = tailLine.getPointAt(t), r = .51*Math.sqrt(1-t);
    puff(tail,lime,p.x-.04,p.y+r*.88,p.z,.55*r,.69*r,.39*r,{taper:.36}).rotation.z = .35*t;
  }

  const faceShadows = sides.flatMap(i => [[i*.67,.237,.896,.25,.30,.25,.85],[i*.84,-.29,.72,.36,.29,.36,.34]]);
  puff(head,mint,0,0,0,1.32,1.08,1.09,{taper:.07,shadows:[...faceShadows,[0,-.52,.92,1.13,.62,.7,.99],[0,1.09,-.1,.29,.17,.84,.7]]});
  for (const [y,z,r,a] of [[1.10,.03,.27,.12],[1.01,-.47,.275,-.35],[.70,-.9,.26,-.88],[.27,-1.07,.23,-1.36],[-.16,-1.07,.20,-1.68],[-.54,-.94,.17,-2.06]]) {
    puff(head,lime,0,y,z,r*.7,r*1.22,r,{taper:.32}).rotation.x=a;
  }
  const snout = group(head,0,-.39,.851);
  puff(snout,0x98eac7,0,0,0,.989,.535,.651,{shadows:sides.map(i=>[i*.329,.14,.59,.115,.113,.1,.96])});
  const lip = (x,y) => .651 * sqrt(max(0,1-(x/.989)**2-(y/.535)**2));
  const smile = Array.from({length:17},(_,i)=>{
    const x = (i-8)*.054, y = -.214+.108*(x/.432)**2;
    return [x,y,lip(x,y)+.009];
  });
  stitch(snout,ink,smile,.022);
  const mouth = group(snout,0,-.214,.606);
  mouth.rotation.x = .44;
  puff(mouth,0x4a2332,0,0,0,.26,.148,.049,{pile:-1});
  puff(mouth,0xff8994,0,-.065,.029,.175,.068,.023,{pile:-1});

  const limbs = sides.map(i => {
    const arm = group(torso,i*.682,.425,.31);
    puff(arm,mint,0,-.336,0,.262,.535,.272,{taper:.12,shadows:[[0,.53,.04,.45,.3,.5,.86]]});
    const foot = group(root,i*.51,.36,.09);
    puff(foot,jade,0,.15,0,.429,.50,.532,{shadows:[[0,.56,0,.45,.35,.52,1]]});
    puff(foot,mint,0,-.034,.24,.469,.344,.592,{shadows:[[0,-.31,0,.49,.16,.75,.85]]});
    for (const j of [-1,0,1]) puff(foot,cream,j*.178,-.079,.79-.051*j*j,.083,.081,.09);

    const eye = group(head,i*.669,.232,.898);
    eye.rotation.y = i*.414;
    const bead = group(eye);
    puff(bead,ink,0,0,0,.183,.217,.118,{pile:-1});
    puff(bead,0x684b47,0,-.067,.044,.151,.134,.074,{pile:-1});
    puff(bead,0x211d29,0,.029,.039,.166,.17,.093,{pile:-1});
    puff(bead,0xfffef4,-.047,.081,.118,.058,.061,.022,{pile:-1});
    puff(bead,0xfffdf0,.061,-.059,.12,.024,.024,.013,{pile:-1});
    const closed = stitch(eye,ink,[[-.135,-.01,.063],[0,.063,.097],[.135,-.01,.063]],.026);
    const brow = puff(head,0x287965,i*.639,.56,.742,.113,.039,.054,{pile:.4});
    brow.rotation.set(0,i*.48,-i*.24);
    const blush = puff(head,0xff9c96,i*.975,-.161,.738,.2,.1,.052,{pile:.65});
    blush.rotation.y = i*.69;
    puff(snout,0x398476,i*.329,.14,lip(.329,.14),.057,.076,.04,{pile:0}).rotation.z=-i*.2;
    puff(snout,cream,i*.356,-.198,lip(.356,-.165),.057,.085,.044,{taper:-.24});
    for(const [x,y,r] of [[.46,.054,.026],[.54,.15,.04],[.603,.039,.027]]) {
      puff(snout,0xd4f4c6,i*x,y,lip(x,y),r,r,.019,{pile:.3});
    }
    return {i,arm,foot,eye,bead,closed,brow};
  });
  const star = badge(false), heart = badge(true);
  const pin = mesh(torso,star,paint(0xffc44f,.35),-.36,.43,.817);
  pin.scale.setScalar(.185);
  pin.rotation.set(-.3,-.25,.32);
  const sparks = Array.from({length:7},(_,i)=>mesh(scene,star,paint(i%2?0xffc052:0xffe385,0),0,0,0));
  const love = paint(0xff7296,.1);
  return {root,torso,head,tail,mouth,limbs,sparks,star,heart,love,map};
}
