# MultiCut Pro -- installs LatentSync 1.6 (lip sync for Retake) on Windows.
#
#   powershell -ExecutionPolicy Bypass -File tools\install_latentsync.ps1 [-Root Y:\models\latentsync] [-Conda <conda.exe>]
#
# Root must already hold a clone of https://github.com/bytedance/LatentSync.
# Makes <Root>\env (Python 3.10, PyTorch 2.7.1 CUDA 12.8 so RTX 50xx works),
# then downloads the 1.6 checkpoints into <Root>\checkpoints. Re-running skips
# finished steps. Writes <Root>\mc_install.ok when everything is in place.
param(
  [string]$Root = 'Y:\models\latentsync',
  [string]$Conda = ''
)
$ErrorActionPreference = 'Continue'   # native tools write progress to stderr; failures are checked by exit code
function Step($m) { Write-Host ('== ' + $m) }

if (-not (Test-Path (Join-Path $Root 'scripts\inference.py'))) { throw "No LatentSync clone in $Root" }
if (-not $Conda) {
  $Conda = @("$env:USERPROFILE\miniconda3\Scripts\conda.exe", 'Y:\Moved\miniconda3\Scripts\conda.exe', "$env:USERPROFILE\anaconda3\Scripts\conda.exe") |
    Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $Conda) { throw 'conda.exe not found: pass -Conda' }
$env_ = Join-Path $Root 'env'
$py = Join-Path $env_ 'python.exe'
# exit code of a Python snippet, without PowerShell 5.1 turning stderr into a fatal error
function Ok($code) { cmd /c "`"$py`" -c `"$code`" >nul 2>nul"; return $LASTEXITCODE -eq 0 }

if (-not (Test-Path $py)) {
  Step 'Python 3.10 environment'
  & $Conda create -y -p $env_ python=3.10 | Out-Host
  if ($LASTEXITCODE) { throw 'conda create failed' }
}

if (-not (Ok "import torch,sys; sys.exit(0 if torch.__version__.startswith('2.7.1') and torch.cuda.is_available() else 1)")) {
  Step 'PyTorch 2.7.1 (CUDA 12.8)'
  & $py -m pip install --no-input torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128 | Out-Host
  if ($LASTEXITCODE) { throw 'torch install failed' }
}

# Only what inference needs (training / gradio / dataset tools are left out)
$pkgs = @('diffusers==0.32.2', 'transformers==4.48.0', 'decord==0.6.0', 'accelerate==0.26.1', 'einops==0.7.0', 'omegaconf==2.3.0',
  'opencv-python==4.9.0.80', 'python_speech_features==0.6', 'librosa==0.10.1', 'ffmpeg-python==0.2.0', 'imageio==2.31.1',
  'imageio-ffmpeg==0.5.1', 'huggingface-hub==0.30.2', 'numpy==1.26.4', 'kornia==0.8.0', 'onnxruntime-gpu==1.21.0', 'DeepCache==0.1.1',
  'cython', 'soundfile')
if (-not (Ok "import diffusers, decord, kornia, DeepCache, onnxruntime, librosa")) {
  Step 'Python packages'
  & $py -m pip install --no-input @pkgs | Out-Host
  if ($LASTEXITCODE) { throw 'package install failed' }
}

# insightface has no Windows wheel: build it with the Visual Studio C++ tools
if (-not (Ok "import insightface")) {
  Step 'insightface (compiles, needs Visual Studio C++ tools)'
  $vs = Get-ChildItem 'C:\Program Files\Microsoft Visual Studio', 'C:\Program Files (x86)\Microsoft Visual Studio' -Recurse -Filter vcvars64.bat -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $vs) { throw 'vcvars64.bat not found: install "Desktop development with C++" in Visual Studio' }
  cmd /c "`"$($vs.FullName)`" >nul && `"$py`" -m pip install --no-input insightface==0.7.3" | Out-Host
  if ($LASTEXITCODE) { throw 'insightface build failed' }
}

Step 'Checkpoints (LatentSync 1.6)'
$ck = Join-Path $Root 'checkpoints'
& $py -c @"
from huggingface_hub import hf_hub_download
for f in ('latentsync_unet.pt', 'whisper/tiny.pt'):
    print(hf_hub_download('ByteDance/LatentSync-1.6', f, local_dir=r'$ck'))
from huggingface_hub import snapshot_download
print(snapshot_download('stabilityai/sd-vae-ft-mse'))
"@ | Out-Host
if ($LASTEXITCODE) { throw 'checkpoint download failed' }

Step 'Self-check'
Push-Location $Root
try {
  & $py -c "import torch, insightface, decord, diffusers; from latentsync.pipelines.lipsync_pipeline import LipsyncPipeline; print('cuda', torch.cuda.is_available(), torch.cuda.get_device_name(0))" | Out-Host
  if ($LASTEXITCODE) { throw 'self-check failed' }
} finally { Pop-Location }
Set-Content -Path (Join-Path $Root 'mc_install.ok') -Value (Get-Date -Format s) -Encoding ascii
Step 'LatentSync ready'
