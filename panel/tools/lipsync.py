"""MultiCut Pro -- Retake lip sync (LatentSync 1.6).

    <latentsync env python> lipsync.py job.json

job.json:
  { "root": LatentSync folder (holds checkpoints/, configs/, latentsync/),
    "ffmpeg": ffmpeg.exe,
    "video": [{ "path", "srcIn", "dur", "at", "speed" }],   camera media for the span
    "len": span seconds, "fps": sequence fps,
    "audio": wav the lips should follow (the placed retake, whole span),
    "out": mp4 to write (video only, sequence fps, same frame size),
    "steps": 20, "guidance": 1.5, "seed": 1247 }

Prints "PROGRESS <0..1> <message>" lines and finally "DONE <out>".
Runs at the footage's own frame rate (LatentSync's audio window is fixed in
audio time, so 25 fps is not required) -- no frame-rate conversion judder.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

NOWIN = 0x08000000 if os.name == 'nt' else 0


def say(f, msg):
    print('PROGRESS %.3f %s' % (f, msg), flush=True)


def short(p):
    """8.3 path on Windows: LatentSync builds ffmpeg command lines without quotes."""
    if os.name != 'nt':
        return p
    import ctypes
    buf = ctypes.create_unicode_buffer(1024)
    n = ctypes.windll.kernel32.GetShortPathNameW(p, buf, 1024)
    return buf.value if 0 < n < 1024 else p


def run(args):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=NOWIN)
    if r.returncode:
        raise RuntimeError(' '.join(os.path.basename(a) if i == 0 else a for i, a in enumerate(args[:3])) + ': ' +
                           r.stderr.decode('utf8', 'replace').strip()[-400:])


def main():
    job = json.load(open(sys.argv[1], encoding='utf8'))
    root, ff, fps = job['root'], job['ffmpeg'], float(job['fps'])
    work = tempfile.mkdtemp(prefix='mc_lips_')
    try:
        os.chdir(root)               # LatentSync loads configs/ and checkpoints/ relative to cwd
        sys.path.insert(0, root)
        # 1. the camera's frames for the span, at the sequence frame rate
        say(0.02, 'Reading the camera')
        parts = []
        for k, p in enumerate(job['video']):
            o = os.path.join(work, 'p%d.mp4' % k)
            vf = ['fps=%.6f' % fps, 'format=yuv420p']
            if abs((p.get('speed') or 1) - 1) > 1e-4:
                vf.insert(0, 'setpts=PTS/%.6f' % p['speed'])
            run([ff, '-v', 'error', '-nostdin', '-y', '-ss', '%.6f' % p['srcIn'], '-t', '%.6f' % (p['dur'] * (p.get('speed') or 1)),
                 '-i', p['path'], '-an', '-vf', ','.join(vf), '-c:v', 'libx264', '-crf', '12', '-preset', 'fast', o])
            parts.append(o)
        src = os.path.join(work, 'src.mp4')
        if len(parts) == 1:
            shutil.move(parts[0], src)
        else:
            lst = os.path.join(work, 'list.txt')
            open(lst, 'w').write(''.join("file '%s'\n" % x.replace('\\', '/') for x in parts))
            run([ff, '-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', src])
        aud = os.path.join(work, 'audio.wav')
        run([ff, '-v', 'error', '-nostdin', '-y', '-i', job['audio'], '-ac', '1', '-ar', '16000', aud])

        say(0.08, 'Loading LatentSync')
        import torch
        from omegaconf import OmegaConf
        from diffusers import AutoencoderKL, DDIMScheduler
        from accelerate.utils import set_seed
        from latentsync.models.unet import UNet3DConditionModel
        from latentsync.pipelines import lipsync_pipeline as LP
        from latentsync.whisper.audio2feature import Audio2Feature
        from latentsync.utils import util as U

        # keep the footage's own frame rate (LatentSync forces 25 fps here)
        LP.read_video = lambda path, change_fps=True, use_decord=True: U.read_video(path, change_fps=False, use_decord=use_decord)
        # paste back only the part LatentSync regenerates (mouth and jaw, its
        # own mask.png), feathered -- the eyes, skin and hair stay the
        # camera's real pixels (its face is 512 px: on 4K the whole face
        # pasted back would look soft and slightly off-colour)
        if job.get('mouthOnly', True):
            import cv2
            import numpy as np
            from latentsync.utils import affine_transform as AT
            m = cv2.imread(os.path.join(root, 'latentsync', 'utils', 'mask.png'), cv2.IMREAD_GRAYSCALE)
            region = (m < 128).astype(np.uint8)
            region = cv2.dilate(region, np.ones((9, 9), np.uint8))          # a little past the edit, into untouched skin
            base_init = AT.AlignRestore.__init__

            def init(self, *a, **k):
                base_init(self, *a, **k)
                w, h = self.face_size
                r = cv2.resize(region.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
                self.mask = torch.from_numpy(r).to(device=self.device, dtype=self.dtype)[None, None]
            AT.AlignRestore.__init__ = init

        config = OmegaConf.load('configs/unet/stage2_512.yaml')
        dtype = torch.float16 if torch.cuda.get_device_capability()[0] > 7 else torch.float32
        audio_encoder = Audio2Feature(model_path='checkpoints/whisper/tiny.pt', device='cuda',
                                      num_frames=config.data.num_frames, audio_feat_length=config.data.audio_feat_length)
        vae = AutoencoderKL.from_pretrained('stabilityai/sd-vae-ft-mse', torch_dtype=dtype)
        vae.config.scaling_factor = 0.18215
        vae.config.shift_factor = 0
        unet, _ = UNet3DConditionModel.from_pretrained(OmegaConf.to_container(config.model), 'checkpoints/latentsync_unet.pt', device='cpu')
        pipe = LP.LipsyncPipeline(vae=vae, audio_encoder=audio_encoder, unet=unet.to(dtype=dtype),
                                  scheduler=DDIMScheduler.from_pretrained('configs')).to('cuda')
        set_seed(int(job.get('seed', 1247)))

        # progress: the pipeline prints tqdm to stderr; report the stages we can see
        say(0.15, 'Syncing the lips (%.1f s of video)' % job['len'])
        t0 = time.time()
        synced = os.path.join(short(work), 'synced.mp4')
        pipe(video_path=short(src), audio_path=short(aud), video_out_path=synced,
             num_frames=config.data.num_frames, num_inference_steps=int(job.get('steps', 20)),
             guidance_scale=float(job.get('guidance', 1.5)), weight_dtype=dtype,
             width=config.data.resolution, height=config.data.resolution,
             mask_image_path=config.data.mask_image_path, temp_dir=os.path.join(short(work), 'tmp'),
             video_fps=round(fps))
        if not os.path.exists(synced):
            raise RuntimeError('LatentSync wrote no video (no face found?)')
        say(0.92, 'Lips synced in %.0f s, writing the clip' % (time.time() - t0))

        # 2. exact span length, sequence frame rate, no audio (the audio is placed separately)
        os.makedirs(os.path.dirname(job['out']), exist_ok=True)
        run([ff, '-v', 'error', '-nostdin', '-y', '-i', synced, '-an', '-vf', 'fps=%.6f' % fps, '-t', '%.6f' % job['len'],
             '-c:v', 'libx264', '-crf', '14', '-preset', 'slow', '-pix_fmt', 'yuv420p', job['out']])
        print('DONE ' + job['out'], flush=True)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        import traceback
        traceback.print_exc()
        print('ERROR %s: %s' % (type(e).__name__, e), flush=True)
        sys.stdout.flush()
        os._exit(1)
    sys.stdout.flush()
    os._exit(0)
