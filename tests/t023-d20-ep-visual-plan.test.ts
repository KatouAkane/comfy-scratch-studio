import { describe, expect, it } from 'vitest';
import {
  EP_DESCRIPTOR_MAX_BYTES, parseEpDescriptor, planEpVisualTabs, readEpBeatGridEvidence,
} from '../src/shared/ep-visual-plan.js';

const enc = new TextEncoder();
const cue = (file='album_continuous.wav') => [
  '\uFEFFPERFORMER "合成制作人"', 'TITLE "合成专辑"', 'FILE "'+file+'" WAVE',
  '  TRACK 01 AUDIO', '    TITLE "星"', '    PERFORMER "合成制作人"', '    INDEX 01 00:00:00',
  '  TRACK 02 AUDIO', '    TITLE "岸"', '    INDEX 01 00:01:37', '',
].join('\r\n');
const album = {
  schema:'MuseWish/album/1', title:'合成专辑', producer:'不外露', sample_rate:44100,
  signature_sha256:'a'.repeat(64), files_sha256:{'01_星.wav':'b'.repeat(64),'02_岸.wav':'c'.repeat(64)},
  tracks:[
    {title:'星',project_id:'opaque-in-certificate-a',file:'01_星.wav',start_frame:0,source_sha256:'d'.repeat(64)},
    {title:'岸',project_id:'opaque-in-certificate-b',file:'02_岸.wav',start_frame:66150,source_sha256:'e'.repeat(64)},
  ],
};
const grid = {
  schema:'MuseWish/beat-grid/1',bpm:120,time_sig:'6/8',duration_ms:1500,
  beats:Array.from({length:6},(_,i)=>({bar:1,beat:i+1,ms:i*250,accent:i===0?'strong':i===3?'secondary':'weak'})),
  bars:[{bar:1,ms:0,chord:'C'}], section_cuts:[{id:'甲',start_ms:0,end_ms:1500,energy:.8,motion:'快切',climax:true}],
  impact_peaks_ms:[250,750],words:[{text:'星',reading:'ほし',start_ms:250,end_ms:750,pitch:60,lang:'ja',line:null,section:'甲'}],
};
const readAlbum = (value:unknown=album) => parseEpDescriptor(enc.encode(JSON.stringify(value)),'album');

