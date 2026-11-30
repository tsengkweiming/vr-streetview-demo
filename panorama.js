import * as THREE from './vendor/three.module.js';
import { decodeDepthPng } from './depth-png.js';

export function worldPosition(node, target = new THREE.Vector3()) {
  return target.set(node.enu[0], node.enu[2], -node.enu[1]);
}

function pose(node) {
  const rotation = new THREE.Vector3(...node.rotation);
  const angle = rotation.length();
  const inverse = new THREE.Quaternion();
  if (angle) inverse.setFromAxisAngle(rotation.divideScalar(angle), -angle);
  const sceneBasis = (x, y, z) => {
    const enu = new THREE.Vector3(x, y, z).applyQuaternion(inverse);
    return new THREE.Vector3(enu.x, enu.z, -enu.y);
  };
  return new THREE.Matrix4()
    .makeBasis(sceneBasis(1, 0, 0), sceneBasis(0, 1, 0), sceneBasis(0, 0, 1))
    .setPosition(worldPosition(node));
}

const project = /* glsl */ `
  vec2 projectPano(vec3 direction) {
    float yaw = atan(direction.x, direction.z);
    float pitch = atan(direction.y, length(direction.xz));
    return vec2(fract(yaw / 6.28318530718 + .5), clamp(pitch / 3.14159265359 + .5, 0., 1.));
  }
  vec2 colorUv(vec2 uv) { return vec2(uv.x, 1. - uv.y); }
`;

const geometryVertex = /* glsl */ `
  attribute vec2 aPano;
  attribute vec2 aSecond;
  attribute vec2 aThird;
  uniform sampler2D uDepth;
  uniform float uRatio;
  varying vec2 vColorUv;
  varying vec3 vWorld;
  varying float vValid;

  float sampleDepth(vec2 uv) { return texture2D(uDepth, vec2(fract(uv.x), uv.y)).r; }

  void main() {
    float depth = sampleDepth(aPano);
    float second = sampleDepth(aSecond);
    float third = sampleDepth(aThird);
    float nearest = min(depth, min(second, third));
    float furthest = max(depth, max(second, third));
    vValid = float(nearest > 0. && furthest <= nearest * uRatio);

    float yaw = (aPano.x - .5) * 6.28318530718;
    float pitch = (aPano.y - .5) * 3.14159265359;
    vec3 direction = vec3(cos(pitch) * sin(yaw), sin(pitch), cos(pitch) * cos(yaw));
    vec4 world = modelMatrix * vec4(direction * max(.25, depth), 1.);
    vWorld = world.xyz;
    vColorUv = vec2(aPano.x, 1. - aPano.y);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const geometryFragment = /* glsl */ `
  uniform sampler2D uColor;
  uniform sampler2D uOtherColor;
  uniform sampler2D uOtherDepth;
  uniform mat4 uOtherInverse;
  uniform float uOtherWeight;
  varying vec2 vColorUv;
  varying vec3 vWorld;
  varying float vValid;
  ${project}
  void main() {
    if (vValid < .5) discard;
    if (uOtherWeight > .8) {
      // Fade mesh coverage at the endpoints while keeping shared pixels depth-tested.
      float coverage = smoothstep(0., .2, 1. - uOtherWeight);
      vec2 pixel = floor(gl_FragCoord.xy);
      float threshold = fract(52.9829189 * fract(dot(pixel, vec2(.06711056, .00583715))));
      if (coverage <= threshold) discard;
    }
    vec4 color = texture2D(uColor, vColorUv);
    if (uOtherWeight > 0.) {
      vec3 other = (uOtherInverse * vec4(vWorld, 1.)).xyz;
      vec2 uv = projectPano(other);
      float radial = length(other);
      float depth = texture2D(uOtherDepth, uv).r;
      if (depth > 0. && abs(radial - depth) < max(.25, radial * .05)) {
        color = mix(color, texture2D(uOtherColor, colorUv(uv)), uOtherWeight);
      }
    }
    gl_FragColor = color;
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const geometryCache = new Map();

function grid(width, height) {
  const key = `${width}x${height}`;
  if (geometryCache.has(key)) return geometryCache.get(key);

  const columns = Math.min(width, 256);
  const rows = Math.min(height, 128);
  const length = columns * (rows - 1) * 12;
  const corners = [new Float32Array(length), new Float32Array(length), new Float32Array(length)];
  const horizontal = (x) => (x * (width / columns) + .5) / width;
  const vertical = (y) => (y * ((height - 1) / (rows - 1)) + .5) / height;
  let offset = 0;
  function addTriangle(a, b, c) {
    const vertices = [a, b, c];
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 3; j += 1) corners[j].set(vertices[(i + j) % 3], offset);
      offset += 2;
    }
  }
  for (let y = 0; y < rows - 1; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      const a = [horizontal(x), vertical(y)];
      const b = [horizontal(x + 1), vertical(y)];
      const c = [horizontal(x), vertical(y + 1)];
      const d = [horizontal(x + 1), vertical(y + 1)];
      addTriangle(a, c, b);
      addTriangle(b, c, d);
    }
  }

  const geometry = new THREE.BufferGeometry();
  const count = length / 2;
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  ['aPano', 'aSecond', 'aThird'].forEach((name, index) => {
    geometry.setAttribute(name, new THREE.BufferAttribute(corners[index], 2));
  });
  geometryCache.set(key, geometry);
  return geometry;
}

