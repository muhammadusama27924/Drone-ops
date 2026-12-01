/* Synthesised drone sound. No audio files: everything is made by the browser's Web Audio.
 *   motor whine  -> follows rotor speed (bigger props sound deeper)
 *   prop wash    -> follows thrust
 *   wind rush    -> follows airspeed
 *   thump        -> hard impacts
 * The mapping functions at the top are plain maths, so they are easy to test. */
const clamp01 = (v) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
/** Motor whine pitch in Hz: rises with rotor speed and gets deeper with bigger props. */
export function motorFrequency(rpm, propInches) {
    const size = Math.min(20, Math.max(5, Number.isFinite(propInches) ? propInches : 10));
    return (70 + 330 * Math.pow(clamp01(rpm), 0.85)) * Math.pow(10 / size, 0.55);
}
/** Loudness of the motor tone, 0..1. Silent when the rotors are stopped. */
export function motorLevel(rpm, throttle) {
    const r = clamp01(rpm);
    return r < 0.02 ? 0 : 0.10 + 0.30 * r * (0.45 + 0.55 * clamp01(throttle));
}
/** Prop-wash hiss: only when the motors are working hard. */
export function washLevel(rpm, throttle) { return 0.35 * clamp01(rpm) * Math.pow(clamp01(throttle), 1.5); }
/** Wind rush: grows with airspeed, capped so it never drowns the motors. */
export function windLevel(airspeed) { return Math.min(0.16, Math.max(0, Number.isFinite(airspeed) ? airspeed : 0) / 130); }
/** Impact loudness from the sudden speed loss in m/s (0 below a light bump). */
export function impactLevel(dropMps) { return clamp01(((Number.isFinite(dropMps) ? dropMps : 0) - 4) / 16) * 0.9; }
const MOTOR_VOICES = [
    ['sawtooth', 1, -9, 0.22], ['sawtooth', 1, 0, 0.22], ['sawtooth', 1, 7, 0.22], ['sawtooth', 1.01, 13, 0.16], ['square', 2, 3, 0.07]
];
export class SimAudio {
    enabled = true;
    volume = 0.5;
    ctx;
    g = null; // the nodes, once built
    /** Pass a context in tests; in the browser leave it out and call resume() after the first key press or click. */
    constructor(ctx) { this.ctx = ctx || null; if (this.ctx)
        this.build(); }
    get running() { return !!this.ctx && this.ctx.state === 'running'; }
    resume() {
        if (!this.ctx) {
            const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
            if (!Ctor)
                return;
            this.ctx = new Ctor();
            this.build();
        }
        const c = this.ctx;
        if (c.state === 'suspended' && typeof c.resume === 'function')
            c.resume().catch(() => { });
    }
    suspend() { const c = this.ctx; if (c && c.state === 'running' && typeof c.suspend === 'function')
        c.suspend().catch(() => { }); }
    setEnabled(on) { this.enabled = on; if (!on)
        this.silence(); }
    setVolume(v) { this.volume = clamp01(v); if (this.g)
        this.g.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05); }
    build() {
        const c = this.ctx, master = c.createGain();
        master.gain.value = this.volume;
        master.connect(c.destination);
        const noiseBuf = c.createBuffer(1, c.sampleRate * 2, c.sampleRate), d = noiseBuf.getChannelData(0);
        for (let i = 0; i < d.length; i++)
            d[i] = Math.random() * 2 - 1;
        const noise = (startAt) => { const s = c.createBufferSource(); s.buffer = noiseBuf; s.loop = true; s.start(0, startAt); return s; };
        const motorGain = c.createGain();
        motorGain.gain.value = 0;
        const lp = c.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 600;
        lp.Q.value = 1.2;
        lp.connect(motorGain);
        motorGain.connect(master);
        const voices = MOTOR_VOICES.map(([type, mult, cents, vol]) => {
            const o = c.createOscillator(), vg = c.createGain();
            o.type = type;
            o.detune.value = cents;
            o.frequency.value = 100 * mult;
            vg.gain.value = vol;
            o.connect(vg);
            vg.connect(lp);
            o.start();
            return { o, mult };
        });
        const washGain = c.createGain();
        washGain.gain.value = 0;
        const washBand = c.createBiquadFilter();
        washBand.type = 'bandpass';
        washBand.frequency.value = 900;
        washBand.Q.value = 0.8;
        noise(0).connect(washBand);
        washBand.connect(washGain);
        washGain.connect(master);
        const windGain = c.createGain();
        windGain.gain.value = 0;
        const windLow = c.createBiquadFilter();
        windLow.type = 'lowpass';
        windLow.frequency.value = 300;
        noise(0.7).connect(windLow);
        windLow.connect(windGain);
        windGain.connect(master);
        this.g = { master, motorGain, lp, voices, washGain, washBand, windGain, windLow, noiseBuf };
    }
    /** Call once per frame. */
    update(s) {
        if (!this.g)
            return;
        const t = this.ctx.currentTime, g = this.g, on = this.enabled;
        const f = motorFrequency(s.rpm, s.propInches);
        for (const v of g.voices)
            v.o.frequency.setTargetAtTime(f * v.mult, t, 0.04);
        g.lp.frequency.setTargetAtTime(500 + 3500 * clamp01(s.rpm), t, 0.06);
        g.motorGain.gain.setTargetAtTime(on ? motorLevel(s.rpm, s.throttle) : 0, t, 0.06);
        g.washBand.frequency.setTargetAtTime(700 + 1800 * clamp01(s.throttle), t, 0.08);
        g.washGain.gain.setTargetAtTime(on ? washLevel(s.rpm, s.throttle) : 0, t, 0.08);
        g.windLow.frequency.setTargetAtTime(250 + 40 * Math.min(40, Math.max(0, s.airspeed || 0)), t, 0.1);
        g.windGain.gain.setTargetAtTime(on ? windLevel(s.airspeed) : 0, t, 0.1);
    }
    /** A thump and a crunch, louder for harder hits. */
    impact(dropMps) {
        const lvl = impactLevel(dropMps);
        if (!this.g || !this.enabled || lvl <= 0)
            return;
        const c = this.ctx, t = c.currentTime, g = this.g;
        const crunch = c.createBufferSource();
        crunch.buffer = g.noiseBuf;
        const lp = c.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(1800, t);
        lp.frequency.exponentialRampToValueAtTime(150, t + 0.3);
        const cg = c.createGain();
        cg.gain.setValueAtTime(lvl, t);
        cg.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
        crunch.connect(lp);
        lp.connect(cg);
        cg.connect(g.master);
        crunch.start(t, Math.random());
        crunch.stop(t + 0.4);
        const thump = c.createOscillator(), tg = c.createGain();
        thump.frequency.setValueAtTime(95, t);
        thump.frequency.exponentialRampToValueAtTime(35, t + 0.22);
        tg.gain.setValueAtTime(lvl * 0.8, t);
        tg.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
        thump.connect(tg);
        tg.connect(g.master);
        thump.start(t);
        thump.stop(t + 0.35);
        thump.onended = () => { try {
            tg.disconnect();
            cg.disconnect();
        }
        catch (e) { /* already gone */ } };
    }
    silence() {
        if (!this.g)
            return;
        const t = this.ctx.currentTime;
        for (const p of [this.g.motorGain.gain, this.g.washGain.gain, this.g.windGain.gain])
            p.setTargetAtTime(0, t, 0.03);
    }
}
//# sourceMappingURL=audio.js.map