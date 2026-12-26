import * as T from './three.js';

// 同一组纤维固定在局部网格上，转身时不会重新采样或闪动。
function random(seed) {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}

export function cloth() {
  const rand = random(631);
  const data = new Uint8Array(128 * 128 * 4);
  for (let i = 0; i < data.length; i++) data[i] = rand() * 256;
  const grain = new T.DataTexture(data, 128, 128);
  grain.wrapS = grain.wrapT = T.RepeatWrapping;
  grain.generateMipmaps = true;
  grain.minFilter = T.LinearMipmapLinearFilter;
  grain.magFilter = T.LinearFilter;
  grain.needsUpdate = true;
  const material = new T.ShaderMaterial({
    side: T.DoubleSide,
    uniforms: { grain: { value: grain } },
    vertexShader: `
      attribute vec4 thread;
      varying vec3 lightColor, local, weights;
      varying float pile;
      void main() {
        vec3 n = normalize(normalMatrix * normal);
        local = position;
        weights = normal * normal;
        pile = thread.w;
        float k = dot(n, normalize(vec3(-.56,.84,.65)));
        float rim = pow(max(0.,1.-abs(n.z)), 2.6);
        float edge = pow(max(0.,dot(n,normalize(vec3(.80,.58,-.22)))), 4.);
        vec3 diffuse = mix(vec3(.30,.39,.51), vec3(1.05,1.02,.98), smoothstep(-.69,.96,k));
        vec3 color = thread.rgb * diffuse;
        color += max(0.,-n.y)*vec3(.105,.058,.025);
        color += vec3(.125,.09,.045)*pow(max(0.,k), 4.);
        color += (.15*rim+.18*edge)*vec3(.88,1.,.98)*pile;
        lightColor = mix(thread.rgb,color,min(1.,pile*3.));
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
      }`,
    fragmentShader: `
      varying vec3 lightColor, local, weights;
      varying float pile;
      uniform sampler2D grain;
      void main() {
        vec3 p=local*.12;
        vec3 fiber=vec3(texture2D(grain,p.yz).r,texture2D(grain,p.xz).g,texture2D(grain,p.xy).b)-.5;
        float knots=texture2D(grain,p.xy*.41+p.z*.24+fiber.xy*.011).g-.5;
        float fluff=dot(fiber,weights)*.26 + knots*.135;
        gl_FragColor=vec4(lightColor*(1.+fluff*pile),1.);
      }`,
  });
  return { material, grain };
}

const key = (x,y,z) => x + 256*y + 65536*z;
const dirs = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];

