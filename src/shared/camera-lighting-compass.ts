import type { ModelArch } from './types.js';

// Display label, photographic phrase, booru tags.
export const elevations = {
  worm_eye:['贴地仰视',"a worm's-eye angle",'from below'],
  low_angle:['低机位','a low angle','from below'],
  eye_level:['平视','eye level','eye level'],
  high_angle:['高机位','a high angle','from above'],
  birds_eye:['鸟瞰',"a bird's-eye angle",'from above, overhead shot'],
} as const;
export const azimuths = {
  front:['正面','front view','front view'],
  three_quarter:['四分之三','three-quarter view','three-quarter view'],
  profile_side:['侧面','profile view','side view'],
  over_shoulder:['越肩','over-the-shoulder view','over shoulder'],
  from_behind:['背面','rear view','from behind'],
  dutch_tilt:['荷兰角','tilted horizon','dutch angle'],
} as const;
export const framings = {
  closeup_85mm:['特写 85mm','85mm close-up with shallow depth of field','close-up, depth of field'],
  medium_portrait_50mm:['半身 50mm','50mm portrait with soft background separation','upper body, depth of field'],
  cowboy_35mm:['七分身 35mm','35mm thigh-up shot with moderate depth of field','cowboy shot'],
  full_body_24mm:['全身 24mm','24mm full-length shot with deep focus','full body'],
  wide_16mm:['远景 16mm','16mm wide shot with deep focus','wide shot'],
} as const;
export const moods = {
  natural_cinematic:['自然电影','natural cinematic contrast','cinematic lighting'],
  rembrandt_drama:['伦勃朗','Rembrandt contrast and sculpted shadows','chiaroscuro'],
  golden_hour_rim:['金色时刻','warm golden-hour highlights','golden hour, sunlight, rim lighting'],
  soft_studio:['柔光棚拍','diffused studio light','soft lighting'],
  moonlit_chiaroscuro:['月下明暗','cool moonlight and deep chiaroscuro','night, moonlight, chiaroscuro'],
  dual_tone_contrast:['双色对比','contrasting warm and cool tones','two-tone lighting'],
} as const;
export interface CameraLightingSpec {
  elevation:keyof typeof elevations;
  azimuth:keyof typeof azimuths;
  shotFraming:keyof typeof framings;
  lightingMood:keyof typeof moods;
  keyLightDeg:number;
  rimLightEnabled:boolean;
  rimLightDeg:number;
}
export const DEFAULT_CAMERA:CameraLightingSpec={
  elevation:'eye_level',azimuth:'three_quarter',shotFraming:'medium_portrait_50mm',
  lightingMood:'natural_cinematic',keyLightDeg:45,rimLightEnabled:true,rimLightDeg:225,
};
const directions=[
  ['frontal','front lighting'],['oblique Rembrandt','sidelighting'],['split side','sidelighting'],
  ['rear three-quarter','rim lighting'],['silhouette back','backlighting'],
] as const;
const managed=new Set([...Object.values(elevations),...Object.values(azimuths),...Object.values(framings),
  ...Object.values(moods)].flatMap(row=>row[2].split(', ')).concat(
    directions.map(row=>row[1]),['day','starry sky','sunset','sunrise','profile','looking at viewer from behind']));

export function translateCameraAndLighting(s:CameraLightingSpec,arch:ModelArch):string {
  if (!s || !Object.hasOwn(elevations,s.elevation) || !Object.hasOwn(azimuths,s.azimuth) ||
    !Object.hasOwn(framings,s.shotFraming) || !Object.hasOwn(moods,s.lightingMood) ||
    typeof s.rimLightEnabled!=='boolean' ||
    ![s.keyLightDeg,s.rimLightDeg].every(n=>Number.isFinite(n)&&n>=0&&n<=359))
    throw new Error('请检查机位、焦段和 0 至 359 度的光位。');
  const rows=[elevations[s.elevation],azimuths[s.azimuth],framings[s.shotFraming],moods[s.lightingMood]];
  const direction=directions[Math.round(Math.min(s.keyLightDeg,360-s.keyLightDeg)/45)]!;
  if (arch==='illustrious') {
    const tags=rows.flatMap(r=>r[2].split(', '));
    tags.push(direction[1]);
    if (s.rimLightEnabled) tags.push('rim lighting');
    return [...new Set(tags)].join(', ');
  }
  const rim=s.rimLightEnabled?', with a separating rim at '+s.rimLightDeg+'°,':'';
  return 'Framed from '+rows[0]![1]+', '+rows[1]![1]+', as a '+rows[2]![1]+
    '. A '+direction[0]+' key at '+s.keyLightDeg+'°'+rim+' creates '+rows[3]![1]+'.';
}

export function applyCameraLightingToPrompt(existingPrompt:string,existingTags:readonly string[],
  spec:CameraLightingSpec,arch:ModelArch) {
  const fragment=translateCameraAndLighting(spec,arch);
  if (arch!=='illustrious') {
    const base=existingPrompt.replace(/(?:^|\n)Framed from [^\n]+?\. A [^\n]+? key at [\d.]+°[^\n]+? creates [^\n]+?\.(?=\n|$)/g,'').trimEnd();
    return {text:[base,fragment].filter(Boolean).join('\n'),tags:[...existingTags],fragment};
  }
  const tags:string[]=[], seen=new Set<string>();
  for (const raw of [...existingTags,...existingPrompt.split(/[,，\n]/)]) {
    const tag=raw.trim();
    const key=tag.toLowerCase().replace(/_/g,' ').replace(/^\((.+?)(?::[\d.]+)?\)$/,'$1').trim();
    if (!key || managed.has(key) || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  tags.push(...fragment.split(', '));
  return {text:tags.join(', '),tags,fragment};
}
