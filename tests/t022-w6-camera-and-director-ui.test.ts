import {expect,it,vi} from 'vitest';
import {createElement as h} from 'react';
import {renderToStaticMarkup as html} from 'react-dom/server';
import {buildPresetWorkspaceAst,DEFAULT_CAMERA,applyCameraLightingToPrompt,translateCameraAndLighting,
  POSE_TEMPLATES,type CameraLightingSpec} from '../src/shared/index.js';
import {editDirectorWorkspace} from '../src/compiler/director.js';
import {DirectorBoardDrawer} from '../src/client/director/DirectorBoardDrawer.js';
import {detectDanbooruTagConflicts} from '../src/client/scratch/DanbooruTagEditor.js';
import {CreativeBlockControls} from '../src/client/scratch/CreativeBlockControls.js';
import {CommandPaletteModal,searchCommands} from '../src/client/scratch/CommandPaletteModal.js';
import {createBlockFromCatalog} from '../src/client/store/workspace-ops.js';
import {StudioStore} from '../src/client/store/studio-store.js';
import {COMFY_SCRATCH_BASE_CSS} from '../src/client/styles.js';

const workspace=buildPresetWorkspaceAst('break_dimension_cinema_lighting');
const golden:CameraLightingSpec={...DEFAULT_CAMERA,elevation:'low_angle',azimuth:'front',lightingMood:'golden_hour_rim'};
const moon:CameraLightingSpec={...golden,elevation:'high_angle',azimuth:'from_behind',lightingMood:'moonlit_chiaroscuro',
  shotFraming:'wide_16mm',keyLightDeg:90,rimLightDeg:270};

it.each(['krea2','flux'] as const)('replaces the generated camera sentence for %s',arch=>{
  const first=applyCameraLightingToPrompt('A sailboat.',[],golden,arch);
  expect(first.text).toContain('50mm');
  const next=applyCameraLightingToPrompt(first.text,[],moon,arch);
  expect(next.text).toBe('A sailboat.\n'+translateCameraAndLighting(moon,arch));
  expect(next.text).toMatch(/16mm.*90°.*270°.*moonlight/);
  expect(applyCameraLightingToPrompt(next.text,[],moon,arch)).toEqual(next);
});

it('removes conflicting camera, time and light tags, preserving subject tags and weights',()=>{
  const day=applyCameraLightingToPrompt('day, (red hair:1.2)',['starry sky','from_above'],golden,'illustrious');
  expect(day.tags).toEqual(expect.arrayContaining(['from below','front view','sunlight']));
  const next=applyCameraLightingToPrompt(day.text,[...day.tags,'(sunlight:1.2)'],moon,'illustrious');
  expect(next.tags).toEqual(expect.arrayContaining(['(red hair:1.2)','from above','from behind','moonlight','wide shot','sidelighting']));
  expect(next.text).not.toMatch(/front view|from below|golden hour|sunlight|day|upper body/);
  expect(detectDanbooruTagConflicts(next.tags)).toEqual([]);
  expect(applyCameraLightingToPrompt(next.text,next.tags,moon,'illustrious')).toEqual(next);
});

it('renders three panels, two and four region controls, public command shortcuts and round corners',()=>{
  const store=new StudioStore({transport:{},initialLearningMode:false});
  try {
    const panels=(['pose','regions','camera'] as const).map(initialTab=>html(h(DirectorBoardDrawer,
      {initialTab,workspace,close:vi.fn(),apply:vi.fn()})));
    expect(panels[0]).toContain('OpenPose 摆姿画板');
    expect(panels[1]).toContain('按当前人偶骨骼自动对齐分区');
    expect(panels[2]).toContain('轮廓光 Rim');
    const block=createBlockFromCatalog(workspace,'regional_multi_subject');
    const two=html(h(CreativeBlockControls,{block,onUpdateParam:vi.fn()}));
    expect(two).toContain('区域2描述');
    expect(two).not.toContain('区域3描述');
    const four=html(h(CreativeBlockControls,{block:{...block,params:{...block.params,layoutMode:'custom_boxes',
      customBoxesJson:'[[0,0,0.5,0.5],[0.5,0,0.5,0.5],[0,0.5,0.5,0.5],[0.5,0.5,0.5,0.5]]'}},onUpdateParam:vi.fn()}));
    expect(four).toContain('区域4描述');
    const palette=html(h(CommandPaletteModal,{store,snapshot:store.getSnapshot(),close:vi.fn(),doctor:vi.fn()}));
    for(const term of ['构图导演板','OpenPose','摆姿','分区对齐','机位罗盘']) {
      expect(palette).toContain(term);
      expect(searchCommands(term,'krea2')[0]?.key).toMatch(/^director:/);
    }
    expect(panels.join('')+palette+two+four+JSON.stringify(POSE_TEMPLATES)).not.toMatch(/bunko|flow-video-director|muse-wish-studio|\p{Extended_Pictographic}/iu);
    for(const rule of COMFY_SCRATCH_BASE_CSS.split('}')) if(/border-radius:\s*(999px|50%)/.test(rule))
      expect(rule).toMatch(/corner-shape:\s*round/);
  } finally {store.dispose()}
});

it('records one undo step for a combined region and camera edit',async()=>{
  const store=new StudioStore({initialWorkspace:workspace,transport:{
    prepareDirector:async(ws,edit)=>editDirectorWorkspace(ws,edit),
  }});
  try {
    await store.applyDirector({regionAlignment:{figures:POSE_TEMPLATES[0].figures},cameraLighting:moon});
    expect(store.getSnapshot().pastCount).toBe(1);
    expect(JSON.stringify(store.getSnapshot().workspace)).toContain('16mm');
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().workspace.blocks).toEqual(workspace.blocks);
  } finally {store.dispose()}
});
