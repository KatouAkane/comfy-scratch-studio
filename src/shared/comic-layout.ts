export const templates=['webtoon_vertical_4','manga_asymmetric','director_shot_table'] as const;
export const bubbleStyles=['rounded','burst','thought'] as const;
export interface SpeechBubble {
  style:typeof bubbleStyles[number];panelIndex:number;text:string;
  x:number;y:number;width:number;height:number;tailX?:number;tailY?:number;
}
export interface ComicPanel {
  image:string; title:string; notes:string; durationSec:number; frameCount:number;
}
const xml=(s:string)=>s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;')
  .replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
export function comicLayout(template:unknown,panels:ComicPanel[],input:unknown){
  if(!templates.some(t=>t===template)||!panels.length||panels.length>24) throw Error('漫格版式或图片数量无效');
  if(!Array.isArray(input)||input.length>24) throw Error('最多可添加 24 枚气泡');
  const table=template==='director_shot_table', manga=template==='manga_asymmetric';
  const width=table?1500:manga?1200:900;
  const row=table?400:manga?560:540;
  const height=40+row*(manga?Math.ceil(panels.length/2):panels.length);
  const boxes=panels.map((_,i)=>{
    const left=i%2===0, split=Math.floor(i/2)%2?440:740;
    const solo=left&&i===panels.length-1;
    return manga?{x:left?30:split+10,y:30+row*Math.floor(i/2)+(left?0:36),
      w:solo?1140:left?split-40:1160-split,h:row-56}
      :{x:30,y:30+i*row,w:table?630:width-60,h:row-20};
  });
  const shapes=['<rect width="100%" height="100%" fill="white"/>'];
  function lines(text:string,x:number,y:number,w:number,h:number,limit:number,center=true){
    const count=Math.max(12,Math.floor(w/limit));
    const rows=text.split(/\r?\n/).flatMap(line=>{
      const chars=Array.from(line);
      return Array.from({length:Math.ceil(chars.length/count)||1},(_,i)=>chars.slice(i*count,(i+1)*count).join(''));
    });
    const size=Math.min(limit,h/(rows.length*1.3),w/Math.max(1,...rows.map(s=>Array.from(s).length)));
    return rows.map((s,i)=>`<text x="${x}" y="${y+(i-(rows.length-1)/2)*size*1.24+size*.34}" text-anchor="${center?'middle':'start'}" font-size="${size}" fill="#101318" stroke="none">${xml(s)}</text>`).join('');
  }
  panels.forEach((p,i)=>{
    const {x,y,w,h}=boxes[i]!;
    if(!/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(p.image)) throw Error('需要内嵌位图');
    shapes.push(`<image href="${p.image}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet"/>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#101318" stroke-width="5"/>`);
    if(table) shapes.push(lines(p.title,700,y+58,745,88,32,false),
      lines(p.notes,700,y+192,745,165,25,false),lines(p.durationSec.toFixed(3)+' s   /   '+p.frameCount+' F',700,y+335,745,64,26,false));
  });
  input.forEach((b:SpeechBubble,i)=>{
    if(!b||!bubbleStyles.includes(b.style)||typeof b.text!=='string'||b.text.length>4096||
      !Number.isInteger(b.panelIndex)||!boxes[b.panelIndex]||!b.width||!b.height||
      [b.x,b.y,b.width,b.height,b.tailX??0,b.tailY??0].some(v=>!Number.isFinite(v)||v<0||v>1)||
      b.x+b.width>1.000001||b.y+b.height>1.000001) throw Error('请检查气泡位置、尺寸和对白');
    const box=boxes[b.panelIndex]!,w=b.width*box.w,h=b.height*box.h;
    const x=box.x+b.x*box.w,y=box.y+b.y*box.h,cx=x+w/2,cy=y+h/2;
    const tx=box.x+box.w*(b.tailX??Math.min(1,b.x+b.width*.72)),ty=box.y+box.h*(b.tailY??Math.min(1,b.y+b.height+.12));
    const r=Math.min(w,h)*.18;
    shapes.push(`<g data-bubble="${i}" aria-label="${xml(b.text)}" fill="white" stroke="#101318" stroke-width="4" stroke-linejoin="round">`);
    if(b.style==='burst'){
      const points=Array.from({length:32},(_,k)=>{
        const angle=k*Math.PI/16,scale=k%2?.37:.5;
        return [cx+w*scale*Math.cos(angle),cy+h*scale*Math.sin(angle)].join(',');
      });
      shapes.push(`<polygon points="${points.join(' ')}"/>`);
    }else if(b.style==='thought'){
      shapes.push(`<circle cx="${tx}" cy="${ty}" r="${r*.28}"/><circle cx="${tx*.8+cx*.2}" cy="${ty*.8+cy*.2}" r="${r*.45}"/>
        <ellipse cx="${cx}" cy="${cy}" rx="${w/2}" ry="${h/2}" stroke-dasharray="13 6"/>`);
    }else{
      const angle=Math.atan2(ty-cy,tx-cx),dx=Math.sin(angle)*r,dy=Math.cos(angle)*r;
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>
        <path d="M${cx-dx} ${cy+dy} L${tx} ${ty} ${cx+dx} ${cy-dy}"/>`);
    }
    const factor=b.style==='burst'?.50:b.style==='thought'?.67:.82;
    shapes.push(lines(b.text,cx,cy,w*factor,h*factor,Math.min(29,w*factor)), '</g>');
  });
  const scale=2400/Math.max(width,height);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(width*scale)}" height="${Math.round(height*scale)}" viewBox="0 0 ${width} ${height}" font-family="system-ui,sans-serif">${shapes.join('')}</svg>`;
  const html='<!doctype html><html lang="zh"><meta charset="utf-8"><title>分镜漫格</title><style>@page{margin:6mm}body{margin:0}svg{display:block;width:100%;height:98vh}</style><body>'+svg+'</body></html>';
  return {svg,html,boxes,width,height};
}
