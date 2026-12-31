call D:\BuildTools\VC\Auxiliary\Build\vcvars64.bat >nul 2>&1
set CUDA_HOME=C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.4
set PATH=%CUDA_HOME%\bin;%PATH%
set NVCC_APPEND_FLAGS=-allow-unsupported-compiler
set DISTUTILS_USE_SDK=1
set TORCH_CUDA_ARCH_LIST=8.6
set PYTHONIOENCODING=utf-8
set PY=C:\Users\zorah\panohead\venv\Scripts\python.exe
