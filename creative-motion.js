import { spawn } from 'node:child_process';

const WIDTH = 90, HEIGHT = 160, SIZE = WIDTH * HEIGHT;
const FPS = 5;

function decodeSamples(clip) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-v','error','-i',clip,'-t','12','-vf',
      `fps=${FPS},scale=${WIDTH}:${HEIGHT},format=gray`, '-f','rawvideo','-'],
      { stdio:['ignore','pipe','pipe'] });
    const chunks = [];
    let length = 0;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > SIZE * 65) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) reject(new Error('creative_motion_decode_failed'));
      else resolve(Buffer.concat(chunks));
    });
  });
}

// Estimate camera translation before measuring motion inside the frame.
function align(a,b) {
  let best = {dx:0,dy:0,score:Infinity};
  for(let dy=-3;dy<=3;dy++) for(let dx=-3;dx<=3;dx++) {
    let sum=0,count=0;
    for(let y=8;y<HEIGHT-8;y+=4) for(let x=8;x<WIDTH-8;x+=4) {
      sum+=Math.abs(a[y*WIDTH+x]-b[(y+dy)*WIDTH+x+dx]); count++;
    }
    const score=sum/count;
    if(score<best.score) best={dx,dy,score};
  }
  return best;
}
export async function inspectCreativeMotion(clip) {
  const raw=await decodeSamples(clip);
  const frames=Math.floor(raw.length/SIZE);
  if(frames<20) throw new Error('creative_motion_too_short');
  const coverage=[];
  for(let f=3;f<frames;f+=3) {
    const a=raw.subarray((f-3)*SIZE,(f-2)*SIZE),b=raw.subarray(f*SIZE,(f+1)*SIZE);
    const {dx,dy}=align(a,b);
    let active=0,tiles=0;
    for(let y=8;y<=HEIGHT-18;y+=10) for(let x=8;x<=WIDTH-18;x+=10) {
      let sum=0;
      for(let j=0;j<10;j++) for(let i=0;i<10;i++) sum+=Math.abs(a[(y+j)*WIDTH+x+i]-b[(y+j+dy)*WIDTH+x+i+dx]);
      tiles++;
      if(sum/100>=5)active++;
    }
    coverage.push(active/tiles);
  }
  const sustained=coverage.filter(value=>value>=0.08).length/coverage.length;
  return {sustained, peak:Math.max(...coverage), coverage};
}
export async function requireCreativeMotion(clip) {
  const metrics=await inspectCreativeMotion(clip);
  if(metrics.sustained<0.35) throw new Error('creative_subject_motion_insufficient');
  return metrics;
}
