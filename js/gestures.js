/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { particleSystem } from './particle.js';
import { setStatus, setDebug } from './ui.js';

const WASM_PATH = './assets/vendor/mediapipe/wasm';
const MODEL_PATH = './assets/hand_landmarker.task';

const MODE_LABEL = {
    TREE: '握拳 · 聚成树',
    SCATTER: '张开 · 星云',
    FOCUS: '捏合 · 看照片',
};

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;

/**
 * 数字手势（伸 1 / 2 / 3 指选照片）的防抖状态。
 * 同一个数字要连续保持 NUMBER_HOLD_MS 才触发；触发后在手势
 * 换掉之前不重复触发，避免停在 FOCUS 里反复重选同一张。
 */
const NUMBER_HOLD_MS = 500;
let numberCandidate = 0;   // 正在保持中的数字，0 表示当前不是数字手势
let numberCandidateSince = 0;
let numberFired = 0;       // 已经触发过的数字

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    try {
        const vision = await FilesetResolver.forVisionTasks(WASM_PATH);
        const makeOptions = (delegate) => ({
            baseOptions: { modelAssetPath: MODEL_PATH, delegate },
            runningMode: 'VIDEO',
            numHands: 1,
        });
        try {
            handLandmarker = await HandLandmarker.createFromOptions(vision, makeOptions('GPU'));
        } catch (gpuErr) {
            console.warn('[tree] GPU 模式加载失败，改用 CPU 模式重试', gpuErr);
            handLandmarker = await HandLandmarker.createFromOptions(vision, makeOptions('CPU'));
        }
        setStatus('模型就绪，正在开启摄像头…');
    } catch (err) {
        console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
        disableWebcamUI('手势模型加载失败 · 鼠标仍可操作');
        return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        disableWebcamUI('此浏览器不支持摄像头 · 鼠标仍可操作');
        return false;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        });
        video.srcObject = stream;
        video.addEventListener('loadeddata', predictWebcam, { once: true });
        const wrapper = document.getElementById('webcam-wrapper');
        if (wrapper) wrapper.style.display = '';
        setStatus('摄像头已开启，伸手试试');
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI('摄像头不可用 · 鼠标仍可操作');
        return false;
    }
}

function disableWebcamUI(message) {
    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    setStatus(message);
}

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    try {
        processGestures(handLandmarker.detectForVideo(video, performance.now()));
    } catch (err) {
        // 偶发一帧失败无所谓，下一帧再来；连续失败才值得提醒
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        numberCandidate = 0;
        numberFired = 0;
        setStatus('未检测到手');
        setDebug('—');
        return;
    }

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9];   // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
    // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    /**
     * 数字手势计数：食指 / 中指 / 无名指，指尖（画面里）高于对应 PIP 关节
     * 算伸展（图像坐标 y 向下，所以 tip.y < pip.y）。拇指不计入 —— 它在
     * 很多手型里都会翘着，算进去数字就永远对不上。小指必须收起：
     * 四指全伸是张掌（=4），不许落进数字判定。
     */
    const fingerPairs = [[8, 6], [12, 10], [16, 14]]; // [tip, pip] × 食指/中指/无名指
    const fingerCount = fingerPairs.filter(([tip, pip]) => lm[tip].y < lm[pip].y).length;
    const pinkyExtended = lm[20].y < lm[18].y;

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}` +
        ` · fingers ${fingerCount}${pinkyExtended ? '+pinky' : ''}`
    );

    const g = CONFIG.gestures;

    /**
     * 数字手势优先于握拳 / 捏合 / 张掌判定：伸 2 指时两根收起的手指会把
     * extensionRatio 拉到握拳区间，先判握拳就永远轮不到数字。
     * 命中后本帧直接返回，保持期间也不让下面的判定改模式。
     */
    const isNumberPose = !pinkyExtended && fingerCount >= 1 && fingerCount <= 3;
    if (isNumberPose) {
        if (numberCandidate !== fingerCount) {
            numberCandidate = fingerCount;
            numberCandidateSince = performance.now();
        }
        if (numberFired !== fingerCount && performance.now() - numberCandidateSince >= NUMBER_HOLD_MS) {
            // 和捏合放大走同一条路（mode=FOCUS + focusTarget），只是目标按序号指定：
            // particleSystem 里照片的顺序就是 manifest 的顺序（见 photos.js 的顺序加载）
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            const target = photos[fingerCount - 1];
            if (target) {
                STATE.mode = 'FOCUS';
                STATE.focusTarget = target.mesh;
                numberFired = fingerCount;
            }
        }
        setStatus(numberFired === fingerCount ? `第 ${fingerCount} 张照片` : `保持手势 · 选中第 ${fingerCount} 张`);
        return;
    }
    numberCandidate = 0;
    numberFired = 0;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (pinchRatio < g.pinchRatio) {
        if (STATE.mode !== 'FOCUS') {
            STATE.mode = 'FOCUS';
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            STATE.focusTarget = photos.length
                ? photos[Math.floor(Math.random() * photos.length)].mesh
                : null;
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
