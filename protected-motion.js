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

/** Original remains the base. Only the two approved masks can change pixels. */
export async function composeProtectedMotion(clip,original,output,rawPlan,directory) {
  const plan=validateLayers(rawPlan);
  const duration=Number(await run('ffprobe',['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1',clip]));
  if(!Number.isFinite(duration)||duration<3||duration>60)throw new Error('invalid_layer_clip_duration');
  const start=await activeStart(clip,plan,duration),end=Math.min(duration,12);
  const ratio=12/(end-start);
  const masks=[];
  for(const kind of ['subjects','background']) {
    const file=path.join(directory,`${kind}.pgm`);
    await fs.writeFile(file,Buffer.concat([Buffer.from('P5\n1080 1920\n255\n'),maskPixels(plan,kind,1080,1920)]));masks.push(file);
  }
  // No transform touches the original canvas. Pulse is confined to approved decoration.
  const filter=`[0:v]trim=start=${start}:end=${end},setpts=(PTS-STARTPTS)*${ratio},scale=1080:1920,setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=1,format=gbrp[subject];`+
    `[1:v]scale=1080:1920,setsar=1,fps=30,format=gbrp,split=2[base][decor];`+
    `[decor]eq=brightness='0.035*sin(2*PI*t/1.6)':eval=frame,format=gbrp[light];`+
    `[2:v]format=gbrp[sm];[3:v]format=gbrp[bm];`+
    `[base][subject][sm]maskedmerge[mid];[mid][light][bm]maskedmerge,format=yuv420p[v]`;
  await run('ffmpeg',['-y','-i',clip,'-loop','1','-i',original,'-loop','1','-i',masks[0],'-loop','1','-i',masks[1],'-filter_complex_threads','1','-filter_complex',filter,'-map','[v]','-an','-t','12','-c:v','libx264','-preset','veryfast','-crf','18','-threads','2','-movflags','+faststart',output]);
  await fs.writeFile(path.join(directory,'motion-validation.json'),JSON.stringify({start,duration,protected_regions:plan.protected.length,subjects:plan.subjects.length,background:plan.background.length}));
  return output;
}
