(function () {
    const canvas = document.getElementById('je-deficit-thumbnail');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = canvas.width;

    // Square version of the project page's first figure (jedeficit.konpat.me,
    // "Generation demands a sharp map"), in its palette. Noises from a
    // one-mode Gaussian are carried to two data modes. The map the task
    // demands forks: two neighboring noises (dark lines) land in different
    // modes. The smooth map a network supplies cannot make that jump, so noises
    // near the fork land between the modes (orange dots). The bar below shows
    // the JE each map has; the gap to the demanded level is the JE deficit.
    // The page is light only; dark is derived from it.
    const PALETTES = {
        light: {
            bg: '#f5f7f9', ink: '#15181d', ink2: '#4a515c', rule: '#e1e5ea',
            demand: '#2f5fb3', supply: '#2b8a57', warn: '#b54516',
            noiseFill: '#e7eaef', noiseLine: '#9aa3ad',
        },
        dark: {
            bg: '#15181d', ink: '#e7eaef', ink2: '#a4acb8', rule: '#2e343d',
            demand: '#7ea6ec', supply: '#5cc08a', warn: '#ec8350',
            noiseFill: '#252a32', noiseLine: '#6d7785',
        },
    };
    let P;
    function isDark() { return document.body.classList.contains('dark-theme'); }
    function refreshPalette() { P = isDark() ? PALETTES.dark : PALETTES.light; }
    const SANS = 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const SERIF = '"Iowan Old Style", Charter, Georgia, serif';

    // Layout
    const CY = 166;                  // centre of the noise
    const X0 = 58, X1 = 262;         // lines start / end
    const XM = (X0 + X1) / 2;        // bezier control x
    const ZS = 25;                   // px per unit of noise
    const MA = CY - 52, MB = CY + 52, SD = 10;   // the two data modes
    const XO = X1 + 10, OH = 46;     // landing density: base x, max width
    const GX0 = 58, GX1 = 340, GY = 300, GH = 16; // JE bar
    const JE_DEMAND = 0.86, JE_SUPPLY = 0.40;     // bar levels (schematic)
    const N = 31;                    // noises drawn per loop
    const PAIR = [-0.09, 0.09];      // two neighbors on either side of the fork

    // Timeline (seconds within one loop)
    const CYCLE = 9.0;
    const SWEEP0 = 0.15, SWEEP1 = 1.35;   // lines grow from the noise
    const MORPH0 = 3.6, MORPH1 = 4.7;     // demanded map -> supplied map
    const OUT0 = 7.9, OUT1 = 8.5;         // fade out, short blank, loop

    function hexToRgb(hex) {
        const n = parseInt(hex.slice(1), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    function rgba(hex, a) {
        const c = hexToRgb(hex);
        return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
    }
    function mix(h1, h2, k) {
        const a = hexToRgb(h1), b = hexToRgb(h2);
        return '#' + [0, 1, 2].map(function (i) {
            return Math.round(a[i] + (b[i] - a[i]) * k).toString(16).padStart(2, '0');
        }).join('');
    }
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
    function erfinv(x) {
        const a = 0.147, l = Math.log(1 - x * x), t = 2 / (Math.PI * a) + l / 2;
        return Math.sign(x) * Math.sqrt(Math.sqrt(t * t - l / a) - t);
    }
    function phi(z) { return 0.5 * (1 + Math.tanh(0.7978 * (z + 0.044715 * z * z * z))); }
    function probit(q) { return Math.SQRT2 * erfinv(clamp(2 * q - 1, -0.999, 0.999)); }

    // The demanded map sends the upper half of the noise mass to mode A and the
    // lower half to mode B, a clean split at z = 0. The supplied map is smooth.
    function demand(z) {
        const q = phi(z);
        return q < 0.5 ? MA + SD * probit(2 * q) : MB + SD * probit(2 * q - 1);
    }
    function supply(z) { return CY + 52 * Math.tanh(1.1 * z) + 3 * z; }
    function landing(z, s) { return demand(z) * s + supply(z) * (1 - s); }
    function betweenModes(y) { return Math.abs(y - MA) > 2.4 * SD && Math.abs(y - MB) > 2.4 * SD; }

    // Per-loop state: a fresh stratified draw of equal-mass noises.
    let cycleIdx = -1;
    let zs;
    let H = 1;                       // density normaliser (peak of the demanded density)

    function kde(ends, y) {
        let h = 0;
        for (let i = 0; i < ends.length; i++) {
            const d = y - ends[i];
            h += Math.exp(-d * d / 50);
        }
        return h;
    }

    function regen(idx) {
        const rnd = mulberry32(2612 + idx * 7919);
        zs = [];
        for (let i = 0; i < N; i++) zs.push(probit((i + 0.15 + 0.7 * rnd()) / N));
        const ends = zs.map(demand);
        H = 1;
        for (let y = CY - 110; y <= CY + 110; y += 1) H = Math.max(H, kde(ends, y));
    }

    // A point along the bezier from noise z to its landing y, at parameter u.
    function bez(y0, y1, u) {
        const v = 1 - u;
        const x = v * v * v * X0 + 3 * v * v * u * XM + 3 * v * u * u * XM + u * u * u * X1;
        const y = v * v * v * y0 + 3 * v * v * u * y0 + 3 * v * u * u * y1 + u * u * u * y1;
        return [x, y];
    }
    function strokeFlow(y0, y1, p) {
        const steps = Math.max(2, Math.ceil(28 * p));
        ctx.beginPath();
        ctx.moveTo(X0, y0);
        for (let k = 1; k <= steps; k++) {
            const pt = bez(y0, y1, p * k / steps);
            ctx.lineTo(pt[0], pt[1]);
        }
        ctx.stroke();
    }

    function bump(x, y0, h, w, dir) {
        ctx.beginPath();
        ctx.moveTo(x, y0 - 3 * w);
        for (let i = 0; i <= 48; i++) {
            const y = y0 - 3 * w + 6 * w * i / 48, u = (y - y0) / w;
            ctx.lineTo(x + dir * h * Math.exp(-u * u / 2), y);
        }
        ctx.lineTo(x, y0 + 3 * w);
        ctx.closePath();
    }

    function drawScaffold() {
        ctx.fillStyle = P.bg;
        ctx.fillRect(0, 0, W, W);

        // Noise: a single Gaussian
        bump(X0 - 8, CY, 36, ZS, -1);
        ctx.fillStyle = P.noiseFill;
        ctx.fill();
        ctx.strokeStyle = P.noiseLine;
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Data: two modes, dashed
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = P.ink;
        ctx.lineWidth = 1.6;
        bump(XO, MA, OH - 4, SD, 1);
        ctx.stroke();
        bump(XO, MB, OH - 4, SD, 1);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.font = '500 19px ' + SANS;
        ctx.fillStyle = P.ink2;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText('noise', X0 - 26, CY + 3 * ZS + 26);
        ctx.fillText('dogs', XO + 22, MA - 3 * SD - 9);
        ctx.fillText('cars', XO + 22, MB + 3 * SD + 23);

        // JE bar track
        ctx.textAlign = 'left';
        ctx.font = 'italic 600 21px ' + SERIF;
        ctx.fillStyle = P.ink2;
        ctx.fillText('JE', 20, GY + 14);
        ctx.fillStyle = P.rule;
        roundRect(GX0, GY, GX1 - GX0, GH, GH / 2);
        ctx.fill();
    }

    function roundRect(x, y, w, h, r) {
        r = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
    }

    function drawFrame(t) {
        drawScaffold();

        const fade = 1 - ramp(t, OUT0, OUT1);
        if (fade <= 0) return;
        const grow = ramp(t, SWEEP0, SWEEP1);
        const s = 1 - ramp(t, MORPH0, MORPH1);         // 1 = demanded, 0 = supplied
        const col = mix(P.supply, P.demand, s);
        const settled = ramp(t, SWEEP1 - 0.2, SWEEP1 + 0.3);

        // Phase label, cross-faded through the morph
        ctx.font = '700 25px ' + SERIF;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        const la = Math.abs(2 * s - 1) * fade * ramp(t, 0, 0.5);
        ctx.fillStyle = rgba(s > 0.5 ? P.demand : P.supply, la);
        ctx.fillText(s > 0.5 ? 'What the task demands' : 'What a network supplies', 20, 36);

        // Landing density, filled under the dashed modes
        const ends = zs.map(function (z) { return landing(z, s); });
        if (settled > 0) {
            const YD = 3 * SD + 52 + 4;  // covers both modes, stops short of the labels
            ctx.beginPath();
            for (let i = 0; i <= 80; i++) {
                const y = CY - YD + 2 * YD * i / 80;
                ctx.lineTo(XO + OH * kde(ends, y) / H, y);
            }
            ctx.strokeStyle = rgba(col, 0.9 * settled * fade);
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.lineTo(XO, CY + YD);
            ctx.lineTo(XO, CY - YD);
            ctx.closePath();
            ctx.fillStyle = rgba(col, 0.22 * settled * fade);
            ctx.fill();
        }

        // Flow lines, each growing from the noise
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 1.7;
        ctx.strokeStyle = rgba(col, 0.5 * fade);
        for (let i = 0; i < N; i++) {
            const p = clamp(grow * 1.25 - 0.25 * Math.abs(zs[i]) / 2.2, 0, 1);
            if (p > 0) strokeFlow(CY + ZS * zs[i], ends[i], p);
        }

        // Landing dots: between the modes, they turn orange and pulse
        if (settled > 0) {
            const off = ramp(t, MORPH0 + 0.6, MORPH1 + 0.2);
            const pulse = 0.5 + 0.5 * Math.sin((t - MORPH1) * 5.0);
            for (let i = 0; i < N; i++) {
                const y = ends[i];
                const bad = betweenModes(y) ? off : 0;
                ctx.beginPath();
                ctx.arc(X1, y, 2.2 + bad * (1.6 + 1.2 * pulse), 0, 2 * Math.PI);
                ctx.fillStyle = rgba(mix(col, P.warn, bad), settled * fade);
                ctx.fill();
            }
        }

        // The two neighboring noises, in ink
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = rgba(P.ink, fade);
        PAIR.forEach(function (z) {
            const p = clamp(grow * 1.25, 0, 1);
            const y1 = landing(z, s);
            strokeFlow(CY + ZS * z, y1, p);
            if (p >= 1) {
                ctx.beginPath();
                ctx.arc(X1, y1, 5, 0, 2 * Math.PI);
                ctx.fillStyle = rgba(P.ink, fade);
                ctx.fill();
            }
        });
        // Start points of the pair, on the noise
        ctx.fillStyle = rgba(P.ink, fade * ramp(t, 0, 0.3));
        PAIR.forEach(function (z) {
            ctx.beginPath();
            ctx.arc(X0, CY + ZS * z, 3.4, 0, 2 * Math.PI);
            ctx.fill();
        });

        // JE bar: the map's JE, the demanded level, and the deficit between
        const level = (JE_SUPPLY + (JE_DEMAND - JE_SUPPLY) * s) * grow;
        const xb = GX0 + (GX1 - GX0) * level;
        const xd = GX0 + (GX1 - GX0) * JE_DEMAND;
        const gap = 1 - s;
        if (gap > 0.01) {
            ctx.fillStyle = rgba(P.warn, 0.28 * gap * fade);
            roundRect(xb - GH / 2, GY, xd - xb + GH / 2, GH, 3);
            ctx.fill();
            ctx.font = '600 20px ' + SANS;
            ctx.textAlign = 'center';
            ctx.fillStyle = rgba(P.warn, gap * fade);
            ctx.fillText('deficit', (xb + xd) / 2, GY + GH + 26);
        }
        if (level > 0) {
            ctx.fillStyle = rgba(col, fade);
            roundRect(GX0, GY, xb - GX0, GH, GH / 2);
            ctx.fill();
        }
        // Demanded level
        const tick = settled * fade;
        if (tick > 0) {
            ctx.strokeStyle = rgba(P.demand, tick);
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(xd, GY - 7);
            ctx.lineTo(xd, GY + GH + 7);
            ctx.stroke();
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
    }

    function draw(now) {
        // The first rAF timestamp can precede t0, so clamp to keep idx >= 0.
        const elapsed = Math.max(0, (now - t0) / 1000);
        const idx = Math.floor(elapsed / CYCLE);
        if (idx !== cycleIdx) {
            cycleIdx = idx;
            regen(idx);
        }
        drawFrame(elapsed - idx * CYCLE);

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
