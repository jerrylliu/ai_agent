/**
 * rain.ts - 数字雨粒子系统（Matrix rain 变体）
 *
 * 用 GPU shader 完成下落动画（uTime 驱动 mod 回绕），
 * CPU 每帧只更新一个 uniform，不逐粒子写 buffer。
 */

import * as THREE from 'three';

/** 数字雨系统句柄 */
export interface RainSystem {
  /** 挂到场景的 Points 对象 */
  points: THREE.Points;
  /** 设置速度倍率（对话状态联动） */
  setSpeed(speed: number): void;
  /** 释放 GPU 资源 */
  dispose(): void;
}

const RAIN_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uSpeed;
uniform float uWorldH;
uniform float uSize;
attribute float aSpeed;
attribute float aSeed;
varying float vAlpha;
varying vec3 vColor;

void main() {
  // 位置在 [起始y - 时间*速度] 上做 mod 回绕，形成循环下落
  float span = uWorldH + 6.0;
  float y = mod(position.y - uTime * aSpeed * uSpeed, span) - 3.0;
  vec4 mv = modelViewMatrix * vec4(position.x, y, -1.0, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize * (0.8 + aSeed * 1.6);
  // 大部分雨点很暗，少量更亮的"信号"点缀
  vAlpha = 0.04 + 0.18 * aSeed;
  vColor = mix(vec3(0.13, 0.55, 0.95), vec3(0.3, 0.85, 1.0), aSeed);
}
`;

const RAIN_FRAGMENT = /* glsl */ `
varying float vAlpha;
varying vec3 vColor;

void main() {
  vec2 uv = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.1, length(uv)) * vAlpha;
  gl_FragColor = vec4(vColor, a);
}
`;

/**
 * 创建数字雨粒子系统
 * @param count 雨点数量
 * @param spanWidth 水平分布宽度（世界单位，建议远大于实际视口以覆盖宽屏）
 * @param worldHeight 视口世界高度
 * @param pixelRatio 渲染器像素比（用于点大小补偿）
 */
export function createRain(
  count: number,
  spanWidth: number,
  worldHeight: number,
  pixelRatio: number,
): RainSystem {
  const positions = new Float32Array(count * 3);
  const speeds = new Float32Array(count);
  const seeds = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = (Math.random() - 0.5) * spanWidth;
    positions[i * 3 + 1] = Math.random() * (worldHeight + 6.0);
    positions[i * 3 + 2] = 0;
    speeds[i] = 1.2 + Math.random() * 2.4;
    seeds[i] = Math.random();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSpeed', new THREE.BufferAttribute(speeds, 1));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSpeed: { value: 1 },
      uWorldH: { value: worldHeight },
      uSize: { value: 2.2 * pixelRatio },
    },
    vertexShader: RAIN_VERTEX,
    fragmentShader: RAIN_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const points = new THREE.Points(geometry, material);
  // 分布宽度可能超出相机视锥，禁用剔除避免宽屏下整片消失
  points.frustumCulled = false;

  return {
    points,
    setSpeed(speed: number) {
      material.uniforms.uSpeed.value = speed;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
