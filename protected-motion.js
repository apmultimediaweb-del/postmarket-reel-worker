import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function validateLayers(value) {
  if (!value || value.version !== 1) throw new Error('protection_plan_required');
  const result={version:1};
  for(const name of ['protected','subjects','background']) {
    if(!Array.isArray(value[name]) || value[name].length>40)throw new Error('invalid_layer_regions');
    result[name]=value[name].map(box=>{
      if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite))throw new Error('invalid_layer_box');
      const [x,y,w,h]=box;
      if(x<0||y<0||w<=0||h<=0||x+w>1000||y+h>1000)throw new Error('layer_box_outside_image');
      return box;
    });
  }
  if(!result.subjects.length && !result.background.length)throw new Error('no_animation_regions');
  return result;
}
function inside(x,y,box,pad=0) {return x>=box[0]-pad&&y>=box[1]-pad&&x<box[0]+box[2]+pad&&y<box[1]+box[3]+pad;}
export function maskPixels(plan,kind,w,h) {
  const pixels=Buffer.alloc(w*h);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
    const nx=(x+.5)*1000/w, ny=(y+.5)*1000/h;
    // Safety margin always wins, including over subject/background intersections.
    if(plan.protected.some(b=>inside(nx,ny,b,6)))continue;
    if(kind==='background'&&plan.subjects.some(b=>inside(nx,ny,b)))continue;
    if(plan[kind].some(b=>inside(nx,ny,b)))pixels[y*w+x]=255;
  }
  return pixels;
}
// Preserve each text or logo rectangle exactly in its core and blend only
// its surrounding pixels. The animated clip remains a single continuous shot.
export function protectionMask(plan,w,h) {
  const pixels=Buffer.alloc(w*h);
  const margin=6,feather=30;
  for(const [x,y,width,height] of plan.protected) {
    const left=x-margin,right=x+width+margin,top=y-margin,bottom=y+height+margin;
    for(let py=Math.max(0,Math.floor((top-feather)*h/1000));py<Math.min(h,Math.ceil((bottom+feather)*h/1000));py++) {
      const ny=(py+.5)*1000/h;
      for(let px=Math.max(0,Math.floor((left-feather)*w/1000));px<Math.min(w,Math.ceil((right+feather)*w/1000));px++) {
        const nx=(px+.5)*1000/w;
        const distance=Math.hypot(Math.max(left-nx,0,nx-right),Math.max(top-ny,0,ny-bottom));
        const t=Math.max(0,Math.min(1,distance/feather));
        const alpha=Math.round(255*(1-t*t*(3-2*t)));
        const index=py*w+px;
        pixels[index]=Math.max(pixels[index],alpha);
      }
    }
  }
  return pixels;
}
function run(binary,args,binaryOutput=false) {
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{stdio:['ignore','pipe','pipe']});let chunks=[],size=0,error='';
    const timer=setTimeout(()=>child.kill('SIGKILL'),300000);
    child.stdout.on('data',b=>{size+=b.length;if(size>32*1024*1024)child.kill('SIGKILL');else chunks.push(b);});
    child.stderr.on('data',b=>{error=(error+b).slice(-3000);});
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.on('close',code=>{clearTimeout(timer);const out=Buffer.concat(chunks);code===0?resolve(binaryOutput?out:out.toString()):reject(new Error(error||'layer_render_failed'));});
  });
}
export async function activeStart(clip,plan,duration) {
  if(!plan.subjects.length)return 0;
  const w=90,h=160,size=w*h;
  const mask=maskPixels(plan,'subjects',w,h),selected=[];
  for(let i=0;i<size;i++)if(mask[i])selected.push(i);
  if(!selected.length)throw new Error('subjects_fully_protected');
  const raw=await run('ffmpeg',['-v','error','-i',clip,'-t',String(Math.min(duration,12)),'-vf',`fps=5,scale=${w}:${h},format=gray`,'-f','rawvideo','-'],true);
  const scores=[];
  for(let f=1;f<Math.floor(raw.length/size);f++) {
    let diff=0;for(const p of selected)diff+=Math.abs(raw[f*size+p]-raw[(f-1)*size+p]);
    scores.push(diff/selected.length);
  }
  // Ignore the I2V transition in the first two frames; require sustained motion.
  const windows=[];
  for(let i=2;i<scores.length-2;i++)windows.push({t:i/5,v:(scores[i]+scores[i+1]+scores[i+2])/3});
  const peak=Math.max(0,...windows.map(x=>x.v));
  if(peak<0.25)throw new Error('subject_motion_not_detected');
  const threshold=Math.max(0.25,peak*0.35);
  const found=windows.find(x=>x.v>=threshold && x.t<duration-2);
  if(!found)throw new Error('subject_motion_not_detected');
  return Math.max(0,found.t);
}

/** Render the whole animated shot. Restore only protected original details. */
export async function composeProtectedMotion(clip,original,output,rawPlan,directory) {
  const plan=validateLayers(rawPlan);
  const duration=Number(await run('ffprobe',['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1',clip]));
  if(!Number.isFinite(duration)||duration<3||duration>60)throw new Error('invalid_layer_clip_duration');
  const start=await activeStart(clip,plan,duration),end=Math.min(duration,12);
  const ratio=12/(end-start);
  const animated=`[0:v]trim=start=${start}:end=${end},setpts=(PTS-STARTPTS)*${ratio},scale=1080:1920,setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=1`;
  const args=['-y','-i',clip];
  let filter=animated+',format=yuv420p[v]';
  if(plan.protected.length) {
    const mask=path.join(directory,'protected-soft.pgm');
    await fs.writeFile(mask,Buffer.concat([Buffer.from('P5\n1080 1920\n255\n'),protectionMask(plan,1080,1920)]));
    args.push('-loop','1','-i',original,'-loop','1','-i',mask);
    filter=animated+',format=gbrp[animated];[1:v]scale=1080:1920,setsar=1,fps=30,format=gbrp[original];'+
      '[2:v]format=gbrp[mask];[animated][original][mask]maskedmerge,format=yuv420p[v]';
  }
  await run('ffmpeg',[...args,'-filter_complex_threads','1','-filter_complex',filter,'-map','[v]','-an','-t','12','-c:v','libx264','-preset','veryfast','-crf','18','-threads','2','-movflags','+faststart',output]);
  await fs.writeFile(path.join(directory,'motion-validation.json'),JSON.stringify({start,duration,protected_regions:plan.protected.length,subjects:plan.subjects.length,background:plan.background.length}));
  return output;
}
