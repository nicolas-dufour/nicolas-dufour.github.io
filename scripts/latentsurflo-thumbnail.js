(function () {
    const canvas = document.getElementById('latentsurflo-thumbnail');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = canvas.width;
    const H = canvas.height;

    // Miniature of the LatentSurflo hero (anttwo.github.io/latentsurflo) on
    // the paper's Shrek scene. The input photo comes first; points then flow
    // in from Gaussian noise along straight paths and land on the scene,
    // aligned with the photo. The camera turns to show parts the photo does
    // not, a depth scan turns the points into the generated mesh (coloured
    // like the paper's mesh renders) and back, and the scene returns to noise
    // and to the photo. Points and mesh are drawn with WebGL in an offscreen
    // canvas; the photo and the label are composited on top in 2D.
    //
    // scene.bin: the page's Shrek cloud (media/paper/clouds/shrek_full),
    // points sampled in the view, most of them on Shrek and Donkey:
    // u32 count, f32 centre[3], f32 scale, f32 pivot[3], i16 xyz, i8 normal.
    // mesh.bin: the page's Shrek mesh (media/paper/meshes/shrek_clean),
    // aligned to the cloud, cropped to the view and decimated:
    // u32 nv, u32 nf, f32 centre[3], f32 scale, i16 xyz, u16 indices.
    // Units are the cloud's (median scene depth 1); Shrek stands at ~0.4.
    const SCENE_SRC = '/assets/publications/latentsurflo/scene.bin';
    const MESH_SRC = '/assets/publications/latentsurflo/mesh.bin';
    const PHOTO_SRC = '/assets/publications/latentsurflo/input.webp';

    // The photo's camera (OpenGL: looks down -z, y up), cropped to a square.
    const F = 657.23, CX = 165, CY = 180;
    const LIGHT = [-0.6195, 0.5795, 0.5296];

    // Points: the page's teal riso inks (dark: teal on black stock; light:
    // teal on paper). The mesh keeps the paper's own colours in both themes.
    const PALETTES = {
        dark: {
            bg: [12, 14, 15], tealLo: [11, 43, 40], tealHi: [127, 240, 230], scan: [230, 255, 250],
            chip: 'rgba(12,14,15,0.78)', text: '#5ee0d6',
        },
        light: {
            bg: [247, 249, 248], tealLo: [20, 62, 58], tealHi: [112, 186, 178], scan: [29, 39, 38],
            chip: 'rgba(247,249,248,0.82)', text: '#2e6f6a',
        },
    };
    let P;
    function isDark() { return document.body.classList.contains('dark-theme'); }
    function refreshPalette() { P = isDark() ? PALETTES.dark : PALETTES.light; }
    const MONO = '"Spline Sans Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

    // The paper's mesh renders, fitted on its Shrek render (least squares):
    // colour from the view-space normal n and the depth t, pink up close and
    // pale mint far away. Rows: 1, nx, ny, nz, nx*t, ny*t, nz*t, t, t^2,
    // nx*ny, ny^2, nx^2.
    const MESH_COEF = [
        0.7695, 0.6756, 0.7110,
        0.1779, 0.0808, 0.0253,
        0.0830, 0.3527, 0.0902,
        0.1191, -0.2419, 0.1332,
        -0.0495, -0.0372, -0.0222,
        -0.0413, -0.0948, -0.0218,
        -0.0389, -0.0929, -0.0706,
        -0.0311, 0.3896, 0.0613,
        0.0272, -0.0407, 0.0128,
        0.0398, -0.0069, -0.0101,
        -0.0246, -0.4264, -0.1053,
        -0.0939, -0.3084, -0.0679,
    ];

    // Timeline (seconds within one loop)
    const CYCLE = 12.0;
    const PHOTO_OUT0 = 0.9, PHOTO_OUT1 = 2.3;   // photo fades as the points land
    const FLOW0 = 0.5, FLOW_SPAN = 1.5, FLOW_JITTER = 0.8;
    const TURN1 = [2.9, 4.5, 0.58];             // [start, end, yaw]: show the unseen side
    const SCAN_IN = [4.6, 5.9];                 // points -> mesh, near to far
    const TURN2 = [6.1, 8.6, -0.5];             // the mesh, from the other side
    const SCAN_OUT = [8.8, 9.8];                // mesh -> points
    const TURN3 = [9.8, 10.7, 0];
    const BACK0 = 10.6, BACK_SPAN = 1.0;        // points return to noise
    const PHOTO_IN0 = 10.8, PHOTO_IN1 = 11.7;
    const SCAN_NEAR = 0.2, SCAN_FAR = 3.8;
    const MESH_BG = [237, 242, 240];            // the paper's renders sit on a pale ground

    function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
    function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
    function ramp(t, a, b) { return smooth((t - a) / (b - a)); }
    function mulberry32(a) {
        return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            let t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }
    function gauss(r) {
        let u = 0, v = 0;
        while (u === 0) u = r();
        while (v === 0) v = r();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    }

    const photo = new Image();
    let photoReady = false;
    photo.onload = function () { photoReady = true; };

    // ---- WebGL ----
    const glc = document.createElement('canvas');
    glc.width = W; glc.height = H;
    const gl = glc.getContext('webgl2', { antialias: true, alpha: false, depth: true });

    const COMMON = `
        uniform vec2 uYaw;   // cos, sin of the camera's turn around the pivot
        uniform vec3 uCam;   // camera position
        uniform vec4 uK;     // focal, cx, cy, canvas size (pixels)
        vec3 toView(vec3 w) {
            vec3 d = w - uCam;
            return vec3(uYaw.x * d.x - uYaw.y * d.z, d.y, uYaw.y * d.x + uYaw.x * d.z);
        }
        vec4 toClip(vec3 p) {
            float dep = -p.z;
            vec2 px = vec2(uK.x * p.x / dep + uK.y, uK.z - uK.x * p.y / dep);
            vec2 ndc = vec2(px.x / uK.w * 2.0 - 1.0, 1.0 - px.y / uK.w * 2.0);
            const float n = 0.02, f = 12.0;
            return vec4(ndc * dep, (dep * (f + n) - 2.0 * f * n) / (f - n), dep);
        }`;
    // uCut: (depth, dir). The mesh shows where dir * (depth - cut) < 0, the points elsewhere.
    const POINT_VS = `#version 300 es
        in vec3 aPos; in vec3 aNoise; in vec3 aNrm; in float aDelay;
        uniform float uT; uniform vec4 uFlow; uniform float uPtK; uniform vec3 uLight;
        out float vShade; out float vDepth;
        ${COMMON}
        float sm(float x) { x = clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); }
        void main() {
            float a = sm((uT - uFlow.x - aDelay) / uFlow.y) * (1.0 - sm((uT - uFlow.z - 0.3 * aDelay) / uFlow.w));
            vec3 p = toView(mix(aNoise, aPos, a));
            vDepth = -p.z;
            gl_Position = vDepth > 0.03 ? toClip(p) : vec4(2.0, 2.0, 2.0, 1.0);
            vShade = clamp(0.18 + 0.16 * (0.5 + 0.5 * aNrm.y) + 0.66 * max(0.0, dot(aNrm, uLight)), 0.0, 1.0);
            gl_PointSize = clamp(uPtK / vDepth, 2.0, 5.0);
        }`;
    const POINT_FS = `#version 300 es
        precision highp float;
        in float vShade; in float vDepth;
        uniform vec3 uLo; uniform vec3 uHi; uniform vec3 uScanCol; uniform vec2 uCut; uniform float uGlow;
        out vec4 o;
        void main() {
            vec2 q = gl_PointCoord * 2.0 - 1.0;
            if (dot(q, q) > 1.0) discard;
            if (uCut.y * (vDepth - uCut.x) < 0.0) discard;
            vec3 c = mix(uLo, uHi, vShade);
            float e = (vDepth - uCut.x) / (0.025 * uCut.x);
            o = vec4(mix(c, uScanCol, uGlow * exp(-e * e)), 1.0);
        }`;
    const MESH_VS = `#version 300 es
        in vec3 aPos; in vec3 aNrm;
        out vec3 vP; out vec3 vN;
        ${COMMON}
        void main() {
            vP = toView(aPos);
            vN = vec3(uYaw.x * aNrm.x - uYaw.y * aNrm.z, aNrm.y, uYaw.y * aNrm.x + uYaw.x * aNrm.z);
            gl_Position = toClip(vP);
        }`;
    const MESH_FS = `#version 300 es
        precision highp float;
        in vec3 vP; in vec3 vN;
        uniform vec3 uC[12]; uniform vec3 uScanCol; uniform vec2 uCut; uniform float uGlow; uniform float uDebug;
        out vec4 o;
        void main() {
            float dep = -vP.z;
            if (uCut.y * (dep - uCut.x) >= 0.0) discard;
            // smooth shading (vertex normals), turned to face the viewer
            vec3 n = normalize(vN);
            if (dot(n, -vP) < 0.0) n = -n;
            if (uDebug > 0.5) { o = vec4(n * 0.5 + 0.5, 1.0); return; }
            if (uDebug < -0.5) { o = vec4(vec3(clamp(dep / 4.0, 0.0, 1.0)), 1.0); return; }
            float t = min(dep, 4.0);
            vec3 c = uC[0] + n.x * uC[1] + n.y * uC[2] + n.z * uC[3]
                + t * (n.x * uC[4] + n.y * uC[5] + n.z * uC[6]) + t * uC[7] + t * t * uC[8]
                + n.x * n.y * uC[9] + n.y * n.y * uC[10] + n.x * n.x * uC[11];
            float e = (dep - uCut.x) / (0.025 * uCut.x);
            o = vec4(mix(clamp(c, 0.0, 1.0), uScanCol, uGlow * exp(-e * e)), 1.0);
        }`;

    function program(vs, fs) {
        function sh(type, src) {
            const s = gl.createShader(type);
            gl.shaderSource(s, src);
            gl.compileShader(s);
            if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
            return s;
        }
        const p = gl.createProgram();
        gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        const u = {};
        const nu = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < nu; i++) {
            const name = gl.getActiveUniform(p, i).name.replace('[0]', '');
            u[name] = gl.getUniformLocation(p, name);
        }
        return { p: p, u: u };
    }
    function attrib(prog, name, data, size) {
        const loc = gl.getAttribLocation(prog.p, name);
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    }

    let pointProg = null, meshProg = null, pointVao = null, meshVao = null;
    let nPoints = 0, nIdx = 0;
    let pivot = [0, 0, -0.4];
    if (gl) {
        try {
            pointProg = program(POINT_VS, POINT_FS);
            meshProg = program(MESH_VS, MESH_FS);
        } catch (e) {
            pointProg = meshProg = null;
        }
    }

    function loadBin(url) {
        return fetch(url).then(function (r) {
            if (!r.ok) throw new Error(r.status);
            return r.arrayBuffer();
        });
    }

    // The scene (~0.8 MB) loads when the thumbnail first comes near the screen.
    let requested = false;
    function loadAssets() {
        if (requested) return;
        requested = true;
        photo.src = PHOTO_SRC;
        if (!pointProg) return;
        loadBin(SCENE_SRC).then(function (buf) {
            const dv = new DataView(buf);
            const n = dv.getUint32(0, true);
            const c = [dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)];
            const s = dv.getFloat32(16, true);
            pivot = [dv.getFloat32(20, true), dv.getFloat32(24, true), dv.getFloat32(28, true)];
            const q = new Int16Array(buf, 32, 3 * n);
            const qn = new Int8Array(buf, 32 + 6 * n, 3 * n);
            const pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n);
            const noise = new Float32Array(3 * n), delay = new Float32Array(n);
            const mean = [0, 0, 0], sd = [0, 0, 0];
            for (let i = 0; i < 3 * n; i++) {
                pos[i] = c[i % 3] + q[i] * s;
                nrm[i] = qn[i] / 127;
                mean[i % 3] += pos[i] / n;
            }
            for (let i = 0; i < 3 * n; i++) sd[i % 3] += (pos[i] - mean[i % 3]) * (pos[i] - mean[i % 3]) / n;
            const rnd = mulberry32(29386);
            for (let i = 0; i < n; i++) {
                for (let k = 0; k < 3; k++) noise[3 * i + k] = mean[k] + 0.8 * Math.sqrt(sd[k]) * gauss(rnd);
                delay[i] = rnd() * FLOW_JITTER;
            }
            pointVao = gl.createVertexArray();
            gl.bindVertexArray(pointVao);
            attrib(pointProg, 'aPos', pos, 3);
            attrib(pointProg, 'aNoise', noise, 3);
            attrib(pointProg, 'aNrm', nrm, 3);
            attrib(pointProg, 'aDelay', delay, 1);
            gl.bindVertexArray(null);
            nPoints = n;
        }).catch(function () { nPoints = 0; });

        loadBin(MESH_SRC).then(function (buf) {
            const dv = new DataView(buf);
            const nv = dv.getUint32(0, true), nf = dv.getUint32(4, true);
            const c = [dv.getFloat32(8, true), dv.getFloat32(12, true), dv.getFloat32(16, true)];
            const s = dv.getFloat32(20, true);
            const q = new Int16Array(buf, 24, 3 * nv);
            const pos = new Float32Array(3 * nv);
            for (let i = 0; i < 3 * nv; i++) pos[i] = c[i % 3] + q[i] * s;
            const idx = new Uint16Array(buf, 24 + 6 * nv, 3 * nf);
            // Area-weighted vertex normals, oriented consistently per face winding;
            // the shader turns each to face the viewer.
            const nrm = new Float32Array(3 * nv);
            for (let f = 0; f < 3 * nf; f += 3) {
                const a = 3 * idx[f], b = 3 * idx[f + 1], c3 = 3 * idx[f + 2];
                const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
                const vx = pos[c3] - pos[a], vy = pos[c3 + 1] - pos[a + 1], vz = pos[c3 + 2] - pos[a + 2];
                const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
                for (const k of [a, b, c3]) { nrm[k] += nx; nrm[k + 1] += ny; nrm[k + 2] += nz; }
            }
            for (let i = 0; i < 3 * nv; i += 3) {
                const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]) || 1;
                nrm[i] /= l; nrm[i + 1] /= l; nrm[i + 2] /= l;
            }
            meshVao = gl.createVertexArray();
            gl.bindVertexArray(meshVao);
            attrib(meshProg, 'aPos', pos, 3);
            attrib(meshProg, 'aNrm', nrm, 3);
            const ib = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
            gl.bindVertexArray(null);
            nIdx = 3 * nf;
        }).catch(function () { nIdx = 0; });
    }

    function yawAt(t) {
        let y = 0;
        y += (TURN1[2] - 0) * ramp(t, TURN1[0], TURN1[1]);
        y += (TURN2[2] - TURN1[2]) * ramp(t, TURN2[0], TURN2[1]);
        y += (TURN3[2] - TURN2[2]) * ramp(t, TURN3[0], TURN3[1]);
        return y;
    }

    // The scan front, swept in log depth so it slows down near the characters.
    // [cut depth, direction, glow]: the mesh shows where direction * (depth - cut) < 0.
    function scanDepth(k) { return SCAN_NEAR * Math.pow(SCAN_FAR / SCAN_NEAR, k); }
    function cutAt(t) {
        if (t < SCAN_IN[0]) return [0, 1, 0];                    // all points
        if (t < SCAN_IN[1]) return [scanDepth(ramp(t, SCAN_IN[0], SCAN_IN[1])), 1, 1];
        if (t < SCAN_OUT[0]) return [1e3, 1, 0];                 // all mesh
        if (t < SCAN_OUT[1]) return [scanDepth(ramp(t, SCAN_OUT[0], SCAN_OUT[1])), -1, 1];
        return [1e3, -1, 0];                                     // all points
    }

    function label(t) {
        // [text, alpha]
        const a1 = 1 - ramp(t, 1.4, 1.8);
        const a2 = ramp(t, 1.7, 2.1) * (1 - ramp(t, 4.7, 5.1)) + ramp(t, 9.2, 9.6) * (1 - ramp(t, 10.6, 10.9));
        const a3 = ramp(t, 5.0, 5.4) * (1 - ramp(t, 9.1, 9.4));
        const a4 = ramp(t, 11.2, 11.6);
        if (a1 > 0.01) return ['one image', a1];
        if (a4 > 0.01) return ['one image', a4];
        if (a3 > 0.01) return ['mesh', a3];
        return ['points', a2];
    }

    function renderGL(t) {
        const yaw = yawAt(t);
        const cs = Math.cos(yaw), sn = Math.sin(yaw);
        // The camera turns around the pivot (on Shrek), which stays put on screen.
        const cam = [pivot[0] - (cs * pivot[0] + sn * pivot[2]), 0, pivot[2] - (-sn * pivot[0] + cs * pivot[2])];
        const cut = cutAt(t);
        const sc = P.scan;
        // Behind the mesh, the ground turns pale (as in the paper) once the scan is past the scene.
        const mb = ramp(t, SCAN_IN[1] - 0.35, SCAN_IN[1]) * (1 - ramp(t, SCAN_OUT[0], SCAN_OUT[0] + 0.35));
        const bg = [0, 1, 2].map(function (i) { return (P.bg[i] + (MESH_BG[i] - P.bg[i]) * mb) / 255; });
        gl.viewport(0, 0, W, H);
        gl.clearColor(bg[0], bg[1], bg[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);

        const allPoints = (cut[1] > 0 && cut[0] <= 0) || (cut[1] < 0 && cut[0] >= 1e3);
        const allMesh = cut[1] > 0 && cut[0] >= 1e3;
        if (nIdx > 0 && !allPoints) {
            const u = meshProg.u;
            gl.useProgram(meshProg.p);
            gl.uniform2f(u.uYaw, cs, sn);
            gl.uniform3f(u.uCam, cam[0], cam[1], cam[2]);
            gl.uniform4f(u.uK, F, CX, CY, W);
            gl.uniform3fv(u.uC, MESH_COEF);
            gl.uniform3f(u.uScanCol, sc[0] / 255, sc[1] / 255, sc[2] / 255);
            gl.uniform2f(u.uCut, cut[0], cut[1]);
            gl.uniform1f(u.uGlow, cut[2] * 0.7);
            // window.__lsDebug = 1 draws the normals, -1 the depth (used to fit MESH_COEF)
            gl.uniform1f(u.uDebug, window.__lsDebug || 0);
            gl.bindVertexArray(meshVao);
            gl.drawElements(gl.TRIANGLES, nIdx, gl.UNSIGNED_SHORT, 0);
        }
        if (nPoints > 0 && !allMesh) {
            const u = pointProg.u;
            gl.useProgram(pointProg.p);
            gl.uniform2f(u.uYaw, cs, sn);
            gl.uniform3f(u.uCam, cam[0], cam[1], cam[2]);
            gl.uniform4f(u.uK, F, CX, CY, W);
            gl.uniform1f(u.uT, t);
            gl.uniform4f(u.uFlow, FLOW0, FLOW_SPAN, BACK0, BACK_SPAN);
            gl.uniform1f(u.uPtK, 1.3);
            gl.uniform3f(u.uLight, LIGHT[0], LIGHT[1], LIGHT[2]);
            gl.uniform3f(u.uLo, P.tealLo[0] / 255, P.tealLo[1] / 255, P.tealLo[2] / 255);
            gl.uniform3f(u.uHi, P.tealHi[0] / 255, P.tealHi[1] / 255, P.tealHi[2] / 255);
            gl.uniform3f(u.uScanCol, sc[0] / 255, sc[1] / 255, sc[2] / 255);
            gl.uniform2f(u.uCut, cut[0], cut[1]);
            gl.uniform1f(u.uGlow, cut[2]);
            gl.bindVertexArray(pointVao);
            gl.drawArrays(gl.POINTS, 0, nPoints);
        }
        gl.bindVertexArray(null);
    }

    function drawFrame(t) {
        const photoA = clamp((1 - ramp(t, PHOTO_OUT0, PHOTO_OUT1)) + ramp(t, PHOTO_IN0, PHOTO_IN1), 0, 1);
        if (pointProg && !(photoReady && photoA >= 0.999)) {
            renderGL(t);
            ctx.drawImage(glc, 0, 0);
        } else {
            ctx.fillStyle = 'rgb(' + P.bg.join(',') + ')';
            ctx.fillRect(0, 0, W, H);
        }
        // The input photo, on top while the points arrive and leave
        // (and alone, without WebGL).
        const pa = pointProg ? photoA : 1;
        if (photoReady && pa > 0.002) {
            ctx.globalAlpha = pa;
            ctx.drawImage(photo, 0, 0, W, H);
            ctx.globalAlpha = 1;
        }

        // Stage label
        const lb = pointProg ? label(t) : ['one image', 1];
        if (lb[1] > 0.01) {
            ctx.font = '600 21px ' + MONO;
            const w = ctx.measureText(lb[0]).width;
            ctx.globalAlpha = lb[1];
            ctx.fillStyle = lb[0] === 'mesh' ? 'rgba(237,242,240,0.85)' : P.chip;
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(12, H - 46, w + 22, 34, 6); else ctx.rect(12, H - 46, w + 22, 34);
            ctx.fill();
            ctx.fillStyle = lb[0] === 'mesh' ? '#2e6f6a' : P.text;
            ctx.textBaseline = 'middle';
            ctx.textAlign = 'left';
            ctx.fillText(lb[0], 23, H - 28);
            ctx.globalAlpha = 1;
        }
    }

    refreshPalette();
    new MutationObserver(refreshPalette).observe(document.body, { attributes: true, attributeFilter: ['class'] });

    let t0 = performance.now();
    let animId = null;
    let visible = !document.hidden;
    let onScreen = true;
    // Pause while the thumbnail is scrolled out of view.
    if ('IntersectionObserver' in window) {
        new IntersectionObserver(function (entries) {
            onScreen = entries[0].isIntersecting;
            if (onScreen && visible) start();
        }, { rootMargin: '100px' }).observe(canvas);
        new IntersectionObserver(function (entries, obs) {
            if (entries[0].isIntersecting) { loadAssets(); obs.disconnect(); }
        }, { rootMargin: '600px' }).observe(canvas);
    } else {
        loadAssets();
    }

    function draw(now) {
        // The first rAF timestamp can precede t0, so clamp to keep the phase >= 0.
        const elapsed = Math.max(0, (now - t0) / 1000);
        drawFrame(elapsed % CYCLE);

        if (visible && onScreen) {
            animId = requestAnimationFrame(draw);
        } else {
            animId = null;
        }
    }

    function start() {
        if (animId !== null) return;
        animId = requestAnimationFrame(draw);
    }

    start();
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) {
            visible = true;
            start();
        } else {
            visible = false;
        }
    });
})();
