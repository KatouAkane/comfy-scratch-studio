import { describe, expect, it } from 'vitest';
import {
  buildAnimaticManifest, describeWanAnimaticBinding, exportAnimaticText, sampleAnimaticCamera,
  type AnimaticProjectSource,
} from '../src/shared/animatic-manifest.js';
import { timelineFiles } from '../src/shared/bpm-analyzer.js';

const project: AnimaticProjectSource = {
  projectId: 'project-demo', audioTrackIds: ['audition-1'],
  shots: [
    { tabId: 'shot-a', frameId: 'synth-frame-a', tier: 'safe_720p', titleZh: '港口', shotCode: '01',
      camera: [{ at: 0, x: 300, y: 500, zoom: 1000 }, { at: 1000, x: 600, y: 400, zoom: 1500 }] },
    { tabId: 'shot-b', frameId: 'synth-frame-b', tier: 'balanced_864p', titleZh: '潮水', shotCode: '02' },
  ],
};
const muse = {
  schema: 'MuseWish/beat-grid/1', bpm: 120, time_sig: '6/8', duration_ms: 3000,
  beats: [
    ...Array.from({ length: 6 }, (_, i) => ({ bar: 1, beat: 1 + i, ms: i * 250, accent: i ? 'weak' : 'strong' })),
    ...Array.from({ length: 6 }, (_, i) => ({ bar: 2, beat: 1 + i, ms: 1500 + i * 250, accent: i ? 'weak' : 'strong' })),
  ],
  section_cuts: [
    { id: 'calm', start_ms: 0, end_ms: 1500, label: '缓慢推进', motion: 'push', energy: .2, climax: false },
    { id: 'lift', start_ms: 1500, end_ms: 3000, label: '快切', motion: 'cut', energy: .8, climax: true },
  ],
  impact_peaks_ms: [250, 750, 1500],
  words: [
    { start_ms: 250, end_ms: 750, text: '星', reading: 'ほし', pitch: 60, line: 1, lang: 'ja', section: 'calm' },
    { start_ms: 1500, end_ms: 1810, text: '海', reading: 'うみ', pitch: 57, line: 2, lang: 'ja', section: 'lift' },
  ],
  unrelated: 'opaque-fixture-note-do-not-copy',
};
const request = {
  projectId: 'project-demo', tabIds: ['shot-a', 'shot-b'],
  beatGridJson: JSON.stringify(muse), audioTrackId: 'audition-1', fps: 24,
};