function localUrl(path, root) {
  if (typeof path !== 'string' || !/^panos\/[A-Za-z0-9_-]+\/(?:image\.jpg|depth\.png)$/.test(path)) {
    throw new Error('全景檔案路徑格式錯誤');
  }
  return new URL(path, root).href;
}

export async function loadFrame(node, root) {
  const imageUrl = localUrl(node.image_path, root);
  const depthUrl = localUrl(node.depth_path, root);
  const response = await fetch(depthUrl);
  if (!response.ok) throw new Error(`無法載入 ${node.id} 的深度圖`);
  const parsed = decodeDepthPng(await response.arrayBuffer(), node.depth_unit_m);
  const color = await new THREE.TextureLoader().loadAsync(imageUrl);
  color.colorSpace = THREE.SRGBColorSpace;
  color.wrapS = THREE.RepeatWrapping;
  color.minFilter = THREE.LinearFilter;

  const depth = new THREE.DataTexture(parsed.depths, parsed.width, parsed.height, THREE.RedFormat, THREE.FloatType);
  depth.needsUpdate = true;
  const framePose = pose(node);
  const inverse = framePose.clone().invert();
  const material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    vertexShader: geometryVertex,
    fragmentShader: geometryFragment,
    uniforms: {
      uDepth: { value: depth },
      uColor: { value: color },
      uRatio: { value: 1.25 },
      uOtherColor: { value: color },
      uOtherDepth: { value: depth },
      uOtherInverse: { value: inverse },
      uOtherWeight: { value: 0 },
    },
  });
  const mesh = new THREE.Mesh(grid(parsed.width, parsed.height), material);
  mesh.matrixAutoUpdate = false;
  mesh.matrix.copy(framePose);
  mesh.frustumCulled = false;
  return { node, color, depth, mesh, inverse, direction: new THREE.Vector3(0, 0, 1).transformDirection(framePose) };
}

export function setBlend(frame, other, weight) {
  const uniforms = frame.mesh.material.uniforms;
  uniforms.uRatio.value = 1.25 + .24 * Math.min(weight, 1 - weight);
  uniforms.uOtherWeight.value = weight;
  uniforms.uOtherColor.value = (other ?? frame).color;
  uniforms.uOtherDepth.value = (other ?? frame).depth;
  uniforms.uOtherInverse.value = (other ?? frame).inverse;
}

export function releaseFrame(frame) {
  frame.mesh.removeFromParent();
  frame.mesh.material.dispose();
  frame.color.dispose();
  frame.depth.dispose();
}

export function panoramaBackdrop() {
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uColor: { value: null },
      uOtherColor: { value: null },
      uInverse: { value: new THREE.Matrix4() },
      uOtherInverse: { value: new THREE.Matrix4() },
      uWeight: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDirection;
      void main() {
        vDirection = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uColor, uOtherColor;
      uniform mat4 uInverse, uOtherInverse;
      uniform float uWeight;
      varying vec3 vDirection;
      ${project}
      void main() {
        vec2 uv = colorUv(projectPano(mat3(uInverse) * vDirection));
        vec4 color = texture2D(uColor, uv);
        if (uWeight > 0.) {
          vec2 otherUv = colorUv(projectPano(mat3(uOtherInverse) * vDirection));
          color = mix(color, texture2D(uOtherColor, otherUv), uWeight);
        }
        gl_FragColor = color;
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(140, 40, 20), material);
  mesh.renderOrder = -1;
  mesh.frustumCulled = false;
  mesh.visible = false;
  return mesh;
}

export function updateBackdrop(mesh, center, active, other, weight) {
  const uniforms = mesh.material.uniforms;
  mesh.position.copy(center);
  mesh.visible = true;
  uniforms.uColor.value = active.color;
  uniforms.uInverse.value = active.inverse;
  uniforms.uOtherColor.value = (other ?? active).color;
  uniforms.uOtherInverse.value = (other ?? active).inverse;
  uniforms.uWeight.value = weight;
}
