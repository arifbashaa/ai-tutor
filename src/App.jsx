import React, { useRef, useState } from "react";

// Import Mediapipe via global script injection (not ESM)
const loadMediapipeScripts = () => {
  const scripts = [
    "https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js",
    "https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js",
    "https://cdn.jsdelivr.net/npm/@mediapipe/drawing_utils/drawing_utils.js",
  ];
  scripts.forEach(src => {
    if (!document.querySelector(`script[src="${src}"]`)) {
      const s = document.createElement("script");
      s.src = src;
      s.async = false; // ensure load order
      document.body.appendChild(s);
    }
  });
};

// --- Helper: frequency -> musical note mapping ---
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function freqToNote(f) {
  if (!f || !isFinite(f)) return { name: "-", octave: "-", midi: null, cents: 0 };
  const midi = Math.round(12 * Math.log2(f / 440) + 69);
  const noteIndex = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const name = NOTE_NAMES[noteIndex];
  const exactFreq = 440 * Math.pow(2, (midi - 69) / 12);
  const cents = Math.round(1200 * Math.log2(f / exactFreq));
  return { name, octave, midi, cents };
}

// --- Simple autocorrelation pitch detection (time-domain) ---
function autoCorrelate(buf, sampleRate) {
  const SIZE = buf.length;
  let rms = 0;
  for (let i = 0; i < SIZE; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / SIZE);
  if (rms < 0.01) return null;

  let r1 = 0, r2 = SIZE - 1, thres = 0.2;
  for (let i = 0; i < SIZE / 2; i++) if (Math.abs(buf[i]) < thres) { r1 = i; break; }
  for (let i = 1; i < SIZE / 2; i++) if (Math.abs(buf[SIZE - i]) < thres) { r2 = SIZE - i; break; }

  const trimmed = buf.slice(r1, r2);
  const len = trimmed.length;
  const c = new Array(len).fill(0);
  for (let i = 0; i < len; i++) {
    for (let j = 0; j < len - i; j++) c[i] += trimmed[j] * trimmed[j + i];
  }
  let d = 0; while (c[d] > c[d + 1]) d++;
  let max = -1, maxPos = -1;
  for (let i = d; i < len; i++) if (c[i] > max) { max = c[i]; maxPos = i; }
  const T0 = maxPos;
  if (T0 <= 0) return null;
  const freq = sampleRate / T0;
  if (!isFinite(freq) || freq < 50 || freq > 1500) return null;
  return freq;
}

// --- Spectrum peak picking ---
function getSpectrumPeaks(analyser, fftBins, sampleRate, maxPeaks = 6) {
  analyser.getFloatFrequencyData(fftBins);
  const nyquist = sampleRate / 2;
  const binWidth = nyquist / fftBins.length;
  const peaks = [];
  for (let i = 2; i < fftBins.length - 2; i++) {
    const v = fftBins[i];
    if (v > -70 && v > fftBins[i - 1] && v > fftBins[i + 1]) {
      peaks.push({ idx: i, mag: v, freq: i * binWidth });
    }
  }
  peaks.sort((a, b) => b.mag - a.mag);
  return peaks.slice(0, maxPeaks).map(p => p.freq).filter(f => f > 50 && f < 1500);
}

// --- Chord guesser (maj/min) ---
const TRIADS = [
  { name: "C", pcs: [0, 4, 7] },
  { name: "C#", pcs: [1, 5, 8] },
  { name: "D", pcs: [2, 6, 9] },
  { name: "D#", pcs: [3, 7, 10] },
  { name: "E", pcs: [4, 8, 11] },
  { name: "F", pcs: [5, 9, 0] },
  { name: "F#", pcs: [6, 10, 1] },
  { name: "G", pcs: [7, 11, 2] },
  { name: "G#", pcs: [8, 0, 3] },
  { name: "A", pcs: [9, 1, 4] },
  { name: "A#", pcs: [10, 2, 5] },
  { name: "B", pcs: [11, 3, 6] },
];
const TRIADS_MIN = TRIADS.map((t, i) => ({ name: t.name + "m", pcs: [(i) % 12, (i + 3) % 12, (i + 7) % 12] }));

function guessChordFromNotesHz(freqs) {
  if (!freqs || freqs.length === 0) return { label: "-", detail: [] };
  const pcs = new Set();
  const detail = [];
  for (const f of freqs) {
    const midi = Math.round(12 * Math.log2(f / 440) + 69);
    const pc = ((midi % 12) + 12) % 12;
    pcs.add(pc);
    detail.push(NOTE_NAMES[pc]);
  }
  const pcArr = Array.from(pcs);
  let best = { label: "(no chord)", score: -1 };
  const candidates = [...TRIADS, ...TRIADS_MIN];
  for (const t of candidates) {
    const score = t.pcs.reduce((acc, p) => acc + (pcArr.includes(p) ? 1 : 0), 0);
    if (score > best.score) best = { label: t.name, score };
  }
  if (best.score >= 2) return { label: best.label, detail };
  return { label: detail.length ? detail.join(" ") : "-", detail };
}

