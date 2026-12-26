// 单个全屏三角形。直接从环的截面求反光，不需要网格、环境贴图或逐步光线追踪。
const vertex = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0., 1.);
}`;

const fragment = `#version 300 es
precision highp float;
uniform float size;
uniform float time;
uniform bool daylight;
uniform vec2 tap; // 落点角度、波龄（秒）
out vec4 pixel;

// 模拟棚灯映在曲面上的长条高光，三色采样错位形成棱镜色散。
vec3 strip(vec3 x, float width, float blur) {
  return 1. - smoothstep(vec3(width), vec3(width + blur), abs(x));
}

void main() {
  vec2 p = gl_FragCoord.xy * (2. / size) - 1.;
  float r = length(p);
  if (r < .34 || r > .98) { pixel = vec4(0.); return; }
  float a = atan(p.y, p.x);
  float t = time * .44;
  float flow = sin(3.*a + 2.*t + .6*sin(2.*a - t));
  float swell = sin(2.*a - t) + .5*cos(5.*a + 3.*t);

  // 两道波峰沿环面相向绕行，碰头后消散。
  float pulse = 0.;
  if (tap.y < 1.3) {
    float d = acos(clamp(cos(a - tap.x), -1., 1.)) - 3.8*tap.y;
    pulse = exp(-4.*d*d) * cos(7.*d) * (1. - smoothstep(.05, 1.3, tap.y));
  }
  float radius = .644 + .014*flow + .01*swell + .052*pulse;
  float tube = (daylight ? .142 : .167) + .014*swell - .009*flow + .021*pulse;
  float u = (r - radius) / tube;
  float edge = abs(u);
  float aa = 1. / (size*tube);
  float alpha = 1. - smoothstep(1.-aa, 1.+aa, edge);
  if (alpha == 0.) { pixel = vec4(0.); return; }

  float z = sqrt(max(0., 1.-u*u));
  float twist = sin(2.*a + t + .8*flow);
  float wave = .29*twist + .18*flow + .1*sin(5.*a - 2.*t + 2.*u) + .3*pulse;
  float face = u + z*wave;
  float light = .5 + .5*cos(a - 2.3);
  float sky = .5 + .5*sin(3.*a + t + 1.9*u);
  vec3 ice = mix(vec3(.04,.79,1.), vec3(.59,.19,1.), sky);
  vec3 dispersion = vec3(-.85,-.21,1.) * (.017 + .032*edge) * (.55 + .7*twist);
  vec3 f = face + dispersion;
  float panel = sin(3.*a + .7*flow + u*.75);
  vec3 back = u - z*(.53*sin(2.*a-2.*t+.9*u) + .23*flow) - 1.65*dispersion;

  // 浅色环境让底色透过环心，浓色只留在侧壁和背面的折射带。
  if (daylight) {
    vec3 tint = mix(vec3(.08,.69,.96), vec3(.53,.35,.94), sky);
    vec3 glass = mix(vec3(.89,.96,1.), tint, .13 + .63*edge*edge);
    glass = mix(glass, vec3(1.,.69,.78), .65*smoothstep(.1,.95,panel)*z);
    glass -= vec3(.42,.35,.17) * strip(f+.57,.03,.36) * (.32+.68*light);
    glass -= vec3(.46,.35,.15) * strip(f-.64,.035,.32) * (1.-.68*light);
    glass = mix(glass, tint, strip(back+.08,.018,.33)*(.22+.53*sky));
    glass -= vec3(.22,.25,.13) * strip(back-.53,.017,.16)*(.5-.5*twist);
    glass += strip(back+.13,.008,.095)*vec3(.3,.24,.13);
    glass += strip(back-.69,.016,.15)*vec3(.42,.28,.18)*(.3+.7*sky);
    glass += strip(f-.32,.07,.26)*(.12+.52*light)*smoothstep(-.85,.45,panel);
    glass += strip(f+.38,.025,.13)*(.48-.32*light);
    glass += strip(vec3(edge-.86)+dispersion*.46,.014,.067)*(.36+.26*twist);
    glass += strip(f-.08,.1,.6)*strip(vec3(panel+.54),.018,.19)*vec3(.34,.18,.07);
    glass += vec3(.18,.34,.45)*max(pulse,0.)*z;
    alpha *= .72 + .26*edge*edge;
    pixel = vec4(clamp(glass,0.,1.) * alpha, alpha);
    return;
  }

  vec3 color = mix(vec3(.014,.025,.065), vec3(.10,.17,.31), sky);
  color += vec3(.49,.69,1.) * strip(f-.36, .14, .28) * (.1 + .6*light);
  color += strip(f-.45, .14, .032) * (.08 + .86*light) * smoothstep(-.8,.4,panel);
  color += strip(f-.62, .012, .042) * (.35 + .76*light);
  color += vec3(.62,.79,1.) * strip(f+.42, .12, .17) * (.8 - .7*light);
  color += strip(f+.58, .024, .038) * (.24 + .82*sky);

  // 透过正面看到的背面折射，和表面反光按不同速度流动。
  color += ice * strip(back+.16, .018, .25) * (.12+.47*sky);
  color += strip(back+.17, .011, .048) * (.1 + .84*pow(sky, 3.));
  color += strip(back-.76, .056, .04) * vec3(.92,.74,1.) * (.28+.62*light);
  color += strip(back+.79, .026, .062) * .76;
  vec3 window = sin(3.*a + wave + .64*u + .3*flow + 2.6*dispersion);
  color += strip(window-.23, .16, .08) * strip(f, .19, .41) * (.09+.88*sky);
  color += strip(window-.46, .01, .062) * (.1+.68*light) * z*z;
  color += strip(window+.63, .016, .09) * strip(back+.61, .18, .29) * vec3(1.,.79,.45);
  color += strip(vec3(edge-.923) + dispersion*.55, .014, .03) * (.52+.39*twist);
  color += vec3(.68,.9,1.) * smoothstep(.958,1.,edge);
  color += vec3(.45,.75,1.) * max(pulse, 0.);
  pixel = vec4(min(color, 1.) * alpha, alpha);
}`;

export function createLiquidRing(canvas: HTMLCanvasElement, daylight: boolean) {
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    depth: false,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return null;
  const program = gl.createProgram();
  if (!program) return null;
  for (const source of [vertex, fragment]) {
    const shader = gl.createShader(source === vertex ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER);
    if (shader) {
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("液态圆环着色器不可用", gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.uniform1f(gl.getUniformLocation(program, "size"), canvas.width);
  gl.uniform1i(gl.getUniformLocation(program, "daylight"), Number(daylight));
  const time = gl.getUniformLocation(program, "time");
  const tap = gl.getUniformLocation(program, "tap");
  return {
    draw(seconds: number, angle: number, age: number) {
      gl.uniform1f(time, seconds);
      gl.uniform2f(tap, angle, age);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose() {
      gl.useProgram(null);
      gl.deleteProgram(program);
    },
  };
}