// 每个关节只保留体素的外表面。共享半格顶点，软化棱边但保留台阶轮廓。
export function voxels(parent, material, tint, at, scale, cells, pile = 1, shadows = []) {
  const solid = new Set(cells.map(p => key(...p)));
  const points = [], faces = [], ids = new Map();
  function vertex(x,y,z) {
    const hash = key(x,y,z);
    let id = ids.get(hash);
    if (id === undefined) {
      id = points.length;
      ids.set(hash, id);
      points.push({ p: new T.Vector3(x/2,y/2,z/2), average: new T.Vector3(), outward: new T.Vector3(), count: 0 });
    }
    return id;
  }
  for (const cell of cells) {
    for (const dir of dirs) {
      if (solid.has(key(...cell) + key(...dir))) continue;
      const a = dir.findIndex(v => v !== 0);
      const b = (a+1)%3, c = (a+2)%3;
      const p = cell.map((v,i) => v*2 + dir[i]);
      const grid = [];
      for (let i=-1; i<=1; i++) for (let j=-1; j<=1; j++) {
        p[b] = cell[b]*2 + i * dir[a];
        p[c] = cell[c]*2 + j;
        grid.push(vertex(...p));
      }
      for (const i of [0,1,3,4]) {
        const face = [grid[i],grid[i+3],grid[i+4],grid[i+1]];
        const center = new T.Vector3();
        for (const id of face) center.add(points[id].p);
        center.multiplyScalar(.25);
        for (const id of face) {
          points[id].average.add(center);
          const normal = points[id].outward;
          normal.setComponent(a, normal.getComponent(a) + dir[a]);
          points[id].count++;
        }
        faces.push(face[0],face[1],face[2],face[0],face[2],face[3]);
      }
    }
  }
  const positions = [], colors = [];
  const [sx,sy,sz] = scale;
  const rgb = [tint >> 16, (tint >> 8) & 255, tint & 255].map(v=>v/255);
  function put(x,y,z,brightness) {
    positions.push(x,y,z);
    colors.push(rgb[0]*brightness, rgb[1]*brightness, rgb[2]*brightness, pile);
  }
  for (const point of points) {
    const { p, average, count } = point;
    // 凹角内侧接收的光较少，给台阶根部烘焙一圈柔和阴影。
    average.multiplyScalar(1/count).sub(p);
    const recess = Math.max(0, average.dot(point.outward.normalize()));
    p.addScaledVector(average,.94);
    const x=p.x*sx, y=p.y*sy, z=p.z*sz;
    p.set(x,y,z);
    let shade = 1 - recess * pile * 1.14;
    for (const [cx,cy,cz,w,h,d,strength] of shadows) {
      const r = ((x-cx)/w)**2 + ((y-cy)/h)**2 + ((z-cz)/d)**2;
      shade *= 1 - strength * Math.exp(-r);
    }
    point.shade = shade;
    put(x,y,z,shade);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  geometry.setIndex(faces);
  geometry.computeVertexNormals();
  if (pile > .45) {
    // 一根短绒只占一个三角形；根部压暗，绒尖沿表面法线伸出。
    const rand = random(345 + cells.length);
    const normals = Array.from(geometry.attributes.normal.array);
    const count = faces.length;
    const n = new T.Vector3(), tangent = new T.Vector3(), side = new T.Vector3();
    const edge = new T.Vector3(), across = new T.Vector3(), root = new T.Vector3();
    for (let f=0; f<count; f+=3) {
      const a=faces[f], b=faces[f+1], c=faces[f+2], origin=points[a].p;
      edge.subVectors(points[b].p,origin);
      across.subVectors(points[c].p,origin);
      const area = n.crossVectors(edge,across).length()*.5;
      const tufts = Math.floor(area * 14 * pile + rand());
      for (let i=0; i<tufts; i++) {
        const t=Math.sqrt(rand()), u=rand()*t, v=t-u;
        root.copy(origin).addScaledVector(edge,u).addScaledVector(across,v);
        for (let j=0; j<3; j++) n.setComponent(j,normals[a*3+j]*(1-t)+normals[b*3+j]*u+normals[c*3+j]*v);
        n.normalize();
        tangent.set(rand()-.5,rand()-.67,rand()-.5).normalize();
        side.crossVectors(tangent,n).normalize().multiplyScalar(.059*pile);
        const shade=(points[a].shade+points[b].shade+points[c].shade)/3;
        const k=positions.length/3;
        faces.push(k,k+1,k+2);
        const tip = .125+rand()*.205;
        root.addScaledVector(n,-.025);
        put(root.x-side.x,root.y-side.y,root.z-side.z,shade*.86);
        put(root.x+side.x,root.y+side.y,root.z+side.z,shade*.90);
        root.addScaledVector(n,tip*pile).addScaledVector(tangent,.16*pile);
        put(root.x,root.y,root.z,shade*(1.10+rand()*.24));
        for(let j=0;j<3;j++) normals.push(n.x,n.y,n.z);
      }
    }
    geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
    geometry.setAttribute('normal',new T.Float32BufferAttribute(normals,3));
    geometry.setIndex(faces);
  }
  geometry.setAttribute('thread',new T.Float32BufferAttribute(colors,4));
  const piece = new T.Mesh(geometry,material);
  piece.position.set(...at);
  parent.add(piece);
  return piece;
}
