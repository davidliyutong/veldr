// The settings of program windows (section "gui"): each can be set per
// remote machine, and a flag fixes it for every machine. gui.enabled is
// also the feature's switch, which the feature applies per machine itself.
import { GPU_UUID, GUIDisplay } from '../../../backend/shared/proto/agentproto/index.ts';
import { bool, defineModule, enumOf, text } from '../../../backend/kernel/config/settings/index.ts';

export const Key = {
  GUI: 'gui.enabled',
  Display: 'gui.display',
  GPU: 'gui.gpu',
  GPUPick: 'gui.gpuPick',
  GPUChoice: 'gui.gpuChoice',
  Video: 'gui.video',
} as const;

/** gui.gpuChoice: the driver's first GPU, or a GPU's UUID. */
export const AUTO_GPU = 'auto';

/** OpenGL on machines with VirtualGL: programs started with vglrun, or
 * every program of new panes. */
export const GPUMode = { Vglrun: 'vglrun', All: 'all' } as const;

const section = 'gui';

export const settings = defineModule({
  sections: [{ id: section, order: 66, domain: 'plugins' }],
  settings: {
    [Key.GUI]: bool({
      owner: 'backend',
      default: true,
      scope: 'remote-machine',
      section,
      order: 10,
      flag: 'gui',
      usage:
        'show windows of programs on remote Linux machines: new panes get a virtual display (DISPLAY), Xvfb is fetched in user space when missing; true or false (on or off); also per machine in the UI',
    }),
    [Key.Display]: enumOf([GUIDisplay.Auto, GUIDisplay.Xvfb], {
      requires: [{ key: Key.GUI, values: [true] }],
      advanced: true,
      owner: 'backend',
      default: GUIDisplay.Auto,
      scope: 'remote-machine',
      section,
      order: 15,
      flag: 'gui-display',
      usage:
        'the virtual display: auto (Xwayland drawing with a GPU where the machine has one and an Xwayland, so that OpenGL and Vulkan programs render on the GPU; Xvfb elsewhere) or xvfb (always Xvfb); a display changes kind while no program uses it; also per machine in the UI',
    }),
    [Key.GPU]: enumOf([GPUMode.Vglrun, GPUMode.All], {
      requires: [{ key: Key.GUI, values: [true] }],
      owner: 'backend',
      default: GPUMode.Vglrun,
      scope: 'remote-machine',
      section,
      order: 20,
      flag: 'gui-gpu',
      usage:
        'OpenGL on machines with VirtualGL: vglrun (programs started with vglrun render on the GPU) or all (every program in new panes runs under VirtualGL); also per machine in the UI',
    }),
    [Key.GPUPick]: bool({
      requires: [{ key: Key.GUI, values: [true] }],
      advanced: true,
      owner: 'backend',
      default: false,
      scope: 'remote-machine',
      section,
      order: 25,
      flag: 'gui-gpu-pick',
      usage:
        "on machines with several NVIDIA GPUs, preload a library into the programs of new panes that leaves a program started with CUDA_VISIBLE_DEVICES only the GPUs it names (indices are rewritten to count among those), so that a Vulkan program can show its window from the chosen GPU instead of only from the driver's first one; true or false; also per machine in the UI",
    }),
    [Key.GPUChoice]: text({
      requires: [{ key: Key.GUI, values: [true] }],
      advanced: true,
      owner: 'backend',
      default: AUTO_GPU,
      scope: 'remote-machine',
      section,
      order: 27,
      check: (v) => (v === AUTO_GPU || GPU_UUID.test(v) ? undefined : 'must be auto or a GPU UUID (GPU-…)'),
      usage:
        "the NVIDIA GPU program windows draw with on a machine: auto (the driver's first) or a GPU's UUID (GPU-…, as nvidia-smi -L shows it); the display draws with it, programs of new panes that name no GPU get it (gpupick), and H.264 is encoded on it with NVENC; set per machine in the UI, where its GPUs are listed",
    }),
    [Key.Video]: bool({
      requires: [{ key: Key.GUI, values: [true] }],
      owner: 'backend',
      default: true,
      scope: 'remote-machine',
      section,
      order: 30,
      flag: 'gui-video',
      usage:
        'send program windows that keep changing as video (H.264 on NVIDIA, Intel or AMD GPUs, else VP8 on the CPU) to browsers that decode it, encoded on the machine by the encoder the hub brings; pictures otherwise (false: always pictures); also per machine in the UI',
    }),
  },
});