describe('D20 in-memory EP models',()=>{
  it('accepts native BOM/CRLF continuous CUE and preserves track order independently of album sample frames',()=>{
    const raw=enc.encode(cue()), fromCue=parseEpDescriptor(raw,'cue'), fromAlbum=readAlbum();
    expect(fromCue.byteLength).toBe(raw.byteLength);
    expect(fromCue.tracks.map(t=>t.title)).toEqual(['星','岸']);
    expect(fromCue.tracks[1]?.offset).toEqual({unit:'cd_frame',ticks:112,ticksPerSecond:75});
    expect(fromAlbum.tracks[1]?.offset).toEqual({unit:'sample_frame',ticks:66150,ticksPerSecond:44100});
    expect(fromAlbum.claimedCertificateSha256).toBe('a'.repeat(64));
    expect(fromAlbum.tracks[0]).toMatchObject({claimedSourceSha256:'d'.repeat(64),claimedPackagedSha256:'b'.repeat(64)});
    expect(JSON.stringify(fromAlbum)).not.toMatch(/opaque-in-certificate|01_星\.wav|不外露/);
    expect(Object.isFrozen(fromAlbum.tracks[0]?.offset)).toBe(true);
    expect(Object.isFrozen(fromAlbum.tracks)).toBe(true);
  });

  it('plans only a fixed square main cover plus ordered singles or no rows if capacity is insufficient',()=>{
    const original=readAlbum(), plan=planEpVisualTabs(original,21);
    expect(plan).toMatchObject({status:'preview',count:3,remaining:3});
    expect(plan.rows.map(row=>[row.slot,row.title,row.aspect,row.role])).toEqual([
      ['00','合成专辑','1:1','ep_cover'],['01','星','1:1','single_cover'],['02','岸','1:1','single_cover'],
    ]);
    expect(plan.rows[0]?.offset).toBeNull();
    expect(plan.rows[0]?.sharedVisual).toBe(plan.rows[2]?.sharedVisual);
    expect(plan.rows[0]?.sharedVisual.authority).toBe('none');
    expect(Object.isFrozen(plan.rows)).toBe(true);
    expect(planEpVisualTabs(original,22)).toEqual({status:'capacity',count:3,remaining:2,rows:[]});
    const dozen=readAlbum({...album,tracks:Array.from({length:12},(_,i)=>({title:'同题',start_frame:i*44100}))});
    expect(planEpVisualTabs(dozen,11).rows.map(row=>row.slot)).toEqual(['00','01','02','03','04','05','06','07','08','09','10','11','12']);
    expect(planEpVisualTabs(dozen,12).rows).toEqual([]);
    expect(()=>planEpVisualTabs(original,NaN)).toThrow();
  });

  it('rejects invalid counts, path-like imports, schemas, repeated clocks and wide inputs without accessing a path',()=>{
    for (const file of ['../escape.wav','a/b.wav','C:\\absolute.wav','file://local/file.wav','//share/a.wav','missing.exe']) {
      expect(()=>parseEpDescriptor(enc.encode(cue(file)),'cue')).toThrow();
      expect(()=>readAlbum({...album,tracks:[{...album.tracks[0],file},album.tracks[1]]})).toThrow();
    }
    for (const text of [cue().replace('00:01:37','00:00:00'),cue().replace('00:01:37','00:00:75'),
      cue().replace('TRACK 02','TRACK 03'),cue().replace('TRACK 02 AUDIO','FILE "other.wav" WAVE\r\nTRACK 02 AUDIO')]) {
      expect(()=>parseEpDescriptor(enc.encode(text),'cue')).toThrow();
    }
    for (const bad of [{...album,schema:'other/1'},{...album,sample_rate:0},{...album,signature_sha256:'not-a-hash'},
      {...album,tracks:album.tracks.slice(0,1)}, {...album,tracks:Array.from({length:13},(_,i)=>({title:'s',start_frame:i}))},
      {...album,tracks:[album.tracks[0],{...album.tracks[1],start_frame:0}]}]) expect(()=>readAlbum(bad)).toThrow();
    expect(()=>parseEpDescriptor(new Uint8Array(EP_DESCRIPTOR_MAX_BYTES+1),'cue')).toThrow();
    expect(()=>parseEpDescriptor(Uint8Array.of(0xff,0xfe,3),'album')).toThrow();
    expect(()=>parseEpDescriptor(enc.encode(cue()),'album')).toThrow();
  });

  it('keeps optional 6/8 score words, readings, cuts and peaks exact without deriving album offsets',()=>{
    const evidence=readEpBeatGridEvidence(JSON.stringify(grid));
    expect(evidence).toMatchObject({bpm:120,timeSignature:'6/8',beatsPerBar:6,beatUnitMs:250,durationMs:1500});
    expect(evidence.beats).toEqual(grid.beats);
    expect(evidence.cuts).toEqual(grid.section_cuts);
    expect(evidence.words).toEqual(grid.words);
    expect(evidence.impactPeaksMs).toEqual(grid.impact_peaks_ms);
    expect(Object.isFrozen(evidence.words[0])).toBe(true);
    expect(readEpBeatGridEvidence(JSON.stringify({schema:grid.schema,bpm:120,time_sig:'3/4'})).beatUnitMs).toBe(500);
    expect(()=>readEpBeatGridEvidence(JSON.stringify({...grid,time_sig:'6/8',beats_per_bar:3}))).toThrow();
    expect(()=>readEpBeatGridEvidence(JSON.stringify({...grid,words:[{...grid.words[0],end_ms:1501}]}))).toThrow();
    expect(()=>readEpBeatGridEvidence(JSON.stringify({...grid,schema:'unrelated',impact_peaks_ms:[-1]}))).toThrow();
  });
});
