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
function sample(frame,x,y) {
  const x0=Math.floor(x),y0=Math.floor(y),fx=x-x0,fy=y-y0;
  return (1-fy)*((1-fx)*frame[y0*WIDTH+x0]+fx*frame[y0*WIDTH+x0+1])
      +fy*((1-fx)*frame[(y0+1)*WIDTH+x0]+fx*frame[(y0+1)*WIDTH+x0+1]);
}
function align(a,b) {
  let best={dx:0,dy:0,score:Infinity};
  function consider(dx,dy) {
    let sum=0,count=0;
    for(let y=15;y<HEIGHT-15;y+=4) for(let x=15;x<WIDTH-15;x+=4) {
      sum+=Math.abs(a[y*WIDTH+x]-sample(b,x+dx,y+dy)); count++;
    }
    const score=sum/count;
    if(score<best.score) best={dx,dy,score};
  }
  for(let dy=-12;dy<=12;dy++) for(let dx=-12;dx<=12;dx++) consider(dx,dy);
  const {dx,dy}=best;
  for(let y=-.75;y<=.75;y+=.25)for(let x=-.75;x<=.75;x+=.25)consider(dx+x,dy+y);
  return best;
}
function containsHorizontalBars(frame) {
  const flatDark = row => {
    const pixels = frame.subarray(row * WIDTH, (row + 1) * WIDTH);
    return Math.max(...pixels) <= 48 && Math.max(...pixels) - Math.min(...pixels) <= 8;
  };
  let top = 0, bottom = 0;
  while (top < HEIGHT / 2 && flatDark(top)) top++;
  while (bottom < HEIGHT / 2 && flatDark(HEIGHT - bottom - 1)) bottom++;
  return top >= 18 && bottom >= 18;
}
export async function inspectCreativeMotion(clip, {nativeScene = false} = {}) {
  const raw=await decodeSamples(clip);
  const frames=Math.floor(raw.length/SIZE);
  if(frames<20) throw new Error('creative_motion_too_short');
  if (nativeScene && [0, Math.floor(frames / 2), frames - 1].every(f => containsHorizontalBars(raw.subarray(f * SIZE, (f + 1) * SIZE)))) {
    throw new Error('creative_scene_letterboxed');
  }
  const coverage=[];
  for(let f=3;f<frames;f+=3) {
    const a=raw.subarray((f-3)*SIZE,(f-2)*SIZE),b=raw.subarray(f*SIZE,(f+1)*SIZE);
    const {dx,dy}=align(a,b);
    let active=0,tiles=0;
    for(let y=15;y<=HEIGHT-25;y+=10) for(let x=15;x<=WIDTH-25;x+=10) {
      let sum=0;
      for(let j=0;j<10;j++) for(let i=0;i<10;i++) sum+=Math.abs(a[(y+j)*WIDTH+x+i]-sample(b,x+i+dx,y+j+dy));
      tiles++;
      if(sum/100>=5)active++;
    }
    coverage.push(active/tiles);
  }
  const sustained=coverage.filter(value=>value>=0.08).length/coverage.length;
  return {sustained, peak:Math.max(...coverage), coverage};
}
export async function requireCreativeMotion(clip, options) {
  const metrics=await inspectCreativeMotion(clip, options);
  if(metrics.sustained<0.5) throw new Error('creative_subject_motion_insufficient');
  return metrics;
}
