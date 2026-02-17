// BlobTrack Cam V1 — TouchDesigner-ish blob tracking overlay + optional video record

const video = document.getElementById('v');
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

const ui = {
  flip: document.getElementById('flip'),
  rec: document.getElementById('rec'),
  snap: document.getElementById('snap'),
  reset: document.getElementById('reset'),
  tip: document.getElementById('tip'),

  e_boxes: document.getElementById('e_boxes'),
  e_coords: document.getElementById('e_coords'),
  e_lines: document.getElementById('e_lines'),
  e_trails: document.getElementById('e_trails'),

  amount: document.getElementById('amount'),
  thresh: document.getElementById('thresh'),
  scale: document.getElementById('scale'),
};

let facingMode = "environment";
let stream = null;

// offscreen analysis canvas
const a = document.createElement('canvas');
const actx = a.getContext('2d', { willReadFrequently: true });

let prevGray = null;
let trailAlpha = 0.22;

// recording
let recorder = null;
let chunks = [];
let isRec = false;

function clamp01(x){ return Math.max(0, Math.min(1, x)); }

function setTip(html){ ui.tip.innerHTML = html; }

function pickMimeType(){
  const opts = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4'
  ];
  if (!window.MediaRecorder) return '';
  return opts.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

async function startCamera(){
  if (stream) stream.getTracks().forEach(t => t.stop());

  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: true // include mic for video vibes; set false if you don't want audio
  });

  video.srcObject = stream;
  await new Promise(res => video.onloadedmetadata = res);

  resizeCanvases();
  requestAnimationFrame(loop);
}

function resizeCanvases(){
  const baseW = parseInt(ui.scale.value, 10);
  const aspect = video.videoHeight / video.videoWidth || (9/16);

  canvas.width = baseW * 2;              // render a bit higher than analysis
  canvas.height = Math.round(canvas.width * aspect);

  a.width = baseW;                        // analysis resolution (lower = faster)
  a.height = Math.round(a.width * aspect);

  prevGray = new Float32Array(a.width * a.height);
}

function grayFromRGBA(r,g,b){ return (0.2126*r + 0.7152*g + 0.0722*b) / 255; }

// “blob” detection via grid clustering (fast + looks good)
function detectBlobs(){
  const w = a.width, h = a.height;

  actx.drawImage(video, 0, 0, w, h);
  const img = actx.getImageData(0,0,w,h);
  const d = img.data;

  const amount = parseInt(ui.amount.value,10) / 100; // 0..1
  const thresh = parseInt(ui.thresh.value,10) / 100; // 0..1

  // How many blobs to track
  const maxBlobs = Math.floor(5 + amount * 75); // 5..80
  // Motion/brightness sensitivity
  const motionMix = 0.25 + amount * 0.65;      // 0.25..0.90
  const cell = Math.floor(6 - amount * 4);     // 6..2 (bigger amount = finer grid)
  const cellW = Math.max(2, cell);
  const cellH = Math.max(2, cell);

  // gather “hot cells”
  const hot = [];
  let idx = 0;
  for (let y=0; y<h; y++){
    for (let x=0; x<w; x++){
      const i = idx * 4;
      const g = grayFromRGBA(d[i], d[i+1], d[i+2]);
      const m = Math.abs(g - prevGray[idx]); // motion
      prevGray[idx] = g;

      // combine brightness + motion (touchdesigner-ish “activity”)
      const score = (g*(1-motionMix) + m*motionMix);

      // thresholding
      if (score > thresh){
        // reduce points by only sampling every N pixels (grid)
        if ((x % cellW === 0) && (y % cellH === 0)){
          hot.push({ x, y, s: score });
        }
      }
      idx++;
    }
  }

  // sort strongest first
  hot.sort((a,b) => b.s - a.s);

  // cluster into blobs by proximity (cheap clustering)
  const blobs = [];
  const radius = 10 + amount * 26; // cluster radius
  const r2 = radius * radius;

  for (let k=0; k<hot.length && blobs.length < maxBlobs; k++){
    const p = hot[k];

    let found = -1;
    for (let bi=0; bi<blobs.length; bi++){
      const b = blobs[bi];
      const dx = p.x - b.cx;
      const dy = p.y - b.cy;
      if (dx*dx + dy*dy < r2){
        found = bi;
        break;
      }
    }

    if (found === -1){
      blobs.push({
        minx: p.x, miny: p.y, maxx: p.x, maxy: p.y,
        cx: p.x, cy: p.y,
        s: p.s,
        n: 1
      });
    } else {
      const b = blobs[found];
      b.minx = Math.min(b.minx, p.x); b.miny = Math.min(b.miny, p.y);
      b.maxx = Math.max(b.maxx, p.x); b.maxy = Math.max(b.maxy, p.y);
      b.cx = (b.cx * b.n + p.x) / (b.n + 1);
      b.cy = (b.cy * b.n + p.y) / (b.n + 1);
      b.s = Math.max(b.s, p.s);
      b.n++;
    }
  }

  // return top blobs by “size/strength”
  blobs.sort((a,b) => (b.n + b.s*10) - (a.n + a.s*10));
  return blobs.slice(0, maxBlobs);
}

