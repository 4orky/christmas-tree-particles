/**
 * 闪烁星光层（v2 粒子加强版新增）。
 *
 * 一个 THREE.Points + 自定义 ShaderMaterial：单次 draw call、逐点独立的
 * 闪烁相位和大小，几乎不占 JS 每帧开销，所以数量可以给到近万。
 * 位置在「树形」和「散开星云」两套坐标之间按全局混合系数插值，
 * 与装饰物 / 金尘的聚散节奏保持一致。
 *
 * 挂在 mainGroup 上，跟着整棵树一起旋转；自身再叠一个极慢的反向
 * 自转，让星光和树身之间有相对流动感。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, clock } from './scene.js';
import { createSnowflakeTexture, damp } from './utils.js';

let points = null;
let material = null;
let treePos = null;
let scatterPos = null;
let blend = 0; // 0 = 树形，1 = 散开

const VERT = /* glsl */`
    attribute vec3 aColor;
    attribute float aPhase;
    attribute float aScale;
    uniform float uTime;
    uniform float uSize;
    varying vec3 vColor;
    varying float vTwinkle;
    void main() {
        vColor = aColor;
        float tw = 0.55 + 0.45 * sin(uTime * (1.2 + aPhase * 2.4) + aPhase * 43.7);
        vTwinkle = tw;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = uSize * aScale * (0.6 + 0.4 * tw) * (160.0 / -mv.z);
        gl_Position = projectionMatrix * mv;
    }
`;

const FRAG = /* glsl */`
    uniform sampler2D uMap;
    varying vec3 vColor;
    varying float vTwinkle;
    void main() {
        vec4 tex = texture2D(uMap, gl_PointCoord);
        gl_FragColor = vec4(vColor * vTwinkle, tex.a * vTwinkle);
    }
`;

/** 星光配色：香槟金为主，少量红 / 绿点缀。亮度可超过 1，喂给 Bloom 出光晕。 */
function pickColor(out, i) {
    const r = Math.random();
    let c;
    if (r < 0.62) c = [1.0, 0.84, 0.35];        // 香槟金
    else if (r < 0.86) c = [1.0, 0.95, 0.78];   // 暖白
    else if (r < 0.93) c = [0.95, 0.30, 0.22];  // 红
    else c = [0.40, 0.95, 0.55];                // 绿
    const brightness = 1.1 + Math.random() * 1.1;
    out[i * 3] = c[0] * brightness;
    out[i * 3 + 1] = c[1] * brightness;
    out[i * 3 + 2] = c[2] * brightness;
}

export function createSparkles() {
    const count = CONFIG.particles.sparkleCount;
    if (!count) return;

    treePos = new Float32Array(count * 3);
    scatterPos = new Float32Array(count * 3);
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const phases = new Float32Array(count);
    const scales = new Float32Array(count);

    const h = CONFIG.particles.treeHeight;

    for (let i = 0; i < count; i++) {
        // 树形：和装饰物同一套圆锥螺旋，但半径往里收一档，星光填满树体内部
        const t = Math.pow(Math.random(), 0.8);
        const y = t * h - h / 2;
        const rMax = Math.max(CONFIG.particles.treeRadius * (1.0 - t), 0.5);
        const angle = t * 50 * Math.PI + Math.random() * Math.PI * 2;
        const r = rMax * (0.3 + Math.random() * 0.78);
        treePos[i * 3] = Math.cos(angle) * r;
        treePos[i * 3 + 1] = y;
        treePos[i * 3 + 2] = Math.sin(angle) * r;

        // 散开：球壳星云，半径比金尘更宽一圈，散开时整片空间都是星点
        const sr = 10 + Math.random() * 26;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        scatterPos[i * 3] = sr * Math.sin(phi) * Math.cos(theta);
        scatterPos[i * 3 + 1] = sr * Math.sin(phi) * Math.sin(theta);
        scatterPos[i * 3 + 2] = sr * Math.cos(phi);

        positions[i * 3] = treePos[i * 3];
        positions[i * 3 + 1] = treePos[i * 3 + 1];
        positions[i * 3 + 2] = treePos[i * 3 + 2];

        pickColor(colors, i);
        phases[i] = Math.random();
        scales[i] = 0.4 + Math.random() * 0.9;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geometry.setAttribute('aScale', new THREE.BufferAttribute(scales, 1));

    material = new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uSize: { value: 1.6 },
            uMap: { value: createSnowflakeTexture() },
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
    });

    points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    mainGroup.add(points);
}

export function updateSparkles(dt, mode) {
    if (!points) return;

    material.uniforms.uTime.value = clock.elapsedTime;

    // FOCUS 时其余粒子都散开，星光跟着散开，和 particle.js 的规则一致
    const target = mode === 'TREE' ? 0 : 1;
    const prev = blend;
    blend += (target - blend) * damp(2.0, dt);

    if (Math.abs(blend - prev) > 0.00005 || (blend > 0 && blend < 1)) {
        const pos = points.geometry.attributes.position.array;
        const b = blend;
        for (let i = 0; i < pos.length; i++) {
            pos[i] = treePos[i] + (scatterPos[i] - treePos[i]) * b;
        }
        points.geometry.attributes.position.needsUpdate = true;
    }

    // 极慢的独立自转，让星光相对树身缓缓流动
    points.rotation.y -= 0.02 * dt;
}
