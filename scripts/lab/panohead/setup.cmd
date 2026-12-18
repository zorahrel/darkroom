@echo off
cd /d C:\Users\zorah\panohead
call env.cmd
if not exist PanoHead git clone -q --depth 1 https://github.com/SizheAn/PanoHead
if not exist 3DDFA_V2 git clone -q --depth 1 https://github.com/cleardusk/3DDFA_V2
if not exist venv uv venv -q venv --python 3.10
uv pip install -q --python %PY% torch==2.4.1 torchvision==0.19.1 --index-url https://download.pytorch.org/whl/cu124
uv pip install -q --python %PY% numpy==1.23.5 opencv-python==4.8.1.78 scipy==1.11.4 click requests tqdm imageio imageio-ffmpeg mrcfile pillow ninja dlib-bin pyyaml onnxruntime onnx cython gdown psutil matplotlib
echo SETUP_PIP rc=%errorlevel%
%PY% patch3ddfa.py
cd 3DDFA_V2\FaceBoxes\utils && %PY% build.py build_ext --inplace > ..\..\..\b1.log 2>&1 & echo NMS rc=%errorlevel%
cd /d C:\Users\zorah\panohead\3DDFA_V2\Sim3DR && %PY% setup.py build_ext --inplace > ..\..\b2.log 2>&1 & echo SIM3DR rc=%errorlevel%
cd /d C:\Users\zorah\panohead
copy /y PanoHead\3DDFA_V2_cropping\recrop_images.py 3DDFA_V2\ >nul
if not exist 3DDFA_V2\shape_predictor_68_face_landmarks.dat %PY% -c "import urllib.request,bz2;open(r'3DDFA_V2\shape_predictor_68_face_landmarks.dat','wb').write(bz2.decompress(urllib.request.urlopen('http://dlib.net/files/shape_predictor_68_face_landmarks.dat.bz2').read()))"
if not exist PanoHead\models\easy-khair-180-gpc0.8-trans10-025000.pkl venv\Scripts\gdown.exe -q --folder https://drive.google.com/drive/folders/1m517-F1NCTGA159dePs5R5qj02svtX1_ -O PanoHead\models
dir PanoHead\models
%PY% -c "import torch,dlib,cv2,onnxruntime;print('IMPORT_OK',torch.__version__,torch.cuda.is_available())"