function drawOverlay(blobs){
  const W = canvas.width, H = canvas.height;
  const w = a.width, h = a.height;

  // draw camera frame
  if (!ui.e_trails.checked){
    ctx.drawImage(video, 0, 0, W, H);
  } else {
    // trails: lightly fade instead of full redraw
    ctx.globalAlpha = trailAlpha;
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.fillRect(0,0,W,H);
    ctx.globalAlpha = 1;
    ctx.drawImage(video, 0, 0, W, H);
  }

  // style
  ctx.save();
  ctx.imageSmoothingEnabled = false;

  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(116,247,255,0.85)';
  ctx.fillStyle = 'rgba(116,247,255,0.95)';
  ctx.font = '700 14px ui-monospace, Menlo, Monaco, Consolas, monospace';

  // optional connecting lines
  if (ui.e_lines.checked && blobs.length > 1){
    ctx.beginPath();
    for (let i=0; i<blobs.length; i++){
      const b = blobs[i];
      const x = (b.cx / w) * W;
      const y = (b.cy / h) * H;
      if (i === 0) ctx.moveTo(x,y);
      else ctx.lineTo(x,y);
    }
    ctx.stroke();
  }

  // draw blobs
  for (let i=0; i<blobs.length; i++){
    const b = blobs[i];

    // scale coords from analysis -> display
    const x0 = (b.minx / w) * W;
    const y0 = (b.miny / h) * H;
    const x1 = (b.maxx / w) * W;
    const y1 = (b.maxy / h) * H;

    const cx = (b.cx / w) * W;
    const cy = (b.cy / h) * H;

    // inflate box a bit for aesthetics
    const pad = 8;
    const bx0 = x0 - pad, by0 = y0 - pad, bw = (x1-x0) + pad*2, bh = (y1-y0) + pad*2;

    if (ui.e_boxes.checked){
      ctx.strokeRect(bx0, by0, bw, bh);
    }

    if (ui.e_coords.checked){
      // show normalized coords (0..1) like TD tutorials
      const nx = (b.cx / w).toFixed(5);
      const ny = (b.cy / h).toFixed(5);
      const txt = `${nx}, ${ny}`;
      ctx.fillText(txt, bx0 + 6, by0 - 6);
    }

    // draw center crosshair
    ctx.beginPath();
    ctx.moveTo(cx-6, cy); ctx.lineTo(cx+6, cy);
    ctx.moveTo(cx, cy-6); ctx.lineTo(cx, cy+6);
    ctx.stroke();
  }

  ctx.restore();
}

function loop(){
  // if scale slider changed, rebuild analysis buffers
  const desired = parseInt(ui.scale.value,10);
  if (a.width !== desired) resizeCanvases();

  const blobs = detectBlobs();
  drawOverlay(blobs);

  requestAnimationFrame(loop);
}

function snap(){
  const aTag = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  aTag.download = `blobtrack_${stamp}.png`;
  aTag.href = canvas.toDataURL('image/png');
  aTag.click();
}

async function startRec(){
  if (!window.MediaRecorder){
    setTip("Video recording not supported in this browser. Try a different Safari/iOS build or desktop Chrome.");
    return;
  }

  const mimeType = pickMimeType();
  if (!mimeType){
    setTip("No supported video mimeType found for MediaRecorder here.");
    return;
  }

  try{
    const streamOut = canvas.captureStream(30);
    // If you want audio mixed in, that's a bigger step; for now this records visuals.
    recorder = new MediaRecorder(streamOut, { mimeType });
    chunks = [];

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: mimeType });
      const url = URL.createObjectURL(blob);
      const aTag = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g,'-');
      aTag.href = url;
      aTag.download = `blobtrack_${stamp}.${mimeType.includes('mp4') ? 'mp4' : 'webm'}`;
      aTag.click();
      setTimeout(() => URL.revokeObjectURL(url), 6000);
    };

    recorder.start(200);
    isRec = true;
    ui.rec.textContent = "STOP";
    ui.rec.classList.add('warn');
    setTip(`Recording… (${mimeType})`);
  }catch(err){
    console.error(err);
    setTip("Recording failed on this device/browser. Live effect still works.");
  }
}

function stopRec(){
  if (!recorder) return;
  recorder.stop();
  isRec = false;
  ui.rec.textContent = "REC";
  ui.rec.classList.remove('warn');
  setTip("Saved recording (if supported).");
}

function resetTracker(){
  if (prevGray) prevGray.fill(0);
  setTip("Tracker reset.");
}

// Events
ui.flip.addEventListener('click', async () => {
  facingMode = (facingMode === "environment") ? "user" : "environment";
  await startCamera();
});

ui.snap.addEventListener('click', snap);

ui.rec.addEventListener('click', async () => {
  if (!isRec) await startRec();
  else stopRec();
});

ui.reset.addEventListener('click', resetTracker);

// Start
(async () => {
  try{
    await startCamera();
  }catch(err){
    document.body.innerHTML = `
      <div style="padding:20px;font-family:system-ui;color:#fff">
        <h2>Camera blocked</h2>
        <p>Open in <b>Safari</b>, allow Camera permissions, and make sure you’re on <b>HTTPS</b>.</p>
        <pre style="white-space:pre-wrap;color:#bbb">${String(err)}</pre>
      </div>
    `;
    console.error(err);
  }
})();