export default function App() {
  const [note, setNote] = useState({ name: "-", octave: "-", cents: 0 });
  const [freq, setFreq] = useState(0);
  const [chord, setChord] = useState({ label: "-", detail: [] });
  const [handsReady, setHandsReady] = useState(false);
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);

  const audioCtxRef = useRef(null);
  const analyserRef = useRef(null);
  const timeDataRef = useRef(null);
  const freqDataRef = useRef(null);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);

  const initAudio = (stream) => {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);

    audioCtxRef.current = audioCtx;
    analyserRef.current = analyser;
    timeDataRef.current = new Float32Array(analyser.fftSize);
    freqDataRef.current = new Float32Array(analyser.frequencyBinCount);

    const process = () => {
      if (!analyserRef.current) return;
      const analyser = analyserRef.current;
      analyser.getFloatTimeDomainData(timeDataRef.current);
      const f0 = autoCorrelate(timeDataRef.current, audioCtx.sampleRate);
      if (f0) {
        setFreq(f0);
        setNote(freqToNote(f0));
      }
      const peaksHz = getSpectrumPeaks(analyser, freqDataRef.current, audioCtx.sampleRate, 6);
      const g = guessChordFromNotesHz(peaksHz);
      setChord(g);
      requestAnimationFrame(process);
    };
    process();
  };

  const initVideoHands = (stream) => {
    loadMediapipeScripts();
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
    }

    const check = setInterval(() => {
      if (window.Hands && window.Camera && window.drawConnectors && window.drawLandmarks) {
        clearInterval(check);
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");

        const hands = new window.Hands({
          locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
        });
        hands.setOptions({ maxNumHands: 2, modelComplexity: 1, minDetectionConfidence: 0.6, minTrackingConfidence: 0.6 });

        hands.onResults((results) => {
          if (!canvas || !ctx || !video) return;
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(results.image, 0, 0, canvas.width, canvas.height);
          if (results.multiHandLandmarks) {
            for (const landmarks of results.multiHandLandmarks) {
              window.drawConnectors(ctx, landmarks, window.Hands.HAND_CONNECTIONS, { color: '#059669', lineWidth: 2 });
              window.drawLandmarks(ctx, landmarks, { color: '#a3e635', radius: 3 });
            }
          }
        });

        const cam = new window.Camera(video, {
          onFrame: async () => { await hands.send({ image: video }); },
          width: 640,
          height: 480,
        });
        cam.start();
        setHandsReady(true);
      }
    }, 500);
  };

  const startTutor = async () => {
    try {
      setLoading(true);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false },
        video: true
      });
      initAudio(stream);
      initVideoHands(stream);
      setStarted(true);
    } catch (err) {
      alert("Error starting tutor: " + err.message + "\n\nPlease ensure you have granted camera and microphone permissions.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-neutral-950 text-neutral-100 p-6">
      <div className="max-w-6xl mx-auto grid gap-6 lg:grid-cols-2">
        <header className="lg:col-span-2 flex items-center justify-between">
          <h1 className="text-3xl font-bold tracking-tight">AI Guitar Tutor — Local</h1>
          <div className="text-sm opacity-80">Mic + Camera + Chord Guess</div>
        </header>

        {!started && (
          <div className="lg:col-span-2 flex justify-center py-10">
            <button
              onClick={startTutor}
              disabled={loading}
              className="px-6 py-3 bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-lg text-lg font-semibold disabled:opacity-50"
            >
              {loading ? "Starting..." : "Start Tutor"}
            </button>
          </div>
        )}

        {started && (
          <>
            <div className="rounded-2xl p-5 bg-neutral-900 shadow-lg border border-neutral-800">
              <h2 className="text-xl font-semibold mb-4">Audio Detection</h2>
              <div className="grid grid-cols-3 gap-4 items-center">
                <div className="col-span-1">
                  <div className="text-6xl font-black leading-none">{note.name}</div>
                  <div className="text-lg mt-1">Oct {note.octave}</div>
                  <div className="text-sm mt-1 opacity-80">{freq ? `${freq.toFixed(1)} Hz` : "-"}</div>
                  <div className={`mt-2 text-sm ${Math.abs(note.cents) < 10 ? "text-emerald-400" : "text-amber-300"}`}>
                    {note.cents > 0 ? `+${note.cents}` : note.cents} cents
                  </div>
                </div>
                <div className="col-span-2">
                  <div className="text-sm uppercase opacity-70 mb-1">Chord Guess</div>
                  <div className="text-3xl font-bold">{chord.label}</div>
                  <div className="text-xs opacity-70 mt-1">peaks: {chord.detail.join(" ")}</div>
                </div>
              </div>
            </div>

            <div className="rounded-2xl p-5 bg-neutral-900 shadow-lg border border-neutral-800">
              <h2 className="text-xl font-semibold mb-3">Hand Tracking</h2>
              <div className="relative w-full aspect-video rounded-xl overflow-hidden border border-neutral-800 bg-black">
                <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover transform -scale-x-100" />
                <canvas ref={canvasRef} className="absolute inset-0 transform -scale-x-100" />
              </div>
              <div className="text-xs opacity-70 mt-2">
                {handsReady ? "Hands model running. Show your fretting hand to the camera." : "Loading hands model..."}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}