describe('G8 D19 offline animatic descriptor', () => {
  it('keeps exact cumulative MuseWish 6/8, both camera frames, event clocks and three plan-only channels', () => {
    const { manifest, timeline } = buildAnimaticManifest(project, request);
    expect(manifest.schema).toBe('ComfyScratch/animatic/1');
    expect(manifest.clock).toEqual({ bpm: 120, timeSignature: '6/8', beatsPerBar: 6, beatUnitMs: 250,
      sourceDurationMs: 3000, durationMs: 3000, fps: 24 });
    expect(manifest.shots.map(shot => [shot.frameId, shot.startMs, shot.endMs, shot.frameCount, shot.motionClamped]))
      .toEqual([['synth-frame-a', 0, 1500, 33, true], ['synth-frame-b', 1500, 3000, 37, false]]);
    expect(timeline.map(row => row.endSec)).toEqual([1.5, 3]);
    expect(manifest.events.beatHeads.slice(0, 7).map(row => row.atMs)).toEqual([0, 250, 500, 750, 1000, 1250, 1500]);
    expect(manifest.events.impactPeaksMs).toEqual([250, 750, 1500]);
    expect(manifest.events.sectionCuts[1]).toEqual({ id: 'lift', startMs: 1500, endMs: 3000,
      label: '快切', motion: 'cut', energy: .8, climax: true });
    expect(manifest.events.words[0]).toEqual({ startMs: 250, endMs: 750, text: '星', reading: 'ほし',
      pitch: 60, line: 1, lang: 'ja', section: 'calm' });
    expect(sampleAnimaticCamera(manifest.shots[0]!.camera, 500)).toEqual({ at: 500, x: 450, y: 450, zoom: 1250 });
    expect(sampleAnimaticCamera(manifest.shots[0]!.camera, 1000)).toEqual({ at: 1000, x: 600, y: 400, zoom: 1500 });
    expect(sampleAnimaticCamera(manifest.shots[1]!.camera, 975)).toEqual({ at: 975, x: 500, y: 500, zoom: 1000 });
    expect(Object.fromEntries(Object.entries(manifest.channels).map(([name, channel]) => [name, channel.status])))
      .toEqual({ stage: 'plan_only', browserRecord: 'plan_only', systemFfmpeg: 'not_probed' });
  });

  it('exports stable UTF-8 text and the unchanged editorial timeline formats apart from SRT display escaping', () => {
    const { timeline } = buildAnimaticManifest(project, request);
    const files = exportAnimaticText(project, request);
    expect(Object.keys(files)).toEqual(['animatic.json', 'timeline.json', 'timeline.srt', 'timeline.csv']);
    const reversedContext = { audioTrackIds: project.audioTrackIds, shots: [...project.shots].reverse(), projectId: project.projectId };
    expect(exportAnimaticText(reversedContext, { ...request, tabIds: [...request.tabIds] })).toEqual(files);
    const legacy = timelineFiles(timeline);
    expect(files['timeline.json']).toBe(legacy.json);
    expect(files['timeline.csv']).toBe(legacy.csv);
    expect(files['timeline.srt']).toBe(legacy.srt);
    expect(files['timeline.srt']).toContain('00:00:01,500 --> 00:00:03,000');
    expect(files['animatic.json']).toContain('ほし');
    expect(files['animatic.json']).not.toContain(muse.unrelated);
    const titled = { ...project, shots: [{ ...project.shots[0]!, titleZh: 'A < B & C > D' }] };
    const manual = { projectId: project.projectId, tabIds: ['shot-a'], bpm: 120, timeSignature: '3/4', beatsPerShot: 3 };
    const plain = exportAnimaticText(titled, manual);
    expect(plain['timeline.srt']).toContain('A &lt; B &amp; C &gt; D');
    expect(JSON.parse(plain['timeline.json'])[0].titleZh).toBe('A < B & C > D');
  });

  it('separates editorial duration from motion clamps and retains the generic grid path', () => {
    const input = { projectId: project.projectId, tabIds: ['shot-a'], fps: 16, beatGridJson: JSON.stringify({
      blueprint: { bpm: 120, time_signature: '4/4', sections: [{ beats: 12, lyricsLines: ['第一拍'] }] },
    }) };
    const { manifest, timeline } = buildAnimaticManifest(project, input);
    expect(manifest.clock).toMatchObject({ beatUnitMs: 500, durationMs: 6000, sourceDurationMs: null });
    expect(manifest.shots[0]).toMatchObject({ startMs: 0, endMs: 6000, frameCount: 33,
      actualMotionMs: 2063, motionClamped: true });
    expect(timeline[0]?.text).toBe('第一拍');
    expect(manifest.events).toEqual({ beatHeads: [], impactPeaksMs: [], sectionCuts: [], words: [] });
  });

  it('refuses mismatched, duplicate and outside-catalog identifiers and bounded invalid input without side effects', () => {
    for (const extras of [
      { projectId: 'other-project' }, { tabIds: ['shot-a', 'shot-a'] }, { tabIds: ['other-shot'] },
      { audioTrackId: 'other-audio' }, { targetProjectDir: 'synthetic-not-an-id' }, { fps: 60 },
      { beatGridJson: JSON.stringify({ ...muse, words: [{ start_ms: 400, end_ms: 300, text: '倒序' }] }) },
      { beatGridJson: JSON.stringify({ ...muse, impact_peaks_ms: Array(4097).fill(0) }) },
      { beatGridJson: JSON.stringify({ ...muse, unrelated: '星'.repeat(90_000) }) },
      { shotBeats: [4096, 4096] }, { bpm: 100 },
    ]) expect(() => buildAnimaticManifest(project, { ...request, ...extras })).toThrow(/^D19:/);
    expect(() => buildAnimaticManifest(
      { ...project, shots: [{ ...project.shots[0]!, frameId: 'not/a/frame-id' }] },
      { ...request, tabIds: ['shot-a'] },
    )).toThrow(/invalid project or asset ID/);
    expect(() => buildAnimaticManifest(
      { ...project, shots: [{ ...project.shots[0]!, camera: [{ at: 12, x: 500, y: 500, zoom: 1000 }] }] },
      { ...request, tabIds: ['shot-a'] },
    )).toThrow(/invalid camera key order/);
    const unicodeLarge = Array.from({length: 2000}, () => ({ start_ms: 250, end_ms: 750, text: '星'.repeat(85) }));
    expect(() => buildAnimaticManifest(project, { ...request, beatGridJson: JSON.stringify({ ...muse, words: unicodeLarge }) }))
      .toThrow(/^D19:/);
  });

  it('never ignores the 5B end or permits an implicit 14B upgrade or unsafe execution', () => {
    const frames = { startFrameId: 'synth-frame-a', endFrameId: 'synth-frame-b' };
    expect(describeWanAnimaticBinding('wan22-ti2v-5b', { startFrameId: frames.startFrameId }))
      .toMatchObject({ documented: 'start_only', node: 'Wan22ImageToVideoLatent', state: 'plan_only', runnable: false });
    expect(describeWanAnimaticBinding('wan22-ti2v-5b', frames))
      .toMatchObject({ profile: 'wan22-ti2v-5b', ...frames, state: 'reject_end_frame', runnable: false });
    expect(describeWanAnimaticBinding('wan22-i2v-a14b-flf', { startFrameId: frames.startFrameId }))
      .toMatchObject({ state: 'missing_end_frame', runnable: false });
    expect(describeWanAnimaticBinding('wan22-i2v-a14b-flf', frames))
      .toMatchObject({ documented: 'first_last', node: 'WanFirstLastFrameToVideo', ...frames,
        state: 'blocked_by_sampler_guardrail', runnable: false });
    expect(() => describeWanAnimaticBinding('local-unknown-flf', frames)).toThrow(/unknown Wan/);
  });
});